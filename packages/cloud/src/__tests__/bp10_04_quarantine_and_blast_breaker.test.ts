import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  HOUR_MS,
  MINUTE_MS,
  asFen,
  asNotificationId,
  asOrderId,
  asPackageId,
  asPhotoReviewId,
  asSkuCode,
  asTicketId,
  asUserId,
  type DispatchOfferDoc,
  type NotificationDoc,
  type OrderPackageDoc,
  type PhotoReviewDoc,
  type TicketDoc,
} from "@wxtz/shared";
import {
  BatchSystemicFaultTracker,
  DEFAULT_OUTBOUND_BLAST_RULES,
  DLQ_INVARIANT_QUARANTINE_SCENE,
  InMemoryDb,
  SYSTEMIC_DB_IO_FAILURE_THRESHOLD,
  callWxInitiateRefund,
  commitDouyinImport,
  consumeOutboundBlastBudget,
  createMockExternalPorts,
  dispatchOfferId,
  dispatchPoolTick,
  listOpenDeadLetters,
  mergeSystemConfig,
  outboundBlastDocId,
  resolveDeadLetter,
  reversePackageInTx,
  runQuarantinedEntityStep,
  runSystemHealthCheck,
  runWithOutboundBlastChecked,
  scheduleMpPickupForShipment,
  sendDedupAdminUrgentSms,
  sweepOffersAndStalledPackages,
  sweepOverdueMpPickups,
  sweepPhotoReviewSla,
  sweepUnscheduledMpPickups,
  tryHoldUnpickedPackageForQuarantine,
} from "../index.ts";
import { runTrackedCronJob } from "../services/systemOpsService.ts";
import { createHarness, mkDyRow, mkOffer, mkOrder, mkPkg, mkShipment, mkWeaver, putMany, seedCatalog } from "./_helpers.ts";

const T0 = Date.UTC(2026, 6, 15, 2, 0, 0);

test("BP10-04.1: 100-row douyinCsv import with 1 poison row (INVARIANT_CAGE_TRIPPED) commits 99 healthy rows and records idempotent dlq_invariant_quarantine", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });
  const poisonExtId = "6964000000000000050";
  const rows = Array.from({ length: 100 }, (_, i) =>
    mkDyRow(`6964000000000000${String(i + 1).padStart(3, "0")}`, {
      skuCode: "TZ-SASA-01",
      qty: 1,
      paidFen: 5800,
      province: "浙江省",
      city: "杭州市",
      maskedName: `客${i}`,
      maskedPhone: `138****${String(i).padStart(4, "0")}`,
    }),
  );

  const origTx = h.db.transaction.bind(h.db);
  let poisonTripped = 0;
  h.db.transaction = (async <T>(fn: Parameters<typeof h.db.transaction<T>>[0]): Promise<T> =>
    origTx(async (tx) => {
      const origInsert = tx.insert.bind(tx);
      tx.insert = (async (col: any, doc: any) => {
        if (col === COLLECTIONS.ORDERS && doc?.externalOrderId === poisonExtId) {
          poisonTripped++;
          throw new AppError(ERROR_CODES.INVARIANT_CAGE_TRIPPED, "simulated cage violation on row 50");
        }
        return origInsert(col, doc);
      }) as typeof tx.insert;
      return fn(tx);
    })) as typeof h.db.transaction;

  const res = await commitDouyinImport(h.db, {
    orderRows: rows,
    refundRows: [],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + HOUR_MS,
    nowUtcMs: T0,
  });

  assert.equal(poisonTripped, 1);
  assert.equal(res.createdPackages, 99);
  assert.equal(res.skippedOrderErrors?.length, 1);
  assert.equal(res.skippedOrderErrors?.[0]?.externalOrderId, poisonExtId);

  const allOrders = await h.db.find(COLLECTIONS.ORDERS, () => true);
  assert.equal(allOrders.length, 99, "poison row transaction must roll back with 0 partial writes");

  const openDlqs = await listOpenDeadLetters(h.db, 50);
  const iqDlqs = openDlqs.filter((d) => d.scene === DLQ_INVARIANT_QUARANTINE_SCENE);
  assert.equal(iqDlqs.length, 1);
  assert.equal(iqDlqs[0]?.targetId, poisonExtId);

  // Re-running import with same poison row updates the SAME idempotent DLQ record (retryCount=2)
  await commitDouyinImport(h.db, {
    orderRows: [rows[49]!],
    refundRows: [],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + HOUR_MS,
    nowUtcMs: T0 + 1000,
  });
  const dlqsAfter = (await listOpenDeadLetters(h.db, 50)).filter((d) => d.scene === DLQ_INVARIANT_QUARANTINE_SCENE);
  assert.equal(dlqsAfter.length, 1);
  assert.equal(dlqsAfter[0]?.retryCount, 2);

  // Health check exposes quarantineOpenCount, and resolveDeadLetter closes it cleanly
  const health = await runSystemHealthCheck(h.db, { nowUtcMs: T0 + 2000, currentMonthSalesFen: 0 });
  assert.equal(health.checks.deadLetters.metrics.quarantineOpenCount, 1);
  const resolved = await resolveDeadLetter(h.db, {
    id: dlqsAfter[0]!.id,
    resolvedBy: "admin",
    note: "verified poison row",
    nowUtcMs: T0 + 3000,
    onResolve: async () => ({ mode: "verified_terminal", detail: "isolated" }),
  });
  assert.equal(resolved.status, "resolved");
  assert.equal((await listOpenDeadLetters(h.db, 50)).filter((d) => d.scene === DLQ_INVARIANT_QUARANTINE_SCENE).length, 0);
});

test("BP10-04.2: dispatchPoolTick isolates 1 poison package into manual_hold + dlq_invariant_quarantine without pushing cronJob_dispatchTick to failed/exhausted", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });
  const w = mkWeaver("usr_w_bp04", { weaverNo: "ZJ26401", cityQuotaKey: "浙江省-杭州市", regionCode: "jzh", acceptingOrders: true, dailyCapacityMin: 480 });
  const poisonPkg = mkPkg("pkg_bp04_poison", { status: "waiting_dispatch", dispatchableAt: T0 - MINUTE_MS, orderIds: ["ord_bp04_p"], externalOrderIds: [] });
  const healthyPkg = mkPkg("pkg_bp04_ok", { status: "waiting_dispatch", dispatchableAt: T0 - MINUTE_MS, orderIds: ["ord_bp04_ok"], externalOrderIds: [] });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, poisonPkg],
    [COLLECTIONS.ORDER_PACKAGES, healthyPkg],
  ]);

  const origTx = h.db.transaction.bind(h.db);
  h.db.transaction = (async <T>(fn: Parameters<typeof h.db.transaction<T>>[0]): Promise<T> =>
    origTx(async (tx) => {
      const origInsert = tx.insert.bind(tx);
      tx.insert = (async (col: any, doc: any) => {
        if (col === COLLECTIONS.DISPATCH_OFFERS && doc?.packageId === poisonPkg._id) {
          throw new AppError(ERROR_CODES.INVARIANT_CAGE_TRIPPED, "poison dispatch invariant trip");
        }
        return origInsert(col, doc);
      }) as typeof tx.insert;
      return fn(tx);
    })) as typeof h.db.transaction;

  const res = await runTrackedCronJob(
    h.db,
    { now: T0, notifyPort: h.ports.notify, jobKey: "dispatchTick", periodKey: "20260715H10M00" },
    () => dispatchPoolTick(h.db, { nowUtcMs: T0 }),
  );
  assert.equal(res.dispatchedCount, 1);
  assert.equal(res.movedToManualHold, 1);

  const afterPoison = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, poisonPkg._id);
  const afterHealthy = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, healthyPkg._id);
  assert.equal(afterPoison?.status, "manual_hold");
  assert.equal(afterHealthy?.status, "offered");

  const cronDoc = await h.db.get(COLLECTIONS.CONFIG, "cronJob_dispatchTick");
  assert.equal((cronDoc?.value as Record<string, unknown>)?.status, "succeeded");
  assert.equal((cronDoc?.value as Record<string, unknown>)?.consecutiveFailures, 0);
});

