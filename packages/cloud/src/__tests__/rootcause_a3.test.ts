import assert from "node:assert/strict";
import test from "node:test";
import { patchDoc } from "./_helpers.ts";
import {
  COLLECTIONS,
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  asNonNegativeFen,
  asPackageId, asOrderId, asUserId,
  asTicketId,
  formatCstCompactYmd,
  type NotificationDoc,
  type OrderPackageDoc,
  type SystemConfigDoc,
  type TicketDoc, asSkuCode,
} from "@wxtz/shared";
import {
  ALERT_OUTBOX_SCENE,
  InMemoryDb,
  acquireConfigLease,
  alertOutboxDocId,
  createMockExternalPorts,
  dispatchCloudAction,
  listOpenDeadLetters,
  recordDeadLetter,
  releaseConfigLease,
  runSystemHealthCheck,
  saveCloudAlertWebhookConfig,
  signAdminJwt,
  type CloudRequestContext,
  type DbAdapter,
  type ManagedConfigLeaseKey,
} from "../index.ts";
import { mkShipment, putMany } from "./_helpers.ts";

const TEST_SECRET = "rootcause-a3-test-secret-0123456789";

function withThrowingFindWhere(db: InMemoryDb, shouldThrow: (col: string) => string | null): InMemoryDb {
  const wrapped = Object.create(db) as InMemoryDb;
  const origFindWhere = db.findWhere.bind(db);
  wrapped.findWhere = (async (col: any, filter: any, refine: any, opts: any) => {
    const errMsg = shouldThrow(col);
    if (errMsg) throw new Error(errMsg);
    return origFindWhere(col, filter, refine, opts);
  }) as unknown as InMemoryDb["findWhere"];
  return wrapped;
}

function makeCloudCtx(
  db: InMemoryDb,
  nowUtcMs: number,
  overrides: Partial<CloudRequestContext> = {},
): CloudRequestContext {
  return {
    db,
    ports: createMockExternalPorts(),
    invocationSource: "timer",
    envStage: "prod",
    adminJwtSecret: TEST_SECRET,
    nowUtcMs,
    ...overrides,
  };
}

function makeAdminCtx(
  db: InMemoryDb,
  nowUtcMs: number,
  overrides: Partial<CloudRequestContext> = {},
): CloudRequestContext {
  const adminToken = signAdminJwt({ sub: "usr_admin_a3", role: "admin", exp: nowUtcMs + DAY_MS }, TEST_SECRET);
  return {
    db,
    ports: createMockExternalPorts(),
    invocationSource: "http_gateway",
    envStage: "prod",
    adminJwtSecret: TEST_SECRET,
    adminToken,
    nowUtcMs,
    ...overrides,
  };
}

