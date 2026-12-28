import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  HOUR_MS,
  MINUTE_MS,
  asFen,
  asOrderId,
  asPackageId,
  asSkuCode,
  asUserId,
  type NotificationDoc,
  type OrderPackageDoc,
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
  dispatchPoolTick,
  listOpenDeadLetters,
  mergeSystemConfig,
  outboundBlastDocId,
  resolveDeadLetter,
  runQuarantinedEntityStep,
  runSystemHealthCheck,
  runWithOutboundBlastChecked,
  scheduleMpPickupForShipment,
  sendDedupAdminUrgentSms,
  sweepOverdueMpPickups,
  tryHoldUnpickedPackageForQuarantine,
} from "../index.ts";
import { runTrackedCronJob } from "../services/systemOpsService.ts";
import { createHarness, mkDyRow, mkPkg, mkShipment, mkWeaver, putMany, seedCatalog } from "./_helpers.ts";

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

test("BP11-04 (#154 F02/F03): in-tx sendDedupAdminUrgentSms preserves inner blast budget check and sub-threshold DB IO errors log structured warn", async () => {
  // F02: inside db.transaction(), consumeOutboundBlastBudget is skipped by sendDedupAdminUrgentSms,
  // so it MUST NOT wrap sendUrgentSms in runWithOutboundBlastChecked("urgent_sms", ...).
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
  for (let i = 0; i < DEFAULT_OUTBOUND_BLAST_RULES.urgent_sms.maxCount15m; i++) {
    const ok = await db.transaction((tx) =>
      sendDedupAdminUrgentSms(tx, {
        dedupId: `tx_sms_${i}`, scene: "tx_test", payload: {}, phone: "13800009999", templateCode: "SMS_TEST", smsParams: {}, notifyPort: wrappedPort, nowUtcMs: T0,
      }),
    );
    assert.equal(ok, true);
  }
  assert.equal(innerDedupedResults.length, 10);
  assert.ok(innerDedupedResults.every((d) => d === false), "in-tx SMS must not suppress inner outbound blast budget check");

  const blocked11th = await db.transaction((tx) =>
    sendDedupAdminUrgentSms(tx, {
      dedupId: "tx_sms_11", scene: "tx_test", payload: {}, phone: "13800009999", templateCode: "SMS_TEST", smsParams: {}, notifyPort: wrappedPort, nowUtcMs: T0,
    }),
  );
  assert.equal(blocked11th, false, "11th in-tx SMS must be blocked by inner blast breaker");
  assert.equal(sentCount, 10);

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