test("BP10-04.3: runQuarantinedEntityStep skips CAS_CONFLICT cleanly, ignores <5 DB IO blips, and throws on 5th consecutive DB IO outage", async () => {
  const db = new InMemoryDb();
  const tracker = new BatchSystemicFaultTracker();
  assert.equal(tracker.threshold, SYSTEMIC_DB_IO_FAILURE_THRESHOLD);

  const casRes = await runQuarantinedEntityStep(
    { db, service: "test", operation: "op", entityId: "e_cas", tracker },
    async () => { throw new AppError(ERROR_CODES.CAS_CONFLICT, "conflict"); },
  );
  assert.equal(casRes.status, "cas_skipped");
  assert.equal(tracker.getConsecutiveDbIoFailures(), 0);
  assert.equal((await listOpenDeadLetters(db, 10)).length, 0);

  for (let i = 1; i < SYSTEMIC_DB_IO_FAILURE_THRESHOLD; i++) {
    const r = await runQuarantinedEntityStep(
      { db, service: "test", operation: "op", entityId: `e_io_${i}`, tracker },
      async () => { throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" }); },
    );
    assert.equal(r.status, "cas_skipped");
    assert.equal(tracker.getConsecutiveDbIoFailures(), i);
  }
  await assert.rejects(
    () => runQuarantinedEntityStep(
      { db, service: "test", operation: "op", entityId: "e_io_5", tracker },
      async () => { throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" }); },
    ),
    /ECONNRESET/,
  );

  // tryHoldUnpickedPackageForQuarantine never holds already-shipped or pickup_scheduled packages
  const shipped = mkPkg("pkg_q_shipped", { status: "shipped", shippedAt: T0 - HOUR_MS, orderIds: ["ord_qs"] });
  const sched = mkPkg("pkg_q_sched", { status: "ready_to_ship", orderIds: ["ord_qsc"] });
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, shipped],
    [COLLECTIONS.SHIPMENTS, mkShipment(shipped._id, { status: "in_transit", trackingNo: "SF_Q_SHIP", pickedUpAt: T0 - HOUR_MS })],
    [COLLECTIONS.ORDER_PACKAGES, sched],
    [COLLECTIONS.SHIPMENTS, mkShipment(sched._id, { status: "pickup_scheduled", kuaidi100TaskId: "kd_t1" })],
  ]);
  assert.equal(await tryHoldUnpickedPackageForQuarantine(db, shipped._id, "should not hold", T0), false);
  assert.equal(await tryHoldUnpickedPackageForQuarantine(db, sched._id, "should not hold", T0), false);
});

test("BP10-04.4: cloud persistent outbound blast breaker enforces 15m/24h count & amount caps across two cold-started instances", async () => {
  const sharedDb = new InMemoryDb();
  const ports = createMockExternalPorts();

  // Ordinary config API must NOT overwrite outboundBlast_* keys
  await assert.rejects(
    () => mergeSystemConfig(sharedDb, outboundBlastDocId("wx_refund_auto"), { events: [] }, T0, undefined, "admin"),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );

  // Simulate two independent SCF instances sharing sharedDb firing concurrent auto-refunds
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, (_, i) =>
      callWxInitiateRefund(sharedDb, ports.payment, {
        orderId: `ord_bl_${i}`,
        outRefundNo: `ref_bl_${i}`,
        refundFen: asFen(10_000),
        totalFen: asFen(10_000),
        reason: "auto_refund",
        nowUtcMs: T0,
      }),
    ),
  );
  const okCount = results.filter((r) => r.status === "fulfilled").length;
  const blocked = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.equal(okCount, DEFAULT_OUTBOUND_BLAST_RULES.wx_refund_auto.maxCount15m);
  assert.equal(blocked.length, 1);
  assert.ok(blocked[0]!.reason instanceof AppError && blocked[0]!.reason.code === ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN);
  assert.equal(ports.logs.refunds.length, 5, "6th auto-refund must NOT hit payment gateway");

  // Retry with existing dedupKey is idempotent (does not trip or double-count)
  await consumeOutboundBlastBudget(sharedDb, { channel: "wx_refund_auto", amountFen: 10_000, dedupKey: "ref_bl_0", nowUtcMs: T0 });

  // Explicit manual admin rescue bypasses auto refund blast breaker
  await callWxInitiateRefund(sharedDb, ports.payment, {
    orderId: "ord_manual_rescue",
    outRefundNo: "ref_manual_rescue",
    refundFen: asFen(50_000),
    totalFen: asFen(50_000),
    reason: "manual rescue",
    isManualAdminRescue: true,
    nowUtcMs: T0,
  });
  assert.equal(ports.logs.refunds.length, 6);

  // Amount cap check on a fresh 15m window (¥600 + ¥500 > ¥1,000)
  const dbAmt = new InMemoryDb();
  await consumeOutboundBlastBudget(dbAmt, { channel: "wx_refund_auto", amountFen: 60_000, dedupKey: "amt_1", nowUtcMs: T0 });
  await assert.rejects(
    () => consumeOutboundBlastBudget(dbAmt, { channel: "wx_refund_auto", amountFen: 50_000, dedupKey: "amt_2", nowUtcMs: T0 + 1000 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN,
  );
  // After 16 minutes, 15m window resets
  const after16m = await consumeOutboundBlastBudget(dbAmt, { channel: "wx_refund_auto", amountFen: 50_000, dedupKey: "amt_3", nowUtcMs: T0 + 16 * MINUTE_MS });
  assert.equal(after16m.count15m, 1);
  assert.equal(after16m.count24h, 2);

  // Kuaidi100 auto-pickup blast breaker releases lock cleanly without incrementing retry count or holding package
  const kdDb = new InMemoryDb();
  for (let i = 0; i < DEFAULT_OUTBOUND_BLAST_RULES.kuaidi100_pickup_auto.maxCount15m; i++) {
    await consumeOutboundBlastBudget(kdDb, { channel: "kuaidi100_pickup_auto", dedupKey: `kd_seed_${i}`, nowUtcMs: T0 });
  }
  const wAddr = { _id: "addr_w_b1" as any, ownerUserId: asUserId("usr_wb1"), type: "weaver_send" as const, contactName: "张织女", contactPhone: "13800001111", province: "浙江省", city: "杭州市", district: "西湖区", detail: "测试路1号", isDefault: true, updatedAt: T0 };
  const bAddr = { _id: "addr_b_b1" as any, ownerUserId: asUserId("usr_bb1"), type: "buyer_recv" as const, contactName: "李买家", contactPhone: "13900002222", province: "上海市", city: "上海市", district: "徐汇区", detail: "测试路2号", isDefault: true, updatedAt: T0 };
  const kdPkg = mkPkg("pkg_kd_blast", { channel: "mp_wechat", status: "ready_to_ship", assignedWeaverId: asUserId("usr_wb1"), orderIds: [asOrderId("ord_kb1")] });
  const kdShip = mkShipment(kdPkg._id, { fulfillMode: "kuaidi100_pickup", status: "ready_to_ship", senderAddrId: wAddr._id, receiverAddrId: bAddr._id });
  await putMany(kdDb, [
    [COLLECTIONS.ADDRESSES, wAddr],
    [COLLECTIONS.ADDRESSES, bAddr],
    [COLLECTIONS.ORDER_PACKAGES, kdPkg],
    [COLLECTIONS.SHIPMENTS, kdShip],
  ]);
  await assert.rejects(
    () => scheduleMpPickupForShipment(kdDb, kdPkg._id, ports.logistics, T0),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN,
  );
  const afterKdShip = await kdDb.get(COLLECTIONS.SHIPMENTS, kdShip._id);
  const afterKdPkg = await kdDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, kdPkg._id);
  assert.equal(afterKdShip?.pickupSchedulingLockAt, undefined);
  assert.equal(afterKdShip?.pickupRetryCount, 0);
  assert.equal(afterKdPkg?.status, "ready_to_ship");

  // SMS blast breaker prevents exceeding 10/15m and cleans up dedup notification doc
  const smsDb = new InMemoryDb();
  const smsPorts = createMockExternalPorts();
  for (let i = 0; i < DEFAULT_OUTBOUND_BLAST_RULES.urgent_sms.maxCount15m; i++) {
    const sent = await sendDedupAdminUrgentSms(smsDb, {
      dedupId: `sms_ok_${i}`, scene: "test", payload: {}, phone: "13800009999", templateCode: "SMS_TEST", smsParams: {}, notifyPort: smsPorts.notify, nowUtcMs: T0,
    });
    assert.equal(sent, true);
  }
  const blockedSms = await sendDedupAdminUrgentSms(smsDb, {
    dedupId: "sms_blocked_11", scene: "test", payload: {}, phone: "13800009999", templateCode: "SMS_TEST", smsParams: {}, notifyPort: smsPorts.notify, nowUtcMs: T0,
  });
  assert.equal(blockedSms, false);
  assert.equal(smsPorts.logs.notifications.length, 10);
  assert.equal(await smsDb.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, "sms_blocked_11" as any), null);

  // runWithOutboundBlastChecked avoids double counting
  let innerChecked = false;
  await runWithOutboundBlastChecked("urgent_sms", async () => {
    const r = await consumeOutboundBlastBudget(smsDb, { channel: "urgent_sms", nowUtcMs: T0 });
    innerChecked = r.allowed && r.deduped;
  });
  assert.equal(innerChecked, true);
  assert.equal((await sweepOverdueMpPickups(kdDb, undefined, T0)).checkedCount, 0);
  assert.equal(asPackageId("pkg_kd_blast"), kdPkg._id);
});