test("L3-01: cron.dispatchTick failure and fiveMinuteWatchdog subtask failure raise deduplicated webhook alerts and persist cron timestamps", async () => {
  const db = new InMemoryDb();
  const now = Date.UTC(2026, 11, 14, 4, 0, 0); // 12:00 CST
  await saveCloudAlertWebhookConfig(db, { url: "https://open.feishu.cn/open-apis/bot/v2/hook/a3-l3-01", enabled: true }, now);

  const webhookBodies: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    webhookBodies.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ code: 0, msg: "ok" }), { status: 200 });
  }) as typeof fetch;

  try {
    // 1. cron.dispatchTick fails -> must record cronJob_dispatchTick failed and send critical webhook alert
    const brokenDb = withThrowingFindWhere(db, (col) => (col === COLLECTIONS.ORDER_PACKAGES ? "Simulated dispatch index failure" : null));
    const dispatchRes = await dispatchCloudAction(makeCloudCtx(brokenDb, now), "cron.dispatchTick", {});
    assert.equal(dispatchRes.ok, false);
    assert.ok(webhookBodies.length >= 1, "cron.dispatchTick failure must trigger webhook alert");
    assert.ok(webhookBodies.some((b) => b.includes("dispatchTick")));
    const failedDispatchDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dispatchTick");
    assert.equal(failedDispatchDoc?.value?.status, "failed");

    // 2. fiveMinuteWatchdog subtask ('offers') fails -> must raise deduplicated webhook alert
    const beforeCount = webhookBodies.length;
    const partialBrokenDb = withThrowingFindWhere(db, (col) => (col === COLLECTIONS.DISPATCH_OFFERS ? "Simulated offers query crash" : null));
    const wdRes1 = await dispatchCloudAction(makeCloudCtx(partialBrokenDb, now), "cron.fiveMinuteWatchdog", {});
    assert.equal(wdRes1.ok, true);
    assert.ok(webhookBodies.length > beforeCount, "fiveMinuteWatchdog subtask failure must send webhook alert");
    assert.ok(webhookBodies.slice(beforeCount).some((b) => b.includes("offers")));

    // Repeat within same 30m bucket -> deduplicated (no spam)
    const afterFirstWd = webhookBodies.length;
    await dispatchCloudAction(makeCloudCtx(partialBrokenDb, now + 5 * MINUTE_MS), "cron.fiveMinuteWatchdog", {});
    assert.equal(webhookBodies.length, afterFirstWd, "Repeated identical watchdog subtask error in same bucket must be deduplicated");

    // Clean run persists cronJob_fiveMinuteWatchdog.lastSucceededAt
    const cleanAt = now + 10 * MINUTE_MS;
    const cleanWd = await dispatchCloudAction(makeCloudCtx(db, cleanAt), "cron.fiveMinuteWatchdog", {});
    assert.equal(cleanWd.ok, true);
    const wdDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_fiveMinuteWatchdog");
    assert.equal(wdDoc?.value?.lastSucceededAt, cleanAt);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("L3-03: ongoing workstation outage and open critical ticket re-alert every 4h during 08:00-22:00 CST and stop when cleared", async () => {
  const db = new InMemoryDb();
  const t0 = Date.parse("2026-12-14T08:00:00+08:00");
  await saveCloudAlertWebhookConfig(db, { url: "https://open.feishu.cn/open-apis/bot/v2/hook/a3-l3-03", enabled: true }, t0);
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "workstationHeartbeat",
    value: { shopId: "D1", autopilotEnabled: true, running: false, riskPaused: false, lastHeartbeatAt: t0 },
    updatedAt: t0,
  });
  await db.insert<TicketDoc & { alertSeverity?: string }>(COLLECTIONS.TICKETS, {
    _id: asTicketId("tkt_a3_realert_1"),
    userId: "usr_admin",
    role: "weaver",
    type: "order_issue",
    relatedId: "pkg_realert_1",
    content: "高危待处理工单",
    photoFileIds: [],
    status: "open",
    alertSeverity: "critical",
    version: 1,
    createdAt: t0,
    updatedAt: t0,
  });

  const sentPayloads: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    sentPayloads.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;

  try {
    // 08:35 CST -> initial alerts for both stale workstation (1) and open critical ticket (1)
    await dispatchCloudAction(makeCloudCtx(db, t0 + 35 * MINUTE_MS), "cron.fiveMinuteWatchdog", {});
    assert.equal(sentPayloads.length, 2);

    // 10:35 CST (+2h < 4h) -> deduped
    await dispatchCloudAction(makeCloudCtx(db, t0 + 2 * HOUR_MS + 35 * MINUTE_MS), "cron.fiveMinuteWatchdog", {});
    assert.equal(sentPayloads.length, 2);

    // 12:40 CST (+4h05m, within 08:00-22:00 CST) -> re-alerts BOTH
    await dispatchCloudAction(makeCloudCtx(db, t0 + 4 * HOUR_MS + 40 * MINUTE_MS), "cron.fiveMinuteWatchdog", {});
    assert.equal(sentPayloads.length, 4, "Must re-alert ongoing outage and open critical ticket after 4h during daytime");

    // 23:00 CST (>4h since 12:40, but quiet hours 22:00-08:00 CST) -> suppressed
    await dispatchCloudAction(makeCloudCtx(db, Date.parse("2026-12-14T23:00:00+08:00")), "cron.fiveMinuteWatchdog", {});
    assert.equal(sentPayloads.length, 4, "Quiet hours 22:00-08:00 CST must suppress re-alerts");

    // Next day 08:05 CST (daytime resumed, >4h elapsed) -> re-alerts BOTH
    await dispatchCloudAction(makeCloudCtx(db, Date.parse("2026-12-15T08:05:00+08:00")), "cron.fiveMinuteWatchdog", {});
    assert.equal(sentPayloads.length, 6, "Must resume re-alerting at 08:00 CST next day");

    // Clear both incidents: fresh heartbeat + resolve ticket
    const clearAt = Date.parse("2026-12-15T08:10:00+08:00");
    await dispatchCloudAction(makeAdminCtx(db, clearAt), "admin.workstationHeartbeat", {
      shopId: "D1",
      autopilotEnabled: true,
      running: true,
    });
    await patchDoc(
      db,
      COLLECTIONS.TICKETS,
      "tkt_a3_realert_1",
      (cur) => ({ ...cur, status: "resolved", version: cur.version + 1, updatedAt: clearAt }),
    );

    // 08:15 CST (fresh heartbeat) -> no alerts; 12:30 CST with fresh heartbeat at 12:25 -> still no alerts
    await dispatchCloudAction(makeAdminCtx(db, Date.parse("2026-12-15T12:25:00+08:00")), "admin.workstationHeartbeat", {
      shopId: "D1",
      autopilotEnabled: true,
      running: true,
    });
    await dispatchCloudAction(makeCloudCtx(db, Date.parse("2026-12-15T12:30:00+08:00")), "cron.fiveMinuteWatchdog", {});
    assert.equal(sentPayloads.length, 6, "Cleared incidents must not re-alert");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("L3-04: failing cloud webhook records DLQ and surfaces out.errors, and WXTZ_ALERT_WEBHOOK_URL_BACKUP takes over on primary failure", async () => {
  const db = new InMemoryDb();
  const t0 = Date.parse("2026-12-14T08:00:00+08:00");
  const primaryUrl = "https://open.feishu.cn/open-apis/bot/v2/hook/expired-primary";
  const backupUrl = "https://open.feishu.cn/open-apis/bot/v2/hook/healthy-backup";
  await saveCloudAlertWebhookConfig(db, { url: primaryUrl, enabled: true }, t0);
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "workstationHeartbeat",
    value: { shopId: "D1", autopilotEnabled: true, running: false, riskPaused: false, lastHeartbeatAt: t0 },
    updatedAt: t0,
  });
  await db.insert<TicketDoc & { alertSeverity?: string }>(COLLECTIONS.TICKETS, {
    _id: asTicketId("tkt_a3_l3_04"),
    userId: "usr_admin",
    role: "weaver",
    type: "order_issue",
    relatedId: "pkg_l3_04",
    content: "高危工单 webhook 失败取证",
    photoFileIds: [],
    status: "open",
    alertSeverity: "critical",
    version: 1,
    createdAt: t0,
    updatedAt: t0,
  });

  const prevBackup = process.env.WXTZ_ALERT_WEBHOOK_URL_BACKUP;
  delete process.env.WXTZ_ALERT_WEBHOOK_URL_BACKUP;
  const calledUrls: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: RequestInfo | URL) => {
    const u = String(url);
    calledUrls.push(u);
    if (u === backupUrl) {
      return new Response(JSON.stringify({ code: 0, msg: "ok" }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 19001, msg: "token expired" }), { status: 200 });
  }) as typeof fetch;

  try {
    // Part A: Primary fails with no backup -> must record DLQ, surface out.errors, and degrade deadLetters health
    const res1 = await dispatchCloudAction(makeCloudCtx(db, t0 + 35 * MINUTE_MS), "cron.fiveMinuteWatchdog", {});
    assert.equal(res1.ok, true);
    const data1 = (res1 as { ok: true; data: Record<string, any> }).data;
    assert.ok(data1.errors && Object.keys(data1.errors).length > 0, "Webhook failure must surface in out.errors");
    assert.equal(data1.workstationHeartbeat.webhookSent, false);
    assert.equal(data1.criticalTicketAlerts.failed, 1);
    const dlq = await listOpenDeadLetters(db, 50);
    assert.ok(dlq.some((d) => d.service === "alert_webhook"), "Webhook failure must record alert_webhook DLQ");
    const health = await runSystemHealthCheck(db, { nowUtcMs: t0 + 35 * MINUTE_MS, currentMonthSalesFen: 0, envStage: "prod" });
    assert.notEqual(health.checks.deadLetters.status, "green", "deadLetters health must turn non-green on webhook DLQ");

    // Part B: Configure WXTZ_ALERT_WEBHOOK_URL_BACKUP -> next tick delivers via backup channel cleanly
    process.env.WXTZ_ALERT_WEBHOOK_URL_BACKUP = backupUrl;
    const res2 = await dispatchCloudAction(makeCloudCtx(db, t0 + 40 * MINUTE_MS), "cron.fiveMinuteWatchdog", {});
    assert.equal(res2.ok, true);
    const data2 = (res2 as { ok: true; data: Record<string, any> }).data;
    assert.equal(data2.workstationHeartbeat.webhookSent, true, "Backup webhook must deliver heartbeat alert");
    assert.equal(data2.criticalTicketAlerts.pushed, 1, "Backup webhook must deliver critical ticket alert");
    assert.ok(calledUrls.includes(backupUrl), "Backup URL must have been invoked");
  } finally {
    globalThis.fetch = origFetch;
    if (prevBackup === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL_BACKUP;
    else process.env.WXTZ_ALERT_WEBHOOK_URL_BACKUP = prevBackup;
  }
});