test("BP11-04 (#154 F02/F03, BP14-D10): sendDedupAdminUrgentSms forbids TxDbAdapter, enforces non-tx blast budget, and sub-threshold DB IO errors log structured warn", async () => {
  // F02 / BP14-D10: sendDedupAdminUrgentSms requires DbAdapter (compile-time) and rejects isTransaction=true (runtime).
  const db = new InMemoryDb();
  const innerDedupedResults: boolean[] = [];
  let sentCount = 0;
  const wrappedPort = {
    sendUrgentSms: async () => {
      const check = await consumeOutboundBlastBudget(db, { channel: "urgent_sms", nowUtcMs: T0 });
      innerDedupedResults.push(check.deduped);
      sentCount++;
      return { delivered: true, messageId: `msg_${sentCount}` };
    },
  };
  await assert.rejects(
    () => db.transaction((tx) =>
      // @ts-expect-error sendDedupAdminUrgentSms requires DbAdapter and forbids TxDbAdapter
      sendDedupAdminUrgentSms(tx, {
        dedupId: "tx_sms_forbidden", scene: "tx_test", payload: {}, phone: "13800009999", templateCode: "SMS_TEST", smsParams: {}, notifyPort: wrappedPort, nowUtcMs: T0,
      }),
    ),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );
  assert.equal(sentCount, 0);
  assert.equal(await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId("tx_sms_forbidden")), null);
  assert.equal(await db.get(COLLECTIONS.CONFIG, outboundBlastDocId("urgent_sms")), null);

  for (let i = 0; i < DEFAULT_OUTBOUND_BLAST_RULES.urgent_sms.maxCount15m; i++) {
    const ok = await sendDedupAdminUrgentSms(db, {
      dedupId: `nontx_sms_${i}`, scene: "nontx_test", payload: {}, phone: "13800009999", templateCode: "SMS_TEST", smsParams: {}, notifyPort: wrappedPort, nowUtcMs: T0,
    });
    assert.equal(ok, true);
  }
  assert.equal(innerDedupedResults.length, 10);
  assert.ok(innerDedupedResults.every((d) => d === true), "non-tx SMS must guard inner sendUrgentSms via runWithOutboundBlastChecked to avoid double counting");

  const blocked11th = await sendDedupAdminUrgentSms(db, {
    dedupId: "nontx_sms_11", scene: "nontx_test", payload: {}, phone: "13800009999", templateCode: "SMS_TEST", smsParams: {}, notifyPort: wrappedPort, nowUtcMs: T0,
  });
  assert.equal(blocked11th, false, "11th non-tx SMS must be blocked by outer blast breaker");
  assert.equal(sentCount, 10);
  assert.equal(await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId("nontx_sms_11")), null);

  // F03: sub-threshold systemic DB IO errors (1..threshold-1) emit structured console.warn
  const warns: string[] = [];
  const prevWarn = console.warn;
  console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
  try {
    const tracker = new BatchSystemicFaultTracker();
    for (let i = 1; i < SYSTEMIC_DB_IO_FAILURE_THRESHOLD; i++) {
      const r = await runQuarantinedEntityStep(
        { db, service: "testSvc", operation: "testOp", entityId: `ent_${i}`, tracker },
        async () => { throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }); },
      );
      assert.equal(r.status, "cas_skipped");
    }
    const parsed = warns
      .map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; } })
      .filter((o): o is Record<string, unknown> => o !== null && o.action === "runQuarantinedEntityStep.systemicDbErrorSkipped");
    assert.equal(parsed.length, SYSTEMIC_DB_IO_FAILURE_THRESHOLD - 1);
    assert.deepEqual(parsed.map((o) => o.consecutiveFailures), [1, 2, 3, 4]);
    assert.ok(parsed.every((o) => o.threshold === SYSTEMIC_DB_IO_FAILURE_THRESHOLD && o.level === "warn" && o.stepService === "testSvc" && o.operation === "testOp"));
  } finally {
    console.warn = prevWarn;
  }
});