test("L3-06: dailySettleAndReconcile alerts and turns ledgerReconcile red on settle.failedCount > 0, and watchdog dlqWatch alerts new DLQs", async () => {
  const db = new InMemoryDb();
  const now = Date.parse("2026-12-14T10:00:00+08:00");
  await saveCloudAlertWebhookConfig(db, { url: "https://open.feishu.cn/open-apis/bot/v2/hook/a3-l3-06", enabled: true }, now);

  const pkg: OrderPackageDoc = {
    _id: asPackageId("pkg_settle_fail_a3"),
    channel: "douyin_online",
    doudianShopId: "D1",
    poolTarget: "live",
    orderIds: [asOrderId("ord_s1")],
    externalOrderIds: ["ext_s1"],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [{ skuCode: asSkuCode("S1"), skuName: "Test", qty: 1, standardMin: 60, yarnBomSnapshot: [], saleType: "made_to_order", craftFeeFen: asNonNegativeFen(1000), yarnPoolAccrualFen: asNonNegativeFen(200), materialCostFen: asNonNegativeFen(200), weaverShipShareFen: asNonNegativeFen(0) }],
    totalMin: 60,
    status: "signed",
    assignedWeaverId: asUserId("usr_w1"),
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "required",
    dispatchableAt: now - 10 * DAY_MS,
    signedAt: now - 8 * DAY_MS,
    settleEligibleAt: now - 1000,
    dueAt: now + DAY_MS,
    version: 1,
    updatedAt: now - 8 * DAY_MS,
  };
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, pkg],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkg._id, { fulfillMode: "douyin_online", status: "signed", trackingNo: "ZT_SETTLE_FAIL_A3", pickedUpAt: now - 9 * DAY_MS, updatedAt: now - 8 * DAY_MS })],
  ]);

  const failingTxDb = Object.create(db) as InMemoryDb;
  failingTxDb.transaction = async () => {
    throw new Error("Simulated ledger settlement failure");
  };

  const webhookBodies: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    webhookBodies.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;

  try {
    // 1. settle.failedCount > 0 must alert + create critical ticket + turn ledgerReconcile red
    const res = await dispatchCloudAction(makeCloudCtx(failingTxDb, now), "cron.dailySettleAndReconcile", {});
    assert.equal(res.ok, true);
    const data = (res as { ok: true; data: Record<string, any> }).data;
    assert.equal(data.failedCount, 1);
    assert.ok(webhookBodies.length >= 1, "settle.failedCount > 0 must send webhook alert");
    const ymd = formatCstCompactYmd(now);
    const tkt = await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_daily_settle_fail_${ymd}`));
    assert.ok(tkt, "settle.failedCount > 0 must create critical alert ticket");
    const health = await runSystemHealthCheck(db, { nowUtcMs: now, currentMonthSalesFen: 0, envStage: "prod" });
    assert.equal(health.checks.ledgerReconcile.status, "red", "ledgerReconcile must be red when settle.failedCount > 0");

    // 2. Newly created dlq_external_call (e.g. kuaidi100) must be alerted by watchdog dlqWatch once (deduped)
    await recordDeadLetter(db, {
      service: "kuaidi100",
      operation: "cancel_orphan_pickup",
      targetId: "pkg_orphan_1",
      errorMessage: "Kuaidi100 503",
      nowUtcMs: now + MINUTE_MS,
    });
    const beforeDlqWatch = webhookBodies.length;
    const wd1 = await dispatchCloudAction(makeCloudCtx(db, now + 5 * MINUTE_MS), "cron.fiveMinuteWatchdog", {});
    assert.equal(wd1.ok, true);
    const dlqBodies = webhookBodies.slice(beforeDlqWatch);
    assert.ok(dlqBodies.some((b) => b.includes("kuaidi100") && b.includes("cancel_orphan_pickup")), "Watchdog must alert newly created dlq_external_call");
    const afterFirstWatch = webhookBodies.length;
    await dispatchCloudAction(makeCloudCtx(db, now + 10 * MINUTE_MS), "cron.fiveMinuteWatchdog", {});
    assert.equal(webhookBodies.length, afterFirstWatch, "Already-alerted DLQ must not spam on next watchdog tick");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("L3-11: health evaluates dailyDue/weeklyGovernance failures, alerts restock/analytics failures, and checks criticalHaltReason before autopilotEnabled=false", async () => {
  const db = new InMemoryDb();
  const now = Date.parse("2026-12-14T09:30:00+08:00");
  await saveCloudAlertWebhookConfig(db, { url: "https://open.feishu.cn/open-apis/bot/v2/hook/a3-l3-11", enabled: true }, now);

  const seedCronLeaseState = async (
    targetDb: InMemoryDb,
    key: ManagedConfigLeaseKey,
    value: Record<string, unknown>,
    at: number,
  ) => {
    const hId = `seed_${key}_${at}`;
    await acquireConfigLease(targetDb, {
      key,
      holderId: hId,
      ttlMs: 3 * MINUTE_MS,
      nowUtcMs: at,
      buildDoc: (_prev, { holderId, expiresAt }) => ({
        _id: key,
        status: "running",
        holderId,
        leaseExpiresAt: expiresAt,
        value: { ...value, status: "running", holderId, leaseExpiresAt: expiresAt },
        updatedBy: "system_cron",
        updatedAt: at,
      }),
    });
    await releaseConfigLease(targetDb, {
      key,
      holderId: hId,
      nowUtcMs: at,
      buildDoc: () => ({
        ...value,
        _id: key,
        holderId: null,
        leaseExpiresAt: 0,
        value: { ...value, holderId: null, leaseExpiresAt: 0 },
        updatedBy: "system_cron",
        updatedAt: at,
      }),
    });
  };

  // 1. dailyDueAndStockAlert & weeklyGovernance exhausted failures must turn runSystemHealthCheck red
  await seedCronLeaseState(db, "cronJob_dailyDueAndStockAlert", { jobKey: "dailyDueAndStockAlert", periodKey: "20261214", status: "failed", attempts: 3, lastError: "DUE_FAIL" }, now);
  const hDue = await runSystemHealthCheck(db, { nowUtcMs: now, currentMonthSalesFen: 0, envStage: "local" });
  assert.equal(hDue.checks.ledgerReconcile.status, "red", "dailyDueAndStockAlert 3x failure must escalate health to red");
  assert.equal(hDue.healthy, false);

  await seedCronLeaseState(db, "cronJob_dailyDueAndStockAlert", { jobKey: "dailyDueAndStockAlert", periodKey: "20261214", status: "succeeded", lastSucceededPeriodKey: "20261214", lastSucceededAt: now, attempts: 1, lastError: null }, now);
  await seedCronLeaseState(db, "cronJob_weeklyGovernance", { jobKey: "weeklyGovernance", periodKey: "20261214", status: "failed", attempts: 3, lastError: "WEEKLY_FAIL" }, now);
  const hWeekly = await runSystemHealthCheck(db, { nowUtcMs: now, currentMonthSalesFen: 0, envStage: "local" });
  assert.equal(hWeekly.checks.ledgerReconcile.status, "red", "weeklyGovernance 3x failure must escalate health to red");
  await seedCronLeaseState(db, "cronJob_weeklyGovernance", { jobKey: "weeklyGovernance", periodKey: "20261214", status: "succeeded", lastSucceededPeriodKey: "20261214", lastSucceededAt: now, attempts: 1, lastError: null }, now);

  const webhookBodies: string[] = [];
  const loggedErrors: string[] = [];
  const origFetch = globalThis.fetch;
  const origErr = console.error;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    webhookBodies.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args.map(String).join(" "));
  };

  try {
    // 2. criticalHaltReason with autopilotEnabled === false must STILL alert critical_halt
    await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
      _id: "workstationHeartbeat",
      value: {
        shopId: "D1",
        autopilotEnabled: false,
        running: false,
        riskPaused: false,
        criticalHaltReason: "DISPATCH_WAL_STUCK",
        criticalHaltAt: now - 5 * MINUTE_MS,
        lastHeartbeatAt: now - MINUTE_MS,
      },
      updatedAt: now - MINUTE_MS,
    });
    const wdHalt = await dispatchCloudAction(makeCloudCtx(db, now, { envStage: "local" }), "cron.fiveMinuteWatchdog", {});
    assert.equal(wdHalt.ok, true);
    const hbRes = (wdHalt as { ok: true; data: Record<string, any> }).data.workstationHeartbeat;
    assert.equal(hbRes.criticalHalt, true);
    assert.equal(hbRes.alerted, true);
    assert.ok(webhookBodies.some((b) => b.includes("DISPATCH_WAL_STUCK")), "criticalHaltReason must alert even when autopilotEnabled=false");

    // 3. sweepRestockWatchNotifications error must be logged and alerted
    const restockFailDb = withThrowingFindWhere(db, (col) => (col === COLLECTIONS.STYLES ? "SIMULATED_RESTOCK_DB_ERR" : null));
    const dueRes = await dispatchCloudAction(makeCloudCtx(restockFailDb, now), "cron.dailyDueAndStockAlert", {});
    assert.equal(dueRes.ok, true);
    assert.ok(loggedErrors.some((l) => l.includes("SIMULATED_RESTOCK_DB_ERR")), "Restock watch error must be logged");
    assert.ok(webhookBodies.some((b) => b.includes("SIMULATED_RESTOCK_DB_ERR")), "Restock watch error must raise webhook alert");

    // 4. computeAndPersistAnalyticsSnapshot error must be logged and alerted
    const analyticsFailDb = withThrowingFindWhere(db, (col) => (col === COLLECTIONS.STYLES ? "SIMULATED_ANALYTICS_ERR" : null));
    const settleRes = await dispatchCloudAction(makeCloudCtx(analyticsFailDb, now), "cron.dailySettleAndReconcile", {});
    assert.equal(settleRes.ok, true);
    assert.ok(loggedErrors.some((l) => l.includes("SIMULATED_ANALYTICS_ERR")), "Analytics snapshot error must be logged");
    assert.ok(webhookBodies.some((b) => b.includes("SIMULATED_ANALYTICS_ERR")), "Analytics snapshot error must raise webhook alert");
  } finally {
    globalThis.fetch = origFetch;
    console.error = origErr;
  }
});

test("L3-12: cronFailWebhook_* and cronExhaustedWebhook_* persist to outbox on failure and deliver via pendingAlertWebhooks on recovery", async () => {
  const db = new InMemoryDb();
  const now = Date.parse("2026-12-14T10:00:00+08:00");
  await saveCloudAlertWebhookConfig(db, { url: "https://open.feishu.cn/open-apis/bot/v2/hook/a3-l3-12", enabled: true }, now);

  let webhookOk = false;
  const deliveredBodies: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (!webhookOk) return new Response(JSON.stringify({ error: "502" }), { status: 502 });
    deliveredBodies.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;

  try {
    // 1. Trigger cron.dispatchTick failure while webhook is down -> cronFailWebhook_dispatchTick_* must be pending in outbox
    const brokenDb = withThrowingFindWhere(db, (col) => (col === COLLECTIONS.ORDER_PACKAGES ? "DISPATCH_BOOM_L3_12" : null));
    const failRes = await dispatchCloudAction(makeCloudCtx(brokenDb, now), "cron.dispatchTick", {});
    assert.equal(failRes.ok, false);

    const failKey = "cronFailWebhook_dispatchTick_20261214H10";
    assert.equal(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, failKey), null);
    const failDoc = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(failKey));
    assert.equal(failDoc?.status, "queued", "cronFailWebhook_* must be persisted as queued in NOTIFICATIONS outbox");
    assert.equal(failDoc?.payload?.pending, true, "cronFailWebhook_* must be persisted as pending in outbox");

    // 2. Seed exhausted dailyDueAndStockAlert -> watchdog triggers cronExhaustedWebhook_* while webhook is down
    const exSeedHolder = `seed_ex_${now}`;
    await acquireConfigLease(db, {
      key: "cronJob_dailyDueAndStockAlert",
      holderId: exSeedHolder,
      ttlMs: 3 * MINUTE_MS,
      nowUtcMs: now,
      buildDoc: (_prev, { holderId, expiresAt }) => ({
        _id: "cronJob_dailyDueAndStockAlert",
        status: "running",
        holderId,
        leaseExpiresAt: expiresAt,
        value: { jobKey: "dailyDueAndStockAlert", periodKey: "20261214", status: "running", holderId, leaseExpiresAt: expiresAt },
        updatedBy: "system_cron",
        updatedAt: now,
      }),
    });
    await releaseConfigLease(db, {
      key: "cronJob_dailyDueAndStockAlert",
      holderId: exSeedHolder,
      nowUtcMs: now,
      buildDoc: () => ({
        _id: "cronJob_dailyDueAndStockAlert",
        jobKey: "dailyDueAndStockAlert",
        periodKey: "20261214",
        status: "failed",
        attempts: 3,
        lastError: "EXHAUSTED_L3_12",
        holderId: null,
        leaseExpiresAt: 0,
        value: { jobKey: "dailyDueAndStockAlert", periodKey: "20261214", status: "failed", attempts: 3, lastError: "EXHAUSTED_L3_12", holderId: null, leaseExpiresAt: 0 },
        updatedBy: "system_cron",
        updatedAt: now,
      }),
    });
    await dispatchCloudAction(makeCloudCtx(db, now + MINUTE_MS, { envStage: "local" }), "cron.fiveMinuteWatchdog", {});
    const exKey = "cronExhaustedWebhook_dailyDueAndStockAlert_20261214";
    assert.equal(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, exKey), null);
    const exDoc = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(exKey));
    assert.equal(exDoc?.status, "queued", "cronExhaustedWebhook_* must be persisted as queued in NOTIFICATIONS outbox");
    assert.equal(exDoc?.payload?.pending, true, "cronExhaustedWebhook_* must be persisted as pending in outbox");

    // 3. Webhook recovers -> next watchdog drains both outbox entries cleanly
    webhookOk = true;
    const wdRecover = await dispatchCloudAction(makeCloudCtx(db, now + 10 * MINUTE_MS, { envStage: "local" }), "cron.fiveMinuteWatchdog", {});
    assert.equal(wdRecover.ok, true);
    const pOut = (wdRecover as { ok: true; data: Record<string, any> }).data.pendingAlertWebhooks;
    assert.ok(pOut.deliveredCount >= 2, `Expected >=2 delivered outbox alerts, got ${JSON.stringify(pOut)}`);
    assert.ok(deliveredBodies.some((b) => b.includes("DISPATCH_BOOM_L3_12")));
    assert.ok(deliveredBodies.some((b) => b.includes("EXHAUSTED_L3_12")));
    assert.equal((await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(failKey)))?.payload?.sent, true);
    assert.equal((await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(exKey)))?.payload?.sent, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("L5-10: persistent alert outbox uses exponential backoff over 24h and survives >90m outage (replaces 1h/12-attempt cap)", async () => {
  const db = new InMemoryDb();
  const t0 = Date.parse("2026-12-14T02:00:00+08:00");
  const ymd = formatCstCompactYmd(t0);
  await saveCloudAlertWebhookConfig(db, { url: "https://open.feishu.cn/open-apis/bot/v2/hook/a3-l5-10", enabled: true }, t0);

  // Seed pending dailyReconcileWebhook_<ymd> in NOTIFICATIONS outbox (with matching CONFIG doc for settle sync) that initially failed at t0
  const outboxKey = `dailyReconcileWebhook_${ymd}`;
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: outboxKey,
    value: {
      alertOutbox: true,
      sent: false,
      pending: true,
      ymd,
      kind: "daily_reconcile_mismatch",
      payload: { kind: "daily_reconcile_mismatch", severity: "critical", title: "对账差异", message: "1 位织女差异", ts: t0 },
      attempts: 1,
      firstFailedAt: t0,
      lastAttemptAt: t0,
      nextRetryAt: t0 + 5 * MINUTE_MS,
      lastError: "HTTP 502",
    },
    updatedBy: "system_cron",
    updatedAt: t0,
  });
  await db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
    _id: alertOutboxDocId(outboxKey),
    userId: "usr_admin",
    channel: "system_alert",
    scene: ALERT_OUTBOX_SCENE,
    status: "queued",
    payload: {
      eventKey: outboxKey,
      dedupKey: outboxKey,
      legacyConfigKey: outboxKey,
      sent: false,
      pending: true,
      kind: "daily_reconcile_mismatch",
      payload: { kind: "daily_reconcile_mismatch", severity: "critical", title: "对账差异", message: "1 位织女差异", ts: t0 },
      attempts: 1,
      firstFailedAt: t0,
      lastAttemptAt: t0,
      nextRetryAt: t0 + 5 * MINUTE_MS,
      retryClaimedAt: 0,
      lastError: "HTTP 502",
    },
    createdAt: t0,
    updatedAt: t0,
  });

  let webhookOk = false;
  let attemptsMade = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    attemptsMade++;
    if (!webhookOk) return new Response(JSON.stringify({ error: "502" }), { status: 502 });
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;

  try {
    // Run fiveMinuteWatchdog every 5 minutes for 2 full hours (24 ticks) while webhook is down
    for (let m = 5; m <= 120; m += 5) {
      await dispatchCloudAction(makeCloudCtx(db, t0 + m * MINUTE_MS, { envStage: "local" }), "cron.fiveMinuteWatchdog", {});
    }
    const midNotifDoc = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(outboxKey));
    assert.equal(midNotifDoc?.status, "queued", "NOTIFICATIONS outbox must still be queued after 2h outage");
    assert.equal(midNotifDoc?.payload?.pending, true, "Outbox must still be pending after 2h outage");
    assert.ok(attemptsMade < 12, `Exponential backoff must throttle attempts across 2h (made ${attemptsMade} attempts, not 24)`);

    // Recover after 6 hours (well beyond old 1h cap) -> must deliver!
    webhookOk = true;
    const wdRecover = await dispatchCloudAction(makeCloudCtx(db, t0 + 6 * HOUR_MS, { envStage: "local" }), "cron.fiveMinuteWatchdog", {});
    assert.equal(wdRecover.ok, true);
    const finalNotifDoc = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(outboxKey));
    assert.equal(finalNotifDoc?.status, "sent");
    assert.equal(finalNotifDoc?.payload?.sent, true, "Outbox alert must deliver after 6h outage");
    assert.equal(finalNotifDoc?.payload?.pending, false);
    const finalDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, outboxKey);
    assert.equal(finalDoc?.value?.sent, true, "Legacy CONFIG record must also sync to sent=true after 6h recovery");
    assert.equal(finalDoc?.value?.pending, false);
    assert.equal(finalDoc?.value?.migratedToNotificationId, alertOutboxDocId(outboxKey));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("L4-11: concurrent cron.fiveMinuteWatchdog atomically claims dedup doc before send so only 1 webhook fires", async () => {
  const db = new InMemoryDb();
  const t0 = Date.parse("2026-12-14T10:00:00+08:00");
  await saveCloudAlertWebhookConfig(db, { url: "https://open.feishu.cn/open-apis/bot/v2/hook/a3-l4-11", enabled: true }, t0);
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "workstationHeartbeat",
    value: {
      shopId: "D1",
      autopilotEnabled: true,
      running: false,
      riskPaused: false,
      lastHeartbeatAt: t0 - 40 * MINUTE_MS,
    },
    updatedAt: t0 - 40 * MINUTE_MS,
  });

  let webhookCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    webhookCalls++;
    await new Promise((r) => setTimeout(r, 25));
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;

  try {
    await Promise.all([
      dispatchCloudAction(makeCloudCtx(db, t0, { envStage: "local" }), "cron.fiveMinuteWatchdog", {}),
      dispatchCloudAction(makeCloudCtx(db, t0, { envStage: "local" }), "cron.fiveMinuteWatchdog", {}),
    ]);
    assert.equal(webhookCalls, 1, "Atomic dedup claim before send must guarantee strictly 1 webhook push across concurrent watchdogs");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("L5-03: admin.workstationHeartbeat anchors criticalHaltAt and riskPausedSinceAt to cloud now (ignores +40m/-40m client clock skew)", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const sentSms: Array<{ templateCode: string; params: Record<string, string> }> = [];
  const origSendSms = ports.notify.sendUrgentSms.bind(ports.notify);
  ports.notify.sendUrgentSms = async (req) => {
    sentSms.push({ templateCode: req.templateCode, params: req.params });
    return origSendSms(req);
  };
  const T0 = Date.parse("2026-12-14T10:00:00+08:00");
  const SKEW_MS = 40 * MINUTE_MS;
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: "finance", value: { reconcileAlertPhone: "13800001111" }, updatedAt: T0 });

  // Part A: +40m fast host clock during criticalHalt -> must fire ONLY 1 SMS across 35 minutes (not 8)
  const hostHaltAt = T0 + SKEW_MS;
  for (let step = 0; step <= 7; step++) {
    const t = T0 + step * 5 * MINUTE_MS;
    const hbRes = await dispatchCloudAction(makeAdminCtx(db, t, { ports }), "admin.workstationHeartbeat", {
      shopId: "D1",
      autopilotEnabled: true,
      running: false,
      phase: "idle",
      riskPaused: false,
      criticalHaltReason: "DISPATCH_WAL_STUCK",
      criticalHaltSinceAt: hostHaltAt,
    });
    assert.equal(hbRes.ok, true);
    const wdRes = await dispatchCloudAction(makeCloudCtx(db, t + 30_000, { ports }), "cron.fiveMinuteWatchdog", {});
    assert.equal(wdRes.ok, true);
  }
  const criticalSms = sentSms.filter((s) => s.templateCode === "SMS_WORKSTATION_CRITICAL_HALT");
  assert.equal(criticalSms.length, 1, `Expected 1 deduplicated critical-halt SMS, got ${criticalSms.length}`);

  // Part B: +40m fast host clock during riskPaused -> must fire 1 SMS at T+30m (not silenced for 70m)
  const T1 = T0 + 4 * HOUR_MS;
  const hostPausedAt = T1 + SKEW_MS;
  for (let step = 0; step <= 12; step++) {
    const t = T1 + step * 5 * MINUTE_MS;
    await dispatchCloudAction(makeAdminCtx(db, t, { ports }), "admin.workstationHeartbeat", {
      shopId: "D1",
      autopilotEnabled: true,
      running: false,
      phase: "idle",
      riskPaused: true,
      riskPausedAt: hostPausedAt,
      riskReason: "滑块验证",
      criticalHaltReason: "",
    });
    await dispatchCloudAction(makeCloudCtx(db, t + 30_000, { ports }), "cron.fiveMinuteWatchdog", {});
  }
  const riskSms = sentSms.filter((s) => s.templateCode === "SMS_WORKSTATION_RISK_PAUSED");
  assert.equal(riskSms.length, 1, `Expected 1 prolonged risk-pause SMS once 30m cloud time elapsed, got ${riskSms.length}`);

  // Part C: -40m slow host clock during riskPaused -> must NOT falsely fire at T+1s
  const T2 = T1 + 4 * HOUR_MS;
  await dispatchCloudAction(makeAdminCtx(db, T2, { ports }), "admin.workstationHeartbeat", {
    shopId: "D1",
    autopilotEnabled: true,
    riskPaused: false,
  });
  await dispatchCloudAction(makeAdminCtx(db, T2 + 1000, { ports }), "admin.workstationHeartbeat", {
    shopId: "D1",
    autopilotEnabled: true,
    riskPaused: true,
    riskPausedAt: T2 - SKEW_MS,
    riskReason: "短暂滑块",
  });
  await dispatchCloudAction(makeCloudCtx(db, T2 + 2000, { ports }), "cron.fiveMinuteWatchdog", {});
  assert.equal(
    sentSms.filter((s) => s.templateCode === "SMS_WORKSTATION_RISK_PAUSED").length,
    1,
    "Slow host clock must not prematurely trigger 30m risk-pause alert after 1 second",
  );
});

test("L8-05: in prod, autopilotEnabled=false stale >2h alerts in watchdog and stays non-green in runSystemHealthCheck", async () => {
  const db = new InMemoryDb();
  const now = Date.parse("2026-12-14T12:00:00+08:00");
  await saveCloudAlertWebhookConfig(db, { url: "https://open.feishu.cn/open-apis/bot/v2/hook/a3-l8-05", enabled: true }, now);

  // Case 1: autopilotEnabled=false and heartbeat stale 7 days (>2h) in prod
  const sevenDaysAgo = now - 7 * DAY_MS;
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "workstationHeartbeat",
    value: { shopId: "D1", autopilotEnabled: false, running: false, phase: "idle", riskPaused: false, lastHeartbeatAt: sevenDaysAgo },
    updatedAt: sevenDaysAgo,
  });

  let webhookCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    webhookCalls++;
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;

  try {
    const wd = await dispatchCloudAction(makeCloudCtx(db, now, { envStage: "prod" }), "cron.fiveMinuteWatchdog", {});
    assert.equal(wd.ok, true);
    const wdHb = (wd as { ok: true; data: Record<string, any> }).data.workstationHeartbeat;
    assert.equal(wdHb.stale, true, "Prod standby stale >2h must report stale=true");
    assert.equal(wdHb.alerted, true, "Prod standby stale >2h must alert");
    assert.equal(webhookCalls, 1);

    const healthStale = await runSystemHealthCheck(db, { nowUtcMs: now, currentMonthSalesFen: 0, envStage: "prod" });
    assert.equal(healthStale.checks.workstationHeartbeat.status, "red", "Prod standby stale >2h must be red");

    // Case 2: Fresh heartbeats arriving, but autopilotEnabled has been false for >2h in prod -> still non-green
    const disabledStart = now + HOUR_MS;
    await dispatchCloudAction(makeAdminCtx(db, disabledStart), "admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: false });
    await dispatchCloudAction(makeAdminCtx(db, disabledStart + 2 * HOUR_MS + 10 * MINUTE_MS), "admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: false });
    const healthDisabled = await runSystemHealthCheck(db, {
      nowUtcMs: disabledStart + 2 * HOUR_MS + 11 * MINUTE_MS,
      currentMonthSalesFen: 0,
      envStage: "prod",
    });
    assert.notEqual(healthDisabled.checks.workstationHeartbeat.status, "green", "Prod autopilotEnabled=false >2h must stay non-green");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("L8-11: dispatchTick and fiveMinuteWatchdog persist timestamps, surface in workstationHeartbeat.cloudCron (B2 contract), and fail red when missing/stale in prod", async () => {
  const db = new InMemoryDb();
  const t0 = Date.parse("2026-12-14T10:00:00+08:00");
  await saveCloudAlertWebhookConfig(db, { url: "https://open.feishu.cn/open-apis/bot/v2/hook/a3-l8-11", enabled: true }, t0);

  // 1. Missing cloudCron signals in prod -> runSystemHealthCheck must be red
  const healthMissing = await runSystemHealthCheck(db, { nowUtcMs: t0, currentMonthSalesFen: 0, envStage: "prod" });
  assert.equal(healthMissing.checks.cloudCrons.status, "red", "Missing watchdog/dispatchTick signals in prod must be red");
  assert.equal(healthMissing.healthy, false);

  // 2. Run dispatchTick + fiveMinuteWatchdog -> both timestamps persisted and returned in admin.workstationHeartbeat.cloudCron
  const dtRes = await dispatchCloudAction(makeCloudCtx(db, t0), "cron.dispatchTick", {});
  assert.equal(dtRes.ok, true);
  const wdRes = await dispatchCloudAction(makeCloudCtx(db, t0 + MINUTE_MS), "cron.fiveMinuteWatchdog", {});
  assert.equal(wdRes.ok, true);

  const hbRes = await dispatchCloudAction(makeAdminCtx(db, t0 + 2 * MINUTE_MS), "admin.workstationHeartbeat", {
    shopId: "D1",
    autopilotEnabled: true,
    running: true,
  });
  assert.equal(hbRes.ok, true);
  const hbData = (hbRes as { ok: true; data: Record<string, any> }).data;
  assert.deepEqual(hbData.cloudCron, {
    fiveMinuteWatchdogLastOkAt: t0 + MINUTE_MS,
    dispatchTickLastOkAt: t0,
  });

  // 3. Fresh signals -> cloudCrons is green
  const healthFresh = await runSystemHealthCheck(db, { nowUtcMs: t0 + 5 * MINUTE_MS, currentMonthSalesFen: 0, envStage: "prod" });
  assert.equal(healthFresh.checks.cloudCrons.status, "green");

  // 4. Stale dispatchTick (>90m during dispatch window) -> cloudCrons is red AND watchdog alerts dispatch_tick_stale
  const webhookBodies: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    webhookBodies.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;

  try {
    const staleDispatchAt = t0 + 100 * MINUTE_MS; // 11:40 CST (inside 08:00-21:00 dispatch window)
    const healthStaleDt = await runSystemHealthCheck(db, { nowUtcMs: staleDispatchAt, currentMonthSalesFen: 0, envStage: "prod" });
    assert.equal(healthStaleDt.checks.cloudCrons.status, "red", "Stale dispatchTick (>90m in dispatch window) must be red");

    await dispatchCloudAction(makeAdminCtx(db, staleDispatchAt), "admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: true });
    await dispatchCloudAction(makeCloudCtx(db, staleDispatchAt), "cron.fiveMinuteWatchdog", {});
    assert.ok(webhookBodies.some((b) => b.includes("dispatch_tick_stale") || b.includes("cron.dispatchTick")), "Watchdog must alert stale dispatchTick");
  } finally {
    globalThis.fetch = origFetch;
  }
});