test("BP14-D5.1: sweepOffersAndStalledPackages quarantines single poison expired offer, finishes healthy offers/stalls/awaitingSeal, and trips on 5th consecutive DB IO error", async () => {
  const db = new InMemoryDb();
  const wPoison = mkWeaver("usr_d5_wp", { weaverNo: "ZJ26501", pool: "mp", acceptingOrders: true, consecutiveTimeouts: 0 });
  const wOk = mkWeaver("usr_d5_wo", { weaverNo: "ZJ26502", pool: "mp", acceptingOrders: true, consecutiveTimeouts: 0 });
  const wStall = mkWeaver("usr_d5_ws", { weaverNo: "ZJ26503", pool: "mp", acceptingOrders: true });
  const pkgPoison = mkPkg("pkg_d5_off_p", { status: "offered", assignedWeaverId: wPoison._id, attemptCount: 1, orderIds: [asOrderId("ord_d5_p")] });
  const offPoison = mkOffer(dispatchOfferId(pkgPoison._id, 1), pkgPoison._id, wPoison._id, { attemptNo: 1, status: "pending", expireAt: T0 - MINUTE_MS });
  const pkgOk = mkPkg("pkg_d5_off_ok", { status: "offered", assignedWeaverId: wOk._id, attemptCount: 1, orderIds: [asOrderId("ord_d5_o")] });
  const offOk = mkOffer(dispatchOfferId(pkgOk._id, 1), pkgOk._id, wOk._id, { attemptNo: 1, status: "pending", expireAt: T0 - MINUTE_MS });
  const pkgStall = mkPkg("pkg_d5_stall", { status: "making", assignedWeaverId: wStall._id, queueSeq: 1, acceptedAt: T0 - 30 * HOUR_MS, lastProgressAt: T0 - 30 * HOUR_MS, orderIds: [asOrderId("ord_d5_s")] });
  const pkgAwait = mkPkg("pkg_d5_await", { status: "awaiting_seal", assignedWeaverId: wStall._id, lastProgressAt: T0 - 30 * HOUR_MS, updatedAt: T0 - 30 * HOUR_MS, orderIds: [asOrderId("ord_d5_a")] });
  await putMany(db, [
    [COLLECTIONS.USERS, wPoison],
    [COLLECTIONS.USERS, wOk],
    [COLLECTIONS.USERS, wStall],
    [COLLECTIONS.ORDER_PACKAGES, pkgPoison],
    [COLLECTIONS.DISPATCH_OFFERS, offPoison],
    [COLLECTIONS.ORDER_PACKAGES, pkgOk],
    [COLLECTIONS.DISPATCH_OFFERS, offOk],
    [COLLECTIONS.ORDER_PACKAGES, pkgStall],
    [COLLECTIONS.ORDER_PACKAGES, pkgAwait],
  ]);

  const origTx = db.transaction.bind(db);
  db.transaction = (async <T>(fn: Parameters<typeof db.transaction<T>>[0]): Promise<T> =>
    origTx(async (tx) => {
      const origGet = tx.get.bind(tx);
      const getWrapper: typeof tx.get = async (col, id) => {
        if (col === COLLECTIONS.ORDER_PACKAGES && id === pkgPoison._id) {
          throw new Error("CORRUPT_DOC_READ_FAIL");
        }
        return origGet(col, id);
      };
      tx.get = getWrapper;
      return fn(tx);
    })) as typeof db.transaction;

  const res = await sweepOffersAndStalledPackages(db, T0);
  assert.deepEqual(res, { timedOutOffers: 1, promptedStalls: 1, reclaimedStalls: 0, awaitingSealAlerts: 1 });
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgPoison._id))?.status, "offered");
  assert.equal((await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offPoison._id))?.status, "pending");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgOk._id))?.status, "waiting_dispatch");
  assert.equal((await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offOk._id))?.status, "timeout");
  const dlqs = (await listOpenDeadLetters(db, 20)).filter((d) => d.scene === DLQ_INVARIANT_QUARANTINE_SCENE);
  assert.equal(dlqs.length, 1);
  assert.equal(dlqs[0]?.service, "dispatch");
  assert.equal(dlqs[0]?.operation, "sweep_expired_offer");
  assert.equal(dlqs[0]?.targetId, offPoison._id);

  // 5 consecutive systemic DB IO errors must trip BatchSystemicFaultTracker and throw
  const ioDb = new InMemoryDb();
  for (let i = 1; i <= SYSTEMIC_DB_IO_FAILURE_THRESHOLD; i++) {
    const pid = asPackageId(`pkg_d5_io_${i}`);
    await putMany(ioDb, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { status: "offered", assignedWeaverId: wOk._id, attemptCount: 1, orderIds: [asOrderId(`ord_d5_io_${i}`)] })],
      [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId(pid, 1), pid, wOk._id, { attemptNo: 1, status: "pending", expireAt: T0 - MINUTE_MS })],
    ]);
  }
  let ioAttempts = 0;
  ioDb.transaction = (async () => {
    ioAttempts++;
    throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
  }) as typeof ioDb.transaction;
  await assert.rejects(() => sweepOffersAndStalledPackages(ioDb, T0), /ECONNRESET/);
  assert.equal(ioAttempts, SYSTEMIC_DB_IO_FAILURE_THRESHOLD);
});

test("BP14-D5.2: sweepPhotoReviewSla quarantines poison review, keeps slaAlertedAt+ticket+alert atomic in one tx, closes racing cancelled pkg, and trips on 5th DB IO error", async () => {
  const db = new InMemoryDb();
  const w = mkWeaver("usr_d5_qcw", { weaverNo: "ZJ26504", pool: "mp" });
  const mkRev = (id: string, targetId: string): PhotoReviewDoc => ({
    _id: asPhotoReviewId(id),
    scene: "shipment_qc",
    targetId: asPackageId(targetId),
    weaverId: w._id,
    skuCode: asSkuCode("TZ-SASA-01"),
    photoSlots: { frontOnScaleCard: "cloud://f.jpg", sidePlumpness: "cloud://s.jpg" },
    photoFileIds: ["cloud://f.jpg", "cloud://s.jpg"],
    imageHashes: ["h1", "h2"],
    isCalibrationSample: false,
    duplicateFlag: false,
    requiredVotes: 1,
    voteCount: 0,
    status: "pending",
    slaDeadlineAt: T0 - MINUTE_MS,
    version: 1,
    createdAt: T0 - 3 * HOUR_MS,
  });
  const pkgP = mkPkg("pkg_d5_qc_p", { status: "photo_review", assignedWeaverId: w._id, orderIds: [asOrderId("ord_d5_qp")] });
  const pkgOk = mkPkg("pkg_d5_qc_ok", { status: "photo_review", assignedWeaverId: w._id, orderIds: [asOrderId("ord_d5_qo")] });
  const pkgRace = mkPkg("pkg_d5_qc_race", { status: "photo_review", assignedWeaverId: w._id, orderIds: [asOrderId("ord_d5_qr")] });
  const revP = mkRev("rev_d5_poison", pkgP._id);
  const revOk = mkRev("rev_d5_ok", pkgOk._id);
  const revRace = mkRev("rev_d5_race", pkgRace._id);
  await putMany(db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, pkgP],
    [COLLECTIONS.ORDER_PACKAGES, pkgOk],
    [COLLECTIONS.ORDER_PACKAGES, pkgRace],
    [COLLECTIONS.PHOTO_REVIEWS, revP],
    [COLLECTIONS.PHOTO_REVIEWS, revOk],
    [COLLECTIONS.PHOTO_REVIEWS, revRace],
  ]);

  let failOkTicketOnce = true;
  let raceCancelledOnce = false;
  const origTx = db.transaction.bind(db);
  db.transaction = (async <T>(fn: Parameters<typeof db.transaction<T>>[0]): Promise<T> =>
    origTx(async (tx) => {
      const origGet = tx.get.bind(tx);
      const origInsert = tx.insert.bind(tx);
      const getWrapper: typeof tx.get = async (col, id) => {
        if (col === COLLECTIONS.ORDER_PACKAGES && id === pkgRace._id && !raceCancelledOnce) {
          raceCancelledOnce = true;
          const cur = await origGet<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgRace._id);
          if (cur) await reversePackageInTx(tx, cur, { toStatus: "cancelled_made", nowUtcMs: T0 });
        }
        return origGet(col, id);
      };
      const insertWrapper: typeof tx.insert = (col, doc) => {
        const docId = (doc as { _id?: string })._id;
        if (col === COLLECTIONS.TICKETS && docId === `tkt_qc_sla_${revP._id}`) {
          return Promise.reject(new Error("SINGLE_REVIEW_TX_FAILURE"));
        }
        if (col === COLLECTIONS.TICKETS && docId === `tkt_qc_sla_${revOk._id}` && failOkTicketOnce) {
          failOkTicketOnce = false;
          return Promise.reject(new Error("TRANSIENT_TICKET_CRASH"));
        }
        return origInsert(col, doc);
      };
      tx.get = getWrapper;
      tx.insert = insertWrapper;
      return fn(tx);
    })) as typeof db.transaction;

  const first = await sweepPhotoReviewSla(db, T0);
  assert.deepEqual(first, { autoApproved: 0, escalatedToAdmin: 0, autoClosedCancelled: 1 });
  // Both revP and revOk MUST have rolled back slaAlertedAt (no lost SLA alert after CAS!)
  assert.equal((await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, revP._id))?.slaAlertedAt, undefined);
  assert.equal((await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, revOk._id))?.slaAlertedAt, undefined);
  assert.equal(await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_qc_sla_${revOk._id}`)), null);
  assert.equal((await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, revRace._id))?.status, "rejected");
  assert.equal(await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_qc_sla_${revRace._id}`)), null);

  const qcDlqs = (await listOpenDeadLetters(db, 20)).filter((d) => d.scene === DLQ_INVARIANT_QUARANTINE_SCENE);
  assert.equal(qcDlqs.some((d) => d.service === "fulfillment_qc" && d.operation === "sweep_photo_review_sla" && d.targetId === revP._id), true);

  // Next sweep retries revOk cleanly and writes slaAlertedAt + ticket + system alert atomically
  const second = await sweepPhotoReviewSla(db, T0 + 1000);
  assert.deepEqual(second, { autoApproved: 0, escalatedToAdmin: 1, autoClosedCancelled: 0 });
  const revOkAfter = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, revOk._id);
  assert.equal(revOkAfter?.status, "pending");
  assert.equal(revOkAfter?.slaAlertedAt, T0 + 1000);
  assert.ok(await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_qc_sla_${revOk._id}`)));
  assert.ok(await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, `alert_qc_sla_${revOk._id}` as NotificationDoc["_id"]));

  // 5 consecutive systemic DB IO errors must throw
  const ioDb = new InMemoryDb();
  for (let i = 1; i <= SYSTEMIC_DB_IO_FAILURE_THRESHOLD; i++) {
    const pid = asPackageId(`pkg_d5_qio_${i}`);
    await putMany(ioDb, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { status: "photo_review", assignedWeaverId: w._id, orderIds: [asOrderId(`ord_d5_qio_${i}`)] })],
      [COLLECTIONS.PHOTO_REVIEWS, mkRev(`rev_d5_qio_${i}`, pid)],
    ]);
  }
  ioDb.transaction = (async () => {
    throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
  }) as typeof ioDb.transaction;
  await assert.rejects(() => sweepPhotoReviewSla(ioDb, T0), /ECONNRESET/);
});

test("BP14-D5.3: sweepUnscheduledMpPickups trips BatchSystemicFaultTracker on 5th consecutive DB IO error", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const wAddr = { _id: "addr_d5_w" as const, ownerUserId: asUserId("usr_d5_wb"), type: "weaver_send" as const, contactName: "张织女", contactPhone: "13800001111", province: "浙江省", city: "杭州市", district: "西湖区", detail: "测试路1号", isDefault: true, updatedAt: T0 };
  const bAddr = { _id: "addr_d5_b" as const, ownerUserId: asUserId("usr_d5_bb"), type: "buyer_recv" as const, contactName: "李买家", contactPhone: "13900002222", province: "上海市", city: "上海市", district: "徐汇区", detail: "测试路2号", isDefault: true, updatedAt: T0 };
  await putMany(db, [[COLLECTIONS.ADDRESSES, wAddr], [COLLECTIONS.ADDRESSES, bAddr]]);
  for (let i = 1; i <= SYSTEMIC_DB_IO_FAILURE_THRESHOLD + 1; i++) {
    const pid = asPackageId(`pkg_d5_pu_${i}`);
    const oid = asOrderId(`ord_d5_pu_${i}`);
    await putMany(db, [
      [COLLECTIONS.ORDERS, mkOrder(oid, { buyerUserId: bAddr.ownerUserId, receiverAddrId: bAddr._id })],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { channel: "mp_wechat", status: "ready_to_ship", assignedWeaverId: wAddr.ownerUserId, orderIds: [oid] })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "kuaidi100_pickup", status: "ready_to_ship", senderAddrId: wAddr._id, receiverAddrId: bAddr._id })],
    ]);
  }
  const origAtomic = db.atomicUpdate.bind(db);
  let pickupLockFails = 0;
  db.atomicUpdate = (async (col: Parameters<typeof db.atomicUpdate>[0], id: Parameters<typeof db.atomicUpdate>[1], guard: Parameters<typeof db.atomicUpdate>[2], mutate: Parameters<typeof db.atomicUpdate>[3]) => {
    if (col === COLLECTIONS.SHIPMENTS) {
      pickupLockFails++;
      throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
    }
    return origAtomic(col, id, guard, mutate);
  }) as typeof db.atomicUpdate;
  await assert.rejects(() => sweepUnscheduledMpPickups(db, ports.logistics, T0), /ECONNRESET/);
  assert.equal(pickupLockFails, SYSTEMIC_DB_IO_FAILURE_THRESHOLD);
});

test("BP14-D5.4 (/interrogate): preserves faultTracker on TxAbortSentinel & already-alerted skip, maps DATABASE_TRANSACTION_CONFLICT to cas_skipped, quarantines invalid targetId, and survives 2-call DB blip in pickup sweep", async () => {
  // 1) dispatch.ts: TxAbortSentinel between 4 and 1 DB IO error must NOT reset faultTracker
  const dbDisp = new InMemoryDb();
  const w = mkWeaver("usr_d5_int_w", { weaverNo: "ZJ26601", pool: "mp", acceptingOrders: true, consecutiveTimeouts: 0 });
  await putMany(dbDisp, [[COLLECTIONS.USERS, w]]);
  for (let i = 1; i <= 6; i++) {
    const pid = asPackageId(`pkg_d5_txab_${i}`);
    await putMany(dbDisp, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { status: "offered", assignedWeaverId: w._id, attemptCount: 1, orderIds: [asOrderId(`ord_d5_txab_${i}`)] })],
      [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId(pid, 1), pid, w._id, { attemptNo: 1, status: "pending", expireAt: T0 - MINUTE_MS })],
    ]);
  }
  let txIdx = 0;
  const origDispTx = dbDisp.transaction.bind(dbDisp);
  dbDisp.transaction = (async <T>(fn: Parameters<typeof dbDisp.transaction<T>>[0]): Promise<T> => {
    txIdx++;
    if (txIdx <= 4 || txIdx === 6) throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
    return origDispTx(async (tx) => {
      const origAu = tx.atomicUpdate.bind(tx);
      const auWrapper: typeof tx.atomicUpdate = async (col, id, guard, mutate) => {
        if (col === COLLECTIONS.ORDER_PACKAGES && String(id) === "pkg_d5_txab_5") return { updated: false, doc: null };
        return origAu(col, id, guard, mutate);
      };
      tx.atomicUpdate = auWrapper;
      return fn(tx);
    });
  }) as typeof dbDisp.transaction;
  await assert.rejects(() => sweepOffersAndStalledPackages(dbDisp, T0), /ECONNRESET/);
  assert.equal(txIdx, 6);

  // 2) dispatch.ts: exhausted DATABASE_TRANSACTION_CONFLICT maps to cas_skipped (no quarantine DLQ)
  const dbConf = new InMemoryDb();
  const pkgC = mkPkg("pkg_d5_conf", { status: "offered", assignedWeaverId: w._id, attemptCount: 1, orderIds: [asOrderId("ord_d5_conf")] });
  const offC = mkOffer(dispatchOfferId(pkgC._id, 1), pkgC._id, w._id, { attemptNo: 1, status: "pending", expireAt: T0 - MINUTE_MS });
  await putMany(dbConf, [[COLLECTIONS.USERS, w], [COLLECTIONS.ORDER_PACKAGES, pkgC], [COLLECTIONS.DISPATCH_OFFERS, offC]]);
  dbConf.transaction = (async () => {
    throw Object.assign(new Error("DATABASE_TRANSACTION_CONFLICT"), { code: "DATABASE_TRANSACTION_CONFLICT" });
  }) as typeof dbConf.transaction;
  const confRes = await sweepOffersAndStalledPackages(dbConf, T0);
  assert.equal(confRes.timedOutOffers, 0);
  assert.equal((await listOpenDeadLetters(dbConf, 10)).filter((d) => d.scene === DLQ_INVARIANT_QUARANTINE_SCENE).length, 0);

  // 3) photoReviewOps.ts: invalid targetId is quarantined without blocking healthy overdue review
  const dbBad = new InMemoryDb();
  const pkgOk = mkPkg("pkg_d5_valid", { status: "photo_review", assignedWeaverId: w._id, orderIds: [asOrderId("ord_d5_valid")] });
  const mkRevDoc = (id: string, targetId: string, extra?: Partial<PhotoReviewDoc>): PhotoReviewDoc => ({
    _id: asPhotoReviewId(id),
    scene: "shipment_qc",
    targetId: targetId as PhotoReviewDoc["targetId"],
    weaverId: w._id,
    skuCode: asSkuCode("TZ-SASA-01"),
    photoSlots: { frontOnScaleCard: "cloud://f.jpg", sidePlumpness: "cloud://s.jpg" },
    photoFileIds: ["cloud://f.jpg", "cloud://s.jpg"],
    imageHashes: ["h1", "h2"],
    isCalibrationSample: false,
    duplicateFlag: false,
    requiredVotes: 1,
    voteCount: 0,
    status: "pending",
    slaDeadlineAt: T0 - MINUTE_MS,
    version: 1,
    createdAt: T0 - 3 * HOUR_MS,
    ...extra,
  });
  await putMany(dbBad, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, pkgOk],
    [COLLECTIONS.PHOTO_REVIEWS, mkRevDoc("rev_d5_bad_tgt", "pkg/bad")],
    [COLLECTIONS.PHOTO_REVIEWS, mkRevDoc("rev_d5_valid", pkgOk._id)],
  ]);
  const badTgtRes = await sweepPhotoReviewSla(dbBad, T0);
  assert.equal(badTgtRes.escalatedToAdmin, 1);
  assert.ok((await dbBad.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId("rev_d5_valid")))?.slaAlertedAt);
  assert.equal((await listOpenDeadLetters(dbBad, 10)).some((d) => d.scene === DLQ_INVARIANT_QUARANTINE_SCENE && d.targetId === "rev_d5_bad_tgt"), true);

  // 4) photoReviewOps.ts: already-alerted review skip does not reset faultTracker
  const dbSkip2 = new InMemoryDb();
  const skipItems2: Array<[Parameters<typeof putMany>[1][number][0], Parameters<typeof putMany>[1][number][1]]> = [[COLLECTIONS.USERS, w]];
  for (let i = 0; i < 17; i++) {
    const pid = asPackageId(`pkg_d5_s2_${i}`);
    skipItems2.push([COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { status: "photo_review", assignedWeaverId: w._id, orderIds: [asOrderId(`ord_d5_s2_${i}`)] })]);
    skipItems2.push([COLLECTIONS.PHOTO_REVIEWS, mkRevDoc(`rev_d5_s2_${i}`, pid, i === 16 ? { slaAlertedAt: T0 - 1000 } : undefined)]);
  }
  await putMany(dbSkip2, skipItems2);
  const origFwSkip = dbSkip2.findWhere.bind(dbSkip2);
  dbSkip2.findWhere = (async (...args: Parameters<typeof dbSkip2.findWhere>) => {
    const rows = await origFwSkip(...args);
    if (args[0] === COLLECTIONS.PHOTO_REVIEWS) {
      return [...rows].sort((a, b) => Number(String((a as { _id?: unknown })._id).split("_")[3]) - Number(String((b as { _id?: unknown })._id).split("_")[3]));
    }
    return rows;
  }) as typeof dbSkip2.findWhere;
  let s2Started = 0;
  let s2ReadyRes: (() => void) | undefined;
  let s2FourDoneRes: (() => void) | undefined;
  const s2Ready = new Promise<void>((r) => { s2ReadyRes = r; });
  const s2FourDone = new Promise<void>((r) => { s2FourDoneRes = r; });
  const s2Gates = new Map<number, () => void>();
  const releaseAllGates = () => { for (const release of s2Gates.values()) release(); s2Gates.clear(); };
  const raceBound = <T>(p: Promise<T>, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      p,
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`BP14-D5.4 timeout waiting for ${label} (s2Started=${s2Started})`)), 3000); }),
    ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  };
  let s2Skipped = 0;
  const prevS2Warn = console.warn;
  console.warn = (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (line.includes("rev_d5_s2_") && line.includes("systemicDbErrorSkipped")) {
      s2Skipped++;
      if (s2Skipped === 4) s2FourDoneRes?.();
    }
    prevS2Warn(...args);
  };
  try {
    dbSkip2.transaction = (async () => {
      const idx = s2Started++;
      if (s2Started === 16) s2ReadyRes?.();
      await new Promise<void>((r) => { s2Gates.set(idx, r); });
      if (idx < 8) throw Object.assign(new Error(`ECONNRESET_${idx}`), { code: "ECONNRESET" });
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "cas");
    }) as typeof dbSkip2.transaction;
    const s2Promise = sweepPhotoReviewSla(dbSkip2, T0);
    await raceBound(s2Ready, "16 concurrent transactions");
    for (let i = 0; i < 4; i++) s2Gates.get(i)?.();
    await raceBound(s2FourDone, "4 systemicDbErrorSkipped logs");
    for (let i = 4; i < 16; i++) s2Gates.get(i)?.();
    await assert.rejects(() => raceBound(s2Promise, "sweepPhotoReviewSla rejection"), /ECONNRESET_4/);
  } finally {
    console.warn = prevS2Warn;
    releaseAllGates();
  }

  // 5) fulfillment.ts: 2-call transient db.transaction outage survives entity #1 inside recordDeadLetter and completes healthy shipments
  const dbPu = new InMemoryDb();
  const ports = createMockExternalPorts();
  const wAddr = { _id: "addr_d5p_w" as const, ownerUserId: w._id, type: "weaver_send" as const, contactName: "张织女", contactPhone: "13800001111", province: "浙江省", city: "杭州市", district: "西湖区", detail: "测试路1号", isDefault: true, updatedAt: T0 };
  const bAddr = { _id: "addr_d5p_b" as const, ownerUserId: asUserId("usr_d5p_b"), type: "buyer_recv" as const, contactName: "李买家", contactPhone: "13900002222", province: "上海市", city: "上海市", district: "徐汇区", detail: "测试路2号", isDefault: true, updatedAt: T0 };
  await putMany(dbPu, [[COLLECTIONS.ADDRESSES, wAddr], [COLLECTIONS.ADDRESSES, bAddr]]);
  for (let i = 1; i <= 3; i++) {
    const pid = asPackageId(`pkg_d5p_${i}`);
    const oid = asOrderId(`ord_d5p_${i}`);
    await putMany(dbPu, [
      [COLLECTIONS.ORDERS, mkOrder(oid, { buyerUserId: bAddr.ownerUserId, receiverAddrId: bAddr._id })],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { channel: "mp_wechat", status: "ready_to_ship", assignedWeaverId: w._id, orderIds: [oid] })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "kuaidi100_pickup", status: "ready_to_ship", senderAddrId: wAddr._id, receiverAddrId: bAddr._id })],
    ]);
  }
  let puTxCalls = 0;
  const origPuTx = dbPu.transaction.bind(dbPu);
  dbPu.transaction = (async <T>(fn: Parameters<typeof dbPu.transaction<T>>[0]): Promise<T> => {
    puTxCalls++;
    if (puTxCalls <= 2) throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
    return origPuTx(fn);
  }) as typeof dbPu.transaction;
  const puRes = await sweepUnscheduledMpPickups(dbPu, ports.logistics, T0);
  assert.equal(puRes.scheduledCount, 2);
  assert.equal(puRes.errors.length, 1);
});

test("BP14-D10: recordBlastDeadLetterAndAlert atomically increments retryCount under concurrent blast trips, preserves mismatched scene, recovers invalid retryCount, and never masks OUTBOUND_BLAST_BREAKER_OPEN", async () => {
  const seedOpen = async (db: InMemoryDb) => {
    for (let i = 0; i < DEFAULT_OUTBOUND_BLAST_RULES.wx_refund_auto.maxCount15m; i++) {
      await consumeOutboundBlastBudget(db, { channel: "wx_refund_auto", amountFen: 100, dedupKey: `seed_${i}`, nowUtcMs: T0 });
    }
  };
  const isBlastOpen = (r: PromiseSettledResult<unknown>) =>
    r.status === "rejected" && r.reason instanceof AppError && r.reason.code === ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN;

  // 1) Existing DLQ record + 5 concurrent trips must yield retryCount=6 (no lost update)
  const dbWarm = new InMemoryDb();
  await seedOpen(dbWarm);
  await assert.rejects(
    () => consumeOutboundBlastBudget(dbWarm, { channel: "wx_refund_auto", amountFen: 100, dedupKey: "race_warm", nowUtcMs: T0 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN,
  );
  const warmDlqId = asNotificationId("dlq_wx_refund_auto_outbound_blast_breaker_race_warm");
  assert.equal((await dbWarm.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, warmDlqId))?.payload?.retryCount, 1);
  const warmRes = await Promise.allSettled(
    Array.from({ length: 5 }, () =>
      consumeOutboundBlastBudget(dbWarm, { channel: "wx_refund_auto", amountFen: 100, dedupKey: "race_warm", nowUtcMs: T0 }),
    ),
  );
  assert.ok(warmRes.every(isBlastOpen));
  assert.equal((await dbWarm.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, warmDlqId))?.payload?.retryCount, 6);

  // 2) Cold start (missing DLQ doc) + deterministic barrier forcing all 5 callers past atomicUpdate -> null before insert
  const dbCold = new InMemoryDb();
  await seedOpen(dbCold);
  const coldDlqId = asNotificationId("dlq_wx_refund_auto_outbound_blast_breaker_race_cold");
  const origColdAu = dbCold.atomicUpdate.bind(dbCold);
  let nullHits = 0;
  let releaseColdBarrier!: () => void;
  const coldBarrier = new Promise<void>((r) => { releaseColdBarrier = r; });
  dbCold.atomicUpdate = (async (
    col: Parameters<typeof dbCold.atomicUpdate>[0],
    id: Parameters<typeof dbCold.atomicUpdate>[1],
    guard: Parameters<typeof dbCold.atomicUpdate>[2],
    mutate: Parameters<typeof dbCold.atomicUpdate>[3],
  ) => {
    const res = await origColdAu(col, id, guard, mutate);
    if (col === COLLECTIONS.NOTIFICATIONS && id === coldDlqId && !res.doc && nullHits < 5) {
      nullHits++;
      if (nullHits === 5) releaseColdBarrier();
      await coldBarrier;
    }
    return res;
  }) as typeof dbCold.atomicUpdate;
  let coldRes: PromiseSettledResult<unknown>[];
  try {
    coldRes = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        consumeOutboundBlastBudget(dbCold, { channel: "wx_refund_auto", amountFen: 100, dedupKey: "race_cold", nowUtcMs: T0 })
          .catch((err: unknown) => {
            if (!(err instanceof AppError && err.code === ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN)) releaseColdBarrier();
            throw err;
          }),
      ),
    );
  } finally {
    releaseColdBarrier();
  }
  assert.ok(coldRes.every(isBlastOpen));
  assert.equal(nullHits, 5);
  assert.equal((await dbCold.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, coldDlqId))?.payload?.retryCount, 5);

  // 3) Existing non-DLQ doc occupying dlqId is preserved without retry spin or overwrite
  const dbMismatch = new InMemoryDb();
  await seedOpen(dbMismatch);
  const mismatchId = asNotificationId("dlq_wx_refund_auto_outbound_blast_breaker_scene_conflict");
  await dbMismatch.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
    _id: mismatchId, userId: "usr_admin", channel: "system_alert", scene: "daily_due_and_stock_alert", status: "sent",
    payload: { keep: true }, createdAt: T0 - 1000, updatedAt: T0 - 1000,
  });
  let mismatchAuCalls = 0;
  const origMmAu = dbMismatch.atomicUpdate.bind(dbMismatch);
  dbMismatch.atomicUpdate = (async (
    col: Parameters<typeof dbMismatch.atomicUpdate>[0],
    id: Parameters<typeof dbMismatch.atomicUpdate>[1],
    guard: Parameters<typeof dbMismatch.atomicUpdate>[2],
    mutate: Parameters<typeof dbMismatch.atomicUpdate>[3],
  ) => {
    if (col === COLLECTIONS.NOTIFICATIONS && id === mismatchId) mismatchAuCalls++;
    return origMmAu(col, id, guard, mutate);
  }) as typeof dbMismatch.atomicUpdate;
  await assert.rejects(
    () => consumeOutboundBlastBudget(dbMismatch, { channel: "wx_refund_auto", amountFen: 100, dedupKey: "scene_conflict", nowUtcMs: T0 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN,
  );
  assert.equal(mismatchAuCalls, 1);
  const mmDoc = await dbMismatch.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, mismatchId);
  assert.equal(mmDoc?.scene, "daily_due_and_stock_alert");
  assert.equal(mmDoc?.status, "sent");
  assert.equal(mmDoc?.payload?.keep, true);

  // 4) Corrupted non-positive / non-integer retryCount recovers from baseline 1 -> 2, and MAX_SAFE_INTEGER saturates
  const dbBad = new InMemoryDb();
  await seedOpen(dbBad);
  const badId = asNotificationId("dlq_wx_refund_auto_outbound_blast_breaker_bad_retry");
  await dbBad.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
    _id: badId, userId: "usr_admin", channel: "system_alert", scene: "dlq_external_call", status: "sent",
    payload: { retryCount: 0 }, createdAt: T0 - 1000, updatedAt: T0 - 1000,
  });
  await assert.rejects(
    () => consumeOutboundBlastBudget(dbBad, { channel: "wx_refund_auto", amountFen: 100, dedupKey: "bad_retry", nowUtcMs: T0 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN,
  );
  const badAfter = await dbBad.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, badId);
  assert.equal(badAfter?.status, "queued");
  assert.equal(badAfter?.payload?.retryCount, 2);

  const maxId = asNotificationId("dlq_wx_refund_auto_outbound_blast_breaker_max_retry");
  await dbBad.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
    _id: maxId, userId: "usr_admin", channel: "system_alert", scene: "dlq_external_call", status: "sent",
    payload: { retryCount: Number.MAX_SAFE_INTEGER }, createdAt: T0 - 1000, updatedAt: T0 - 1000,
  });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(
      () => consumeOutboundBlastBudget(dbBad, { channel: "wx_refund_auto", amountFen: 100, dedupKey: "max_retry", nowUtcMs: T0 + i }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN,
    );
  }
  const maxAfter = await dbBad.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, maxId);
  assert.equal(maxAfter?.payload?.retryCount, Number.MAX_SAFE_INTEGER);
  assert.equal(Number.isSafeInteger(maxAfter?.payload?.retryCount), true);

  // 5) Exhausted DLQ retry loop logs outboundBlast.recordDlqFailed and still throws OUTBOUND_BLAST_BREAKER_OPEN
  const dbEx = new InMemoryDb();
  await seedOpen(dbEx);
  const exId = asNotificationId("dlq_wx_refund_auto_outbound_blast_breaker_exhaust_dlq");
  let exAuCalls = 0;
  const origExAu = dbEx.atomicUpdate.bind(dbEx);
  const origExInsert = dbEx.insert.bind(dbEx);
  dbEx.atomicUpdate = (async (
    col: Parameters<typeof dbEx.atomicUpdate>[0],
    id: Parameters<typeof dbEx.atomicUpdate>[1],
    guard: Parameters<typeof dbEx.atomicUpdate>[2],
    mutate: Parameters<typeof dbEx.atomicUpdate>[3],
  ) => {
    if (col === COLLECTIONS.NOTIFICATIONS && id === exId) {
      exAuCalls++;
      return { updated: false, doc: null };
    }
    return origExAu(col, id, guard, mutate);
  }) as typeof dbEx.atomicUpdate;
  dbEx.insert = (async (col: Parameters<typeof dbEx.insert>[0], doc: Parameters<typeof dbEx.insert>[1]) => {
    if (col === COLLECTIONS.NOTIFICATIONS && (doc as { _id?: string })._id === exId) {
      return { inserted: false };
    }
    return origExInsert(col, doc);
  }) as typeof dbEx.insert;
  const errLogs: string[] = [];
  const prevErr = console.error;
  console.error = (...args: unknown[]) => { errLogs.push(args.map(String).join(" ")); };
  try {
    await assert.rejects(
      () => consumeOutboundBlastBudget(dbEx, { channel: "wx_refund_auto", amountFen: 100, dedupKey: "exhaust_dlq", nowUtcMs: T0 }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN,
    );
  } finally {
    console.error = prevErr;
  }
  assert.equal(exAuCalls, 8);
  assert.ok(errLogs.some((l) => l.includes("outboundBlast.recordDlqFailed") && l.includes(exId)));

  // 6) Transient CAS_CONFLICT / DATABASE_TRANSACTION_CONFLICT thrown by atomicUpdate retries within loop
  const dbCas = new InMemoryDb();
  await seedOpen(dbCas);
  const casId = asNotificationId("dlq_wx_refund_auto_outbound_blast_breaker_cas_retry");
  let casAuCalls = 0;
  const origCasAu = dbCas.atomicUpdate.bind(dbCas);
  dbCas.atomicUpdate = (async (
    col: Parameters<typeof dbCas.atomicUpdate>[0],
    id: Parameters<typeof dbCas.atomicUpdate>[1],
    guard: Parameters<typeof dbCas.atomicUpdate>[2],
    mutate: Parameters<typeof dbCas.atomicUpdate>[3],
  ) => {
    if (col === COLLECTIONS.NOTIFICATIONS && id === casId) {
      casAuCalls++;
      if (casAuCalls === 1) throw new AppError(ERROR_CODES.CAS_CONFLICT, "transient cas");
      if (casAuCalls === 2) throw Object.assign(new Error("DATABASE_TRANSACTION_CONFLICT"), { code: "DATABASE_TRANSACTION_CONFLICT" });
    }
    return origCasAu(col, id, guard, mutate);
  }) as typeof dbCas.atomicUpdate;
  await assert.rejects(
    () => consumeOutboundBlastBudget(dbCas, { channel: "wx_refund_auto", amountFen: 100, dedupKey: "cas_retry", nowUtcMs: T0 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN,
  );
  assert.equal(casAuCalls, 3);
  assert.equal((await dbCas.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, casId))?.payload?.retryCount, 1);
});

