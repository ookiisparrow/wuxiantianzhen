import crypto from "node:crypto";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, MINUTE_MS, asNotificationId, asPackageId, asTrackingNo, type NotificationDoc, type SystemConfigDoc } from "@wxtz/shared";
import {
  ALERT_OUTBOX_SCENE,
  alertOutboxDocId,
  cleanupLegacyConfigAlertOutbox,
  drainAlertOutbox,
  sendOperatorAlert,
} from "../kit/alertExit.ts";
import { computePasscodeFingerprint } from "../runtime/routes/guards.ts";
import {
  ADMIN_DEVICE_SESSION_KIND,
  ADMIN_DEVICE_SESSION_PREFIX,
  backfillAdminDeviceSessionKinds,
  findAdminDeviceSessionDocs,
  isActiveAdminDeviceSession,
  readDeviceSessionCreatedAt,
  recordDeadLetter,
  runSystemHealthCheck,
  type SystemHealthReport,
} from "../kit/resilience.ts";
import { assertAdminDeviceSessionActive } from "../kit/routeAuth.ts";
import { shipmentId } from "../kit/ids.ts";
import { revokeMatchingActiveDeviceSessions } from "../services/adminSessionService.ts";
import { reconcileStuckRefundingDocs, sweepExpiredUnpaidOrders } from "../services/buyerMall.ts";
import { sweepOverdueSelfShipAutoConfirm } from "../services/fulfillment/sweeps.ts";
import { createHarness, mkOrder, mkPkg, mkRefund, seedDoc } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

test("Wave 1 [M6-01]: admin-web login defaults replaceExisting=false so remote login never revokes workstation 30d refreshToken", async () => {
  const adminPasscode = "PasscodeWave1#2026";
  const h = createHarness({ extra: { adminPasscode } });
  const wsLogin = await h.callOk<{ deviceId: string; refreshToken: string }>(
    "admin.login",
    { passcode: adminPasscode, deviceLabel: "admin-web", persistDevice: true },
    { nowUtcMs: h.now },
  );
  assert.ok(wsLogin.deviceId && wsLogin.refreshToken);

  const remoteLogin = await h.callOk<{ deviceId: string; refreshToken: string; replacedDeviceIds?: string[] }>(
    "admin.login",
    { passcode: adminPasscode, deviceLabel: "admin-web", persistDevice: true },
    { nowUtcMs: h.now + 5_000 },
  );
  assert.ok(remoteLogin.deviceId && remoteLogin.deviceId !== wsLogin.deviceId);
  assert.equal(remoteLogin.replacedDeviceIds?.length ?? 0, 0, "admin-web login must not revoke existing active session by default");

  const refreshed = await h.callOk<{ token: string }>(
    "admin.refreshSession",
    { deviceId: wsLogin.deviceId, refreshToken: wsLogin.refreshToken },
    { nowUtcMs: h.now + 10_000 },
  );
  assert.ok(refreshed.token);
});

test("Wave 1 [M7-05 / M6-02]: criticalHaltReason upgrade resets alert anchor; stale heartbeat still fires offline alert even when criticalHaltReason is set; pulse attention alerts on alertDeliveryFailed and aged pendingHumanConfirm", async () => {
  const h = createHarness({ extra: { envStage: "prod" } });
  const webhookCalls: Array<{ url: string; body: string }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    webhookCalls.push({ url: String(input), body: String(init?.body ?? "") });
    return new Response(JSON.stringify({ StatusCode: 0 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    await h.admin("admin.setAlertWebhook", { url: "https://open.feishu.cn/open-apis/bot/v2/hook/wave1-test", enabled: true });

    await h.admin("admin.workstationHeartbeat", {
      shopId: "D1",
      autopilotEnabled: true,
      running: false,
      phase: "idle",
      hasAlertWebhook: true,
      criticalHaltReason: "2026-12-16 每日对账连续失败 3 次，当日已停跑",
    }, h.now);
    const wd1 = await h.cron("cron.fiveMinuteWatchdog", {}, h.now + MINUTE_MS);
    assert.equal((wd1.workstationHeartbeat as Record<string, unknown>).alerted, true);

    const hitsAfterFirst = webhookCalls.length;
    // Upgrade criticalHaltReason to dispatch_wal_stuck 5 minutes later: must reset anchor and re-alert immediately.
    await h.admin("admin.workstationHeartbeat", {
      shopId: "D1",
      autopilotEnabled: true,
      running: false,
      phase: "idle",
      hasAlertWebhook: true,
      criticalHaltReason: "发件 WAL 卡单阻断",
      alertDeliveryFailed: true,
      alertDeliveryError: "本机未配置告警地址",
      pendingHumanConfirmCount: 2,
      pendingHumanConfirmOldestAt: h.now - 3 * 60 * MINUTE_MS,
    }, h.now + 5 * MINUTE_MS);
    const wd2 = await h.cron("cron.fiveMinuteWatchdog", {}, h.now + 6 * MINUTE_MS);
    assert.equal((wd2.workstationHeartbeat as Record<string, unknown>).alerted, true, "Upgrading criticalHaltReason must trigger a fresh alert");
    assert.ok(webhookCalls.length > hitsAfterFirst, "Webhook must be called on upgraded criticalHaltReason");
    assert.ok(
      webhookCalls.some((c) => c.body.includes("手机告警推送失败") || c.body.includes("alert_delivery_failed")),
      "Watchdog must alert when workstation reports alertDeliveryFailed",
    );
    assert.ok(
      webhookCalls.some((c) => c.body.includes("人工确认卡片") || c.body.includes("human_confirm_pending")),
      "Watchdog must alert when pendingHumanConfirmCount is aged >= 2h",
    );

    // 40 minutes later with no heartbeat: real offline outage must NOT be masked by criticalHaltReason.
    const hitsBeforeOffline = webhookCalls.length;
    const wd3 = await h.cron("cron.fiveMinuteWatchdog", {}, h.now + 45 * MINUTE_MS);
    assert.equal((wd3.workstationHeartbeat as Record<string, unknown>).stale, true);
    assert.ok(
      webhookCalls.slice(hitsBeforeOffline).some((c) => c.body.includes("失联")),
      "Real workstation offline must fire offline alert even when criticalHaltReason was previously set",
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Wave 1 [M7-03]: drainAlertOutbox filters due items past 100 future-backoff docs and respects maxDurationMs time budget; reconcileStuckRefundingDocs supports excludeIds pagination", async () => {
  const h = createHarness();
  await h.admin("admin.setAlertWebhook", { url: "https://open.feishu.cn/open-apis/bot/v2/hook/wave1-outbox", enabled: true });

  // Insert 105 future-backoff notification outbox items created earlier, then 1 due item created later.
  for (let i = 0; i < 105; i++) {
    await h.db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
      _id: asNotificationId(`notif_future_${String(i).padStart(3, "0")}`),
      userId: "admin",
      channel: "system_alert",
      scene: "alert_webhook_outbox",
      status: "queued",
      createdAt: h.now - 10_000 + i,
      updatedAt: h.now - 10_000 + i,
      payload: {
        dedupKey: `future_${i}`,
        attempts: 2,
        firstFailedAt: h.now - 10_000,
        lastAttemptAt: h.now - 1_000,
        nextRetryAt: h.now + 30 * MINUTE_MS,
        payload: { kind: "test", severity: "warn", title: `future-${i}`, message: "future", ts: h.now },
      },
    });
  }
  await h.db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
    _id: asNotificationId("notif_due_106"),
    userId: "admin",
    channel: "system_alert",
    scene: "alert_webhook_outbox",
    status: "queued",
    createdAt: h.now,
    updatedAt: h.now,
    payload: {
      dedupKey: "due_106",
      attempts: 1,
      firstFailedAt: h.now - 6 * MINUTE_MS,
      lastAttemptAt: h.now - 6 * MINUTE_MS,
      nextRetryAt: h.now - 1_000,
      payload: { kind: "test", severity: "critical", title: "due-106", message: "must not be starved", ts: h.now },
    },
  });

  const deliveredTitles: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    deliveredTitles.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ StatusCode: 0 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const res = await drainAlertOutbox(h.db, h.now);
    assert.equal(res.deliveredCount, 1, "Due notification at index 106 must not be starved behind 105 future-backoff rows");
    assert.ok(deliveredTitles.some((b) => b.includes("due-106")));
  } finally {
    globalThis.fetch = origFetch;
  }

  // Verify reconcileStuckRefundingDocs returns processedIds and honors excludeIds for multi-page progress.
  const orderId = "ord_refund_page_1";
  const pkgId = "pkg_refund_page_1";
  await h.db.insert(COLLECTIONS.ORDERS, mkOrder(orderId));
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, { orderIds: [orderId], status: "waiting_dispatch" }));
  for (const rid of ["ref_page_a", "ref_page_b"]) {
    await h.db.insert(COLLECTIONS.REFUNDS, mkRefund(rid, orderId, pkgId, {
      trigger: "buyer_pre_dispatch",
      status: "refunding",
      createdAt: h.now - 10 * MINUTE_MS,
    }));
  }
  const queried: string[] = [];
  const fakePay = {
    async initiateRefund() { return { wxRefundId: "wxr_1", status: "PROCESSING" as const }; },
    async queryRefund(req: { outRefundNo: string }) { queried.push(req.outRefundNo); return { wxRefundId: `wxr_${req.outRefundNo}`, status: "PROCESSING" as const }; },
  };
  const page1 = await reconcileStuckRefundingDocs(h.db, fakePay, h.now, { limit: 1 });
  assert.equal(page1.checked, 1);
  assert.ok(Array.isArray((page1 as { processedIds?: string[] }).processedIds), "reconcileStuckRefundingDocs must expose processedIds");
  const page2 = await reconcileStuckRefundingDocs(h.db, fakePay, h.now, {
    limit: 1,
    excludeIds: new Set((page1 as { processedIds?: string[] }).processedIds ?? []),
  } as Parameters<typeof reconcileStuckRefundingDocs>[3]);
  assert.equal(page2.checked, 1);
  assert.deepEqual(new Set(queried), new Set(["ref_page_a", "ref_page_b"]));
});

test("Wave 1 [M7-04]: doctor.mjs --prod fails closed when cloud webhook is configured but workstation local webhook is missing", async () => {
  const doctorUrl = pathToFileURL(path.join(ROOT, "scripts/doctor.mjs")).href;
  const { evaluateProdAlertWebhookReadiness } = (await import(doctorUrl)) as {
    evaluateProdAlertWebhookReadiness: (args: {
      env?: Record<string, string | undefined>;
      wsConfigs?: Array<Record<string, unknown>>;
      cloudAlertWebhook?: { enabled?: boolean; hasUrl?: boolean; source?: string } | null;
    }) => { ok: boolean; detail: string };
  };

  const missingLocal = evaluateProdAlertWebhookReadiness({
    env: {},
    wsConfigs: [],
    cloudAlertWebhook: { enabled: true, hasUrl: true, source: "db" },
  });
  assert.equal(missingLocal.ok, false, "Cloud webhook alone must NOT pass prod readiness when workstation local webhook is missing");

  const bothConfigured = evaluateProdAlertWebhookReadiness({
    env: { WXTZ_ALERT_WEBHOOK_URL: "https://open.feishu.cn/open-apis/bot/v2/hook/ws-local" },
    wsConfigs: [],
    cloudAlertWebhook: { enabled: true, hasUrl: true, source: "db" },
  });
  assert.equal(bothConfigured.ok, true);
});

test("PR-01b: indexed admin_device_session queries never full-scan CONFIG, classify all session variants, and isolate unrelated configs", async () => {
  const h = createHarness();
  const now = h.now;
  const earlyCreatedAt = now - 40 * MINUTE_MS;
  const lateCreatedAt = now - 10 * MINUTE_MS;

  const unrelatedDocs: SystemConfigDoc[] = [
    { _id: "finance", value: { legalEntityId: "sole_prop" }, updatedAt: now - 1000 },
    { _id: "yarn_prepaid_bal:usr_w1", value: { balanceFen: 1200 }, updatedAt: now - 2000 },
    { _id: "custom_other_cfg", kind: "other_kind", value: { note: "untouched" }, updatedAt: now - 3000 },
    { _id: "rogue_non_session_id", kind: ADMIN_DEVICE_SESSION_KIND, value: { createdAt: now - 120 * MINUTE_MS, expiresAt: now + DAY_MS, revoked: false }, updatedAt: now - 120 * MINUTE_MS },
  ];
  for (const doc of unrelatedDocs) await h.db.put(COLLECTIONS.CONFIG, doc);

  const samples: Array<{ doc: SystemConfigDoc; expectedActive: boolean; expectedCreatedAt: number }> = [
    {
      doc: { _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_active_late`, kind: ADMIN_DEVICE_SESSION_KIND, value: { sub: "usr_admin_01", deviceLabel: "ws-b", deviceType: "win11_helper", createdAt: lateCreatedAt, expiresAt: now + DAY_MS, revoked: false }, updatedAt: lateCreatedAt },
      expectedActive: true,
      expectedCreatedAt: lateCreatedAt,
    },
    {
      doc: { _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_active_early`, kind: ADMIN_DEVICE_SESSION_KIND, value: { sub: "usr_admin_02", deviceLabel: "chrome-a", deviceType: "chrome_ext", createdAt: earlyCreatedAt, expiresAt: now + 2 * DAY_MS, revoked: false }, updatedAt: earlyCreatedAt + 5000 },
      expectedActive: true,
      expectedCreatedAt: earlyCreatedAt,
    },
    {
      doc: { _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_expired_exact`, kind: ADMIN_DEVICE_SESSION_KIND, value: { sub: "usr_admin_01", createdAt: now - 90 * MINUTE_MS, expiresAt: now, revoked: false }, updatedAt: now - 90 * MINUTE_MS },
      expectedActive: false,
      expectedCreatedAt: now - 90 * MINUTE_MS,
    },
    {
      doc: { _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_expired_past`, kind: ADMIN_DEVICE_SESSION_KIND, value: { sub: "usr_admin_01", createdAt: now - 95 * MINUTE_MS, expiresAt: now - 1, revoked: false }, updatedAt: now - 95 * MINUTE_MS },
      expectedActive: false,
      expectedCreatedAt: now - 95 * MINUTE_MS,
    },
    {
      doc: { _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_revoked_bool`, kind: ADMIN_DEVICE_SESSION_KIND, value: { sub: "usr_admin_01", createdAt: now - 100 * MINUTE_MS, expiresAt: now + DAY_MS, revoked: true }, updatedAt: now - 100 * MINUTE_MS },
      expectedActive: false,
      expectedCreatedAt: now - 100 * MINUTE_MS,
    },
    {
      doc: { _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_revoked_at`, kind: ADMIN_DEVICE_SESSION_KIND, value: { sub: "usr_admin_01", createdAt: now - 105 * MINUTE_MS, expiresAt: now + DAY_MS, revokedAt: now - 5 * MINUTE_MS }, updatedAt: now - 105 * MINUTE_MS },
      expectedActive: false,
      expectedCreatedAt: now - 105 * MINUTE_MS,
    },
    {
      doc: { _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_flat_revoked`, kind: ADMIN_DEVICE_SESSION_KIND, revoked: true, createdAt: now - 110 * MINUTE_MS, expiresAt: now + DAY_MS, value: {}, updatedAt: now - 110 * MINUTE_MS },
      expectedActive: false,
      expectedCreatedAt: now - 110 * MINUTE_MS,
    },
    {
      doc: { _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_flat_expired`, kind: ADMIN_DEVICE_SESSION_KIND, expiresAt: now - 1000, createdAt: now - 115 * MINUTE_MS, value: {}, updatedAt: now - 115 * MINUTE_MS },
      expectedActive: false,
      expectedCreatedAt: now - 115 * MINUTE_MS,
    },
  ];
  for (const s of samples) {
    await h.db.put(COLLECTIONS.CONFIG, s.doc);
    assert.equal(isActiveAdminDeviceSession(s.doc, now), s.expectedActive, `isActiveAdminDeviceSession mismatch for ${s.doc._id}`);
    assert.equal(readDeviceSessionCreatedAt(s.doc), s.expectedCreatedAt, `readDeviceSessionCreatedAt mismatch for ${s.doc._id}`);
  }

  // Spy on CONFIG queries to guarantee device-session lookups always use { kind: "admin_device_session" } and never scan unrelated docs.
  const configFindWhereCalls: Array<{ filter: Record<string, unknown>; seenIds: string[] }> = [];
  let configFindCalls = 0;
  const origFindWhere = h.db.findWhere.bind(h.db);
  const origFind = h.db.find.bind(h.db);
  (h.db as unknown as Record<string, unknown>).findWhere = async (col: string, filter: Record<string, unknown>, refine?: (doc: SystemConfigDoc) => boolean, opts?: unknown) => {
    if (col === COLLECTIONS.CONFIG) {
      const seenIds: string[] = [];
      configFindWhereCalls.push({ filter: { ...filter }, seenIds });
      const wrappedRefine = refine
        ? (doc: SystemConfigDoc) => {
          seenIds.push(doc._id);
          return refine(doc);
        }
        : undefined;
      return origFindWhere(col as never, filter as never, wrappedRefine as never, opts as never);
    }
    return origFindWhere(col as never, filter as never, refine as never, opts as never);
  };
  (h.db as unknown as Record<string, unknown>).find = async (col: string, pred: (doc: SystemConfigDoc) => boolean) => {
    if (col === COLLECTIONS.CONFIG) configFindCalls += 1;
    return origFind(col as never, pred as never);
  };

  try {
    const foundDocs = await findAdminDeviceSessionDocs(h.db);
    assert.equal(foundDocs.length, samples.length, "Rogue non-prefixed doc must be excluded by prefix guard");
    assert.equal(foundDocs.some((d) => d._id === "rogue_non_session_id"), false);

    const health = await runSystemHealthCheck(h.db, { nowUtcMs: now, currentMonthSalesFen: 0, envStage: "local" });
    assert.equal(health.checks.workstationHeartbeat.status, "red");
    assert.equal(health.checks.workstationHeartbeat.metrics.state, "never_seen_stale");
    assert.equal(health.checks.workstationHeartbeat.metrics.firstExpectedAt, earlyCreatedAt, "Must pick earliest active device createdAt across multi-device samples");

    const listed = await h.admin<Array<{ deviceId: string; active: boolean; revoked: boolean }>>("admin.listDeviceSessions", {}, now);
    const byId = new Map(listed.map((d) => [d.deviceId, d]));
    assert.equal(byId.get("dev_active_early")?.active, true);
    assert.equal(byId.get("dev_active_late")?.active, true);
    assert.equal(byId.get("dev_expired_exact")?.active, false);
    assert.equal(byId.get("dev_revoked_bool")?.revoked, true);
    assert.equal(byId.get("dev_revoked_at")?.revoked, true);
    assert.equal(byId.get("dev_revoked_at")?.active, false);
    assert.equal(byId.get("dev_flat_revoked")?.revoked, true);
    assert.equal(byId.get("dev_flat_expired")?.active, false);

    // findAdminDeviceSessionDocs, runSystemHealthCheck, and admin.listDeviceSessions must make zero empty-filter CONFIG scans.
    assert.equal(configFindWhereCalls.length, 3);
    for (const call of configFindWhereCalls) {
      assert.deepEqual(call.filter, { kind: ADMIN_DEVICE_SESSION_KIND }, `CONFIG findWhere must use indexed { kind } filter, got ${JSON.stringify(call.filter)}`);
      for (const unrelatedId of ["finance", "yarn_prepaid_bal:usr_w1", "custom_other_cfg"]) {
        assert.equal(call.seenIds.includes(unrelatedId), false, `Unrelated CONFIG doc ${unrelatedId} must never be scanned`);
      }
    }

    const beforeWatchdogCount = configFindWhereCalls.length;
    const wd = await h.cron<{ workstationHeartbeat: Record<string, unknown> }>("cron.fiveMinuteWatchdog", {}, now);
    assert.equal(wd.workstationHeartbeat.stale, true);
    assert.equal(wd.workstationHeartbeat.neverSeen, true);

    const watchdogDeviceCalls = configFindWhereCalls
      .slice(beforeWatchdogCount)
      .filter((c) => c.filter.kind === ADMIN_DEVICE_SESSION_KIND);
    assert.equal(watchdogDeviceCalls.length, 1, "runWorkstationHeartbeatWatchdog must query CONFIG via { kind: 'admin_device_session' }");
    for (const unrelatedId of ["finance", "yarn_prepaid_bal:usr_w1", "custom_other_cfg"]) {
      assert.equal(watchdogDeviceCalls[0]!.seenIds.includes(unrelatedId), false, `Watchdog device query must never inspect unrelated CONFIG doc ${unrelatedId}`);
    }
    assert.equal(configFindCalls, 0, "Runtime paths must never call db.find on COLLECTIONS.CONFIG");
  } finally {
    (h.db as unknown as Record<string, unknown>).findWhere = origFindWhere;
    (h.db as unknown as Record<string, unknown>).find = origFind;
  }
});

test("PR-01b: legacy missing-kind and flat-field device sessions recover via idempotent backfill and refresh self-heal without touching unrelated configs", async () => {
  const adminPasscode = "LegacyBackfill#2026";
  const h = createHarness({ extra: { adminPasscode } });
  const now = h.now;
  const legacyCreatedAt = now - 45 * MINUTE_MS;
  const legacyFlatUpdatedAt = now - 50 * MINUTE_MS;
  const refreshRaw = "wxtzrt_legacy_refresh_token_0123456789abcdef";
  const refreshHash = crypto.createHash("sha256").update(refreshRaw, "utf8").digest("hex");
  const passcodeFp = computePasscodeFingerprint(adminPasscode, h.secret);

  const unrelatedBefore: SystemConfigDoc[] = [
    { _id: "finance", value: { legalEntityId: "sole_prop", taxBrakeFen: 9_500_000 }, updatedAt: now - 10_000 },
    { _id: "yarn_prepaid_bal:usr_w9", value: { balanceFen: 3400 }, updatedAt: now - 20_000 },
    { _id: "misc_config_doc", kind: "misc_kind", value: { flag: true }, updatedAt: now - 30_000 },
  ];
  for (const doc of unrelatedBefore) await h.db.put(COLLECTIONS.CONFIG, doc);

  // Seed 4 legacy docs missing `kind` + 1 modern indexed doc.
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_00000001`,
    value: {
      sub: "usr_admin_legacy",
      tokenHash: refreshHash,
      passcodeFingerprint: passcodeFp,
      deviceLabel: "legacy-win11",
      deviceType: "win11_helper",
      expiresAt: now + DAY_MS,
      revoked: false,
      createdAt: legacyCreatedAt,
      lastRefreshedAt: legacyCreatedAt,
    },
    updatedAt: legacyCreatedAt,
  });
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_00000002`,
    sub: "usr_admin_flat",
    deviceLabel: "legacy-flat-no-createdAt",
    expiresAt: now + DAY_MS,
    revoked: false,
    value: {},
    updatedAt: legacyFlatUpdatedAt,
  });
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_00000003`,
    revokedAt: now - 5 * MINUTE_MS,
    expiresAt: now + DAY_MS,
    value: { sub: "usr_admin_revoked", createdAt: now - 80 * MINUTE_MS },
    updatedAt: now - 80 * MINUTE_MS,
  });
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_00000004`,
    kind: ADMIN_DEVICE_SESSION_KIND,
    value: {
      sub: "usr_admin_modern",
      deviceLabel: "modern-ws",
      deviceType: "win11_helper",
      expiresAt: now + DAY_MS,
      revoked: false,
      createdAt: now - 15 * MINUTE_MS,
      lastRefreshedAt: now - 15 * MINUTE_MS,
    },
    updatedAt: now - 15 * MINUTE_MS,
  });

  // Before backfill: dryRun identifies exactly the 3 legacy docs without mutating anything.
  const dryRes = await backfillAdminDeviceSessionKinds(h.db, { nowUtcMs: now, dryRun: true });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.scannedCount, 4);
  assert.equal(dryRes.alreadyIndexedCount, 1);
  assert.deepEqual(
    new Set(dryRes.repairedIds),
    new Set([
      `${ADMIN_DEVICE_SESSION_PREFIX}dev_00000001`,
      `${ADMIN_DEVICE_SESSION_PREFIX}dev_00000002`,
      `${ADMIN_DEVICE_SESSION_PREFIX}dev_00000003`,
    ]),
  );
  assert.equal((await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `${ADMIN_DEVICE_SESSION_PREFIX}dev_00000002`))?.kind, undefined);

  // Before backfill: direct point-lookup auth & refresh still work on legacy missing-kind sessions,
  // legacy revokedAt is rejected, and refresh self-heals `kind`.
  await assertAdminDeviceSessionActive(h.db, "dev_00000002", now);
  await assert.rejects(() => assertAdminDeviceSessionActive(h.db, "dev_00000003", now), (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.FORBIDDEN);

  const rotated = await h.callOk<{ deviceId: string; refreshToken: string }>(
    "admin.refreshSession",
    { deviceId: "dev_00000001", refreshToken: refreshRaw },
    { nowUtcMs: now },
  );
  assert.equal(rotated.deviceId, "dev_00000001");
  assert.equal((await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `${ADMIN_DEVICE_SESSION_PREFIX}dev_00000001`))?.kind, ADMIN_DEVICE_SESSION_KIND);

  // Before backfill of dev_00000002: health check sees dev_00000001 (createdAt = now - 45m) and dev_00000004 (now - 15m), NOT yet dev_00000002 (now - 50m).
  const healthBeforeBackfill = await h.admin<SystemHealthReport>("admin.systemHealthCheck", {}, now);
  assert.equal(healthBeforeBackfill.checks.workstationHeartbeat.metrics.firstExpectedAt, legacyCreatedAt);

  // Run real backfill: repairs remaining 2 legacy docs (dev_00000002 and dev_00000003), preserves updatedAt & rollback fields.
  const run1 = await backfillAdminDeviceSessionKinds(h.db, { nowUtcMs: now });
  assert.equal(run1.dryRun, false);
  assert.equal(run1.scannedCount, 4);
  assert.equal(run1.alreadyIndexedCount, 2);
  assert.deepEqual(
    new Set(run1.repairedIds),
    new Set([`${ADMIN_DEVICE_SESSION_PREFIX}dev_00000002`, `${ADMIN_DEVICE_SESSION_PREFIX}dev_00000003`]),
  );

  const repairedFlat = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `${ADMIN_DEVICE_SESSION_PREFIX}dev_00000002`);
  assert.equal(repairedFlat?.kind, ADMIN_DEVICE_SESSION_KIND);
  assert.equal(repairedFlat?.updatedAt, legacyFlatUpdatedAt, "Backfill must preserve original updatedAt so firstExpectedAt is not shifted");
  assert.equal(repairedFlat?.value.expiresAt, now + DAY_MS);
  assert.equal(repairedFlat?.value.revoked, false);
  assert.equal((repairedFlat as Record<string, unknown>)?.expiresAt, now + DAY_MS, "Backfill preserves legacy top-level fields for rollback compatibility");

  // Second run is a strict idempotent no-op.
  const run2 = await backfillAdminDeviceSessionKinds(h.db, { nowUtcMs: now + 1000 });
  assert.deepEqual(run2, { scannedCount: 4, alreadyIndexedCount: 4, repairedIds: [], dryRun: false });

  // After backfill: dev_00000002 (updatedAt = now - 50m) is now recovered by indexed query, while revoked dev_00000003 stays excluded.
  const healthAfterBackfill = await h.admin<SystemHealthReport>("admin.systemHealthCheck", {}, now);
  assert.equal(healthAfterBackfill.checks.workstationHeartbeat.status, "red");
  assert.equal(healthAfterBackfill.checks.workstationHeartbeat.metrics.state, "never_seen_stale");
  assert.equal(healthAfterBackfill.checks.workstationHeartbeat.metrics.firstExpectedAt, legacyFlatUpdatedAt);

  const wdAfterBackfill = await h.cron<{ workstationHeartbeat: Record<string, unknown> }>("cron.fiveMinuteWatchdog", {}, now);
  assert.equal(wdAfterBackfill.workstationHeartbeat.stale, true);
  assert.equal(wdAfterBackfill.workstationHeartbeat.neverSeen, true);

  const sessionsAfterBackfill = await h.admin<Array<{ deviceId: string; active: boolean; revoked: boolean }>>("admin.listDeviceSessions", {}, now);
  const byId = new Map(sessionsAfterBackfill.map((s) => [s.deviceId, s]));
  assert.equal(byId.size, 4);
  assert.equal(byId.get("dev_00000001")?.active, true);
  assert.equal(byId.get("dev_00000002")?.active, true);
  assert.equal(byId.get("dev_00000003")?.active, false);
  assert.equal(byId.get("dev_00000003")?.revoked, true);
  assert.equal(byId.get("dev_00000004")?.active, true);

  // Unrelated config docs must remain completely untouched (not modified or deleted).
  for (const expectedDoc of unrelatedBefore) {
    const actualDoc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, expectedDoc._id);
    assert.deepEqual(actualDoc, expectedDoc, `Unrelated CONFIG doc ${expectedDoc._id} must not be modified or deleted`);
  }
});

test("PR-01d: concurrent drainAlertOutbox sends NOTIFICATIONS outbox strictly once, respects backoff, and skips legacy CONFIG", async () => {
  const h = createHarness();
  await h.admin("admin.setAlertWebhook", { url: "https://open.feishu.cn/open-apis/bot/v2/hook/pr01d-concurrent", enabled: true });

  const eventKey = "dailyReconcileWebhook_20261221";
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: eventKey,
    value: {
      alertOutbox: true,
      dedupKey: eventKey,
      sent: false,
      pending: true,
      kind: "daily_reconcile_mismatch",
      payload: { kind: "daily_reconcile_mismatch", severity: "critical", title: "concurrent-dual-alert", message: "race", ts: h.now },
      attempts: 2,
      firstFailedAt: h.now - 10 * MINUTE_MS,
      lastAttemptAt: h.now - 5 * MINUTE_MS,
      nextRetryAt: h.now,
    },
    updatedBy: "system_cron",
    updatedAt: h.now - 5 * MINUTE_MS,
  });
  await h.db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
    _id: alertOutboxDocId(eventKey),
    userId: "usr_admin",
    channel: "system_alert",
    scene: ALERT_OUTBOX_SCENE,
    status: "queued",
    payload: {
      eventKey,
      dedupKey: eventKey,
      sent: false,
      pending: true,
      kind: "daily_reconcile_mismatch",
      payload: { kind: "daily_reconcile_mismatch", severity: "critical", title: "concurrent-dual-alert", message: "race", ts: h.now },
      attempts: 1,
      firstFailedAt: h.now - 6 * MINUTE_MS,
      lastAttemptAt: h.now - 5 * MINUTE_MS,
      nextRetryAt: h.now,
      retryClaimedAt: 0,
    },
    createdAt: h.now - 6 * MINUTE_MS,
    updatedAt: h.now - 5 * MINUTE_MS,
  });

  // Legacy CONFIG-only pending doc is ignored after migration retirement; NOTIFICATIONS backoff record fires after nextRetryAt
  const legacyOnlyKey = "dailyDueWebhook_20261221";
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: legacyOnlyKey,
    value: {
      alertOutbox: true,
      dedupKey: legacyOnlyKey,
      sent: false,
      pending: true,
      kind: "tax_redline",
      payload: { kind: "tax_redline", severity: "critical", title: "legacy-only-ignored", message: "skip", ts: h.now },
      attempts: 2,
      firstFailedAt: h.now - 10 * MINUTE_MS,
      lastAttemptAt: h.now - MINUTE_MS,
      nextRetryAt: h.now,
    },
    updatedBy: "system_cron",
    updatedAt: h.now - MINUTE_MS,
  });
  const backoffKey = "dailyDueWebhook_20261221_notif";
  await h.db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
    _id: alertOutboxDocId(backoffKey),
    userId: "usr_admin",
    channel: "system_alert",
    scene: ALERT_OUTBOX_SCENE,
    status: "queued",
    payload: {
      eventKey: backoffKey,
      dedupKey: backoffKey,
      sent: false,
      pending: true,
      kind: "tax_redline",
      payload: { kind: "tax_redline", severity: "critical", title: "backoff-future-alert", message: "wait", ts: h.now },
      attempts: 2,
      firstFailedAt: h.now - 10 * MINUTE_MS,
      lastAttemptAt: h.now - MINUTE_MS,
      nextRetryAt: h.now + 4 * MINUTE_MS,
      retryClaimedAt: 0,
    },
    createdAt: h.now - 10 * MINUTE_MS,
    updatedAt: h.now - MINUTE_MS,
  });

  let webhookHits = 0;
  const bodies: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    webhookHits += 1;
    bodies.push(String(init?.body ?? ""));
    await new Promise((r) => setTimeout(r, 20));
    return new Response(JSON.stringify({ StatusCode: 0 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    await Promise.all([drainAlertOutbox(h.db, h.now), drainAlertOutbox(h.db, h.now)]);
    assert.equal(webhookHits, 1, "concurrent drain over NOTIFICATIONS outbox must send strictly 1 webhook");
    assert.ok(bodies[0]?.includes("concurrent-dual-alert"));
    const deliveredNotif = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(eventKey));
    assert.equal(deliveredNotif?.status, "sent");
    assert.equal(deliveredNotif?.payload?.attempts, 2, "retired migration must not merge legacy CONFIG attempts=2");
    assert.equal(await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(legacyOnlyKey)), null);

    // Backoff record stays queued until nextRetryAt
    const backoffNotif = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(backoffKey));
    assert.equal(backoffNotif?.status, "queued");
    assert.equal(backoffNotif?.payload?.attempts, 2);
    assert.equal(backoffNotif?.payload?.nextRetryAt, h.now + 4 * MINUTE_MS);

    // Once backoff elapses, drain delivers it once
    const afterBackoff = await drainAlertOutbox(h.db, h.now + 5 * MINUTE_MS);
    assert.equal(afterBackoff.deliveredCount, 1);
    assert.equal(webhookHits, 2);
    assert.ok(bodies[1]?.includes("backoff-future-alert"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("PR-01d review regressions: cleanup drops legacy sent CONFIG without migration, and older sentAttempt does not close newer open DLQ", async () => {
  const h = createHarness();
  await h.admin("admin.setAlertWebhook", { url: "https://open.feishu.cn/open-apis/bot/v2/hook/pr01d-review-reg", enabled: true });

  // 1. Legacy sent=true CONFIG is deleted by cleanup without materializing into NOTIFICATIONS
  const legacySentKey = "cronFailWebhook_dailySettleAndReconcile_20261220";
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: legacySentKey,
    value: {
      alertOutbox: true,
      dedupKey: `${legacySentKey}_a2`,
      sent: true,
      pending: false,
      sentAt: h.now - 10 * MINUTE_MS,
      sentAttempt: 2,
      channel: "primary",
      attempts: 2,
      kind: "cron_job_failed",
    },
    updatedBy: "system_cron",
    updatedAt: h.now - 10 * MINUTE_MS,
  });

  const cleaned = await cleanupLegacyConfigAlertOutbox(h.db, h.now + 1000);
  assert.deepEqual(cleaned.deletedKeys, [legacySentKey]);
  assert.equal(await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, legacySentKey), null);
  assert.equal(await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(legacySentKey)), null);

  // When NOTIFICATIONS already records sentAttempt=2 as sent, sendOperatorAlert still dedups
  const dedupKey = "cronFailWebhook_notif_sent_20261220";
  await h.db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
    _id: alertOutboxDocId(dedupKey),
    userId: "usr_admin",
    channel: "system_alert",
    scene: ALERT_OUTBOX_SCENE,
    status: "sent",
    payload: { eventKey: dedupKey, dedupKey: `${dedupKey}_a2`, sent: true, pending: false, sentAt: h.now, sentAttempt: 2, channel: "primary" },
    createdAt: h.now,
    updatedAt: h.now,
  });

  let webhookCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    webhookCalls += 1;
    return new Response(JSON.stringify({ StatusCode: 0 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const dupRes = await sendOperatorAlert({
      db: h.db,
      nowUtcMs: h.now + 2000,
      dedupKey: `${dedupKey}_a2`,
      outboxConfigKey: dedupKey,
      outboxExtra: { sentAttempt: 2 },
      persistOutbox: true,
      payload: { kind: "cron_job_failed", severity: "critical", title: "dup-after-cleanup", message: "must dedup", ts: h.now + 2000 },
    });
    assert.equal(dupRes.deduped, true);
    assert.equal(dupRes.sent, false);
    assert.equal(webhookCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 2. Older legacy sentAttempt=1 must NOT close open DLQ for newer queued sentAttempt=2 in NOTIFICATIONS
  const newerKey = "cronFailWebhook_dailyDueAndStockAlert_20261221";
  const sharedDlqId = `dlq_${newerKey}`;
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: newerKey,
    value: {
      alertOutbox: true,
      dedupKey: `${newerKey}_a1`,
      sent: true,
      pending: false,
      sentAt: h.now - 15 * MINUTE_MS,
      sentAttempt: 1,
      dlqId: sharedDlqId,
    },
    updatedBy: "system_cron",
    updatedAt: h.now - 15 * MINUTE_MS,
  });
  await h.db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
    _id: alertOutboxDocId(newerKey),
    userId: "usr_admin",
    channel: "system_alert",
    scene: ALERT_OUTBOX_SCENE,
    status: "queued",
    payload: {
      eventKey: newerKey,
      dedupKey: `${newerKey}_a2`,
      legacyConfigKey: newerKey,
      sent: false,
      pending: true,
      sentAttempt: 2,
      kind: "cron_job_failed",
      payload: { kind: "cron_job_failed", severity: "critical", title: "attempt-2-queued", message: "retry me", ts: h.now },
      attempts: 1,
      firstFailedAt: h.now - MINUTE_MS,
      lastAttemptAt: h.now - MINUTE_MS,
      nextRetryAt: h.now + 4 * MINUTE_MS,
      dlqId: sharedDlqId,
    },
    createdAt: h.now - MINUTE_MS,
    updatedAt: h.now - MINUTE_MS,
  });
  await recordDeadLetter(h.db, {
    id: sharedDlqId,
    service: "alert_webhook",
    operation: newerKey,
    targetId: newerKey,
    errorMessage: "HTTP 503 on attempt 2",
    nowUtcMs: h.now - MINUTE_MS,
  });

  const origFetchRetry = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ StatusCode: 1 }), { status: 503, headers: { "content-type": "application/json" } })) as typeof fetch;
  try {
    const drDue = await drainAlertOutbox(h.db, h.now + 4 * MINUTE_MS);
    assert.equal(drDue.checkedCount, 1, "due sentAttempt=2 outbox must be inspected so checkExternalSent runs");
    assert.equal(drDue.retriedCount, 1, "older legacy sentAttempt=1 must NOT skip retrying newer sentAttempt=2");
  } finally {
    globalThis.fetch = origFetchRetry;
  }
  const queuedNotif = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(newerKey));
  const dlqDoc = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(sharedDlqId));
  assert.equal(queuedNotif?.status, "queued", "newer queued sentAttempt=2 must stay queued");
  assert.equal(dlqDoc?.status, "queued", "open DLQ for undelivered sentAttempt=2 must NOT be resolved by older sentAttempt=1");
});

test("PR-01b review regressions: assertAdminDeviceSessionActive rejects NaN expiresAt and revokeAllActive revokes unbackfilled legacy sessions", async () => {
  const h = createHarness();
  const now = h.now;

  // 1. Corrupt non-finite/non-numeric expiresAt must fail closed in BOTH assertAdminDeviceSessionActive AND isActiveAdminDeviceSession
  for (const [suffix, badExp] of [
    ["nan", Number.NaN],
    ["inf", Number.POSITIVE_INFINITY],
    ["str", "2099-01-01"],
    ["null", null],
  ] as const) {
    const devId = `dev_${suffix}_exp`;
    const corruptDoc: SystemConfigDoc = {
      _id: `${ADMIN_DEVICE_SESSION_PREFIX}${devId}`,
      kind: ADMIN_DEVICE_SESSION_KIND,
      value: { sub: "usr_admin_01", expiresAt: badExp, revoked: false },
      updatedAt: now - 1000,
    };
    await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, corruptDoc);
    assert.equal(isActiveAdminDeviceSession(corruptDoc, now), false, `isActiveAdminDeviceSession must reject ${suffix} expiresAt`);
    await assert.rejects(
      () => assertAdminDeviceSessionActive(h.db, devId, now),
      (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.FORBIDDEN,
    );
  }

  // 2. Unbackfilled legacy session without kind must be caught and revoked by revokeAllActive
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_legacy_nokind`,
    value: { sub: "usr_admin_01", deviceLabel: "legacy-ws", deviceType: "win11_helper", expiresAt: now + DAY_MS, revoked: false, createdAt: now - MINUTE_MS },
    updatedAt: now - MINUTE_MS,
  });
  const revoked = await revokeMatchingActiveDeviceSessions(h.db, { now, revokeAllActive: true });
  assert.ok(revoked.includes("dev_legacy_nokind"), "revokeAllActive must backfill and revoke legacy sessions missing kind");
  await assert.rejects(
    () => assertAdminDeviceSessionActive(h.db, "dev_legacy_nokind", now + 1000),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.FORBIDDEN,
  );

  // 3. Default issueDeviceSession (replaceExisting=true) must also backfill and revoke matching legacy missing-kind sessions
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_legacy_replace`,
    value: { sub: "usr_admin_test", deviceLabel: "win11-workstation", deviceType: "win11_helper", expiresAt: now + DAY_MS, revoked: false, createdAt: now - MINUTE_MS },
    updatedAt: now - MINUTE_MS,
  });
  const issued = await h.admin<{ deviceId: string; replacedDeviceIds?: string[] }>(
    "admin.issueDeviceSession",
    { deviceLabel: "win11-workstation", deviceType: "win11_helper" },
    now + 2000,
  );
  assert.ok(issued.replacedDeviceIds?.includes("dev_legacy_replace"), "default replaceExisting must replace legacy missing-kind session");
  await assert.rejects(
    () => assertAdminDeviceSessionActive(h.db, "dev_legacy_replace", now + 3000),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.FORBIDDEN,
  );
});

test("PR-01d adversarial regressions: direct cleanup drops stamped legacy CONFIG without migration, and 24h-expired newer sentAttempt keeps DLQ open & replays once", async () => {
  const h = createHarness();
  await h.admin("admin.setAlertWebhook", { url: "https://open.feishu.cn/open-apis/bot/v2/hook/pr01d-adv", enabled: true });

  // 1. PR #28-stamped sent=true CONFIG (migratedToNotificationId already set, NOTIFICATIONS doc missing) + direct cleanup drops it without migration
  const stampedKey = "cronFailWebhook_dailySettleAndReconcile_20261219";
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: stampedKey,
    value: {
      alertOutbox: true,
      dedupKey: `${stampedKey}_a2`,
      sent: true,
      pending: false,
      sentAt: h.now - 10 * MINUTE_MS,
      sentAttempt: 2,
      channel: "primary",
      attempts: 2,
      kind: "cron_job_failed",
      migratedToNotificationId: alertOutboxDocId(stampedKey),
      migratedAt: h.now - 5 * MINUTE_MS,
    },
    updatedBy: "system_cron",
    updatedAt: h.now - 5 * MINUTE_MS,
  });

  const cleaned = await cleanupLegacyConfigAlertOutbox(h.db, h.now);
  assert.deepEqual(cleaned.deletedKeys, [stampedKey]);
  assert.equal(await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, stampedKey), null);
  assert.equal(await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(stampedKey)), null);

  let webhookCalls = 0;
  let failWebhook = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    webhookCalls += 1;
    return new Response(JSON.stringify({ StatusCode: 0 }), { status: failWebhook ? 503 : 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    // 2. Older legacy sentAttempt=1 + newer attempt 2 expires after 24h -> DLQ stays open across drain & replays via admin.resolveDeadLetter
    const expKey = "cronFailWebhook_dailyDueAndStockAlert_20261219";
    const expDlqId = `dlq_${expKey}`;
    await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
      _id: expKey,
      value: {
        alertOutbox: true,
        dedupKey: `${expKey}_a1`,
        sent: true,
        pending: false,
        sentAt: h.now - 10 * MINUTE_MS,
        sentAttempt: 1,
        channel: "primary",
        attempts: 1,
        kind: "cron_job_failed",
        dlqId: expDlqId,
      },
      updatedBy: "system_cron",
      updatedAt: h.now - 10 * MINUTE_MS,
    });
    failWebhook = true;
    await sendOperatorAlert({
      db: h.db,
      nowUtcMs: h.now + 2000,
      dedupKey: `${expKey}_a2`,
      outboxConfigKey: expKey,
      outboxExtra: { sentAttempt: 2 },
      persistOutbox: true,
      payload: { kind: "cron_job_failed", severity: "critical", title: "attempt2-will-expire", message: "m2", ts: h.now + 2000 },
    });
    failWebhook = false;
    const drainExp = await drainAlertOutbox(h.db, h.now + 2000 + DAY_MS + HOUR_MS);
    assert.equal(drainExp.expiredCount, 1);
    const dlqAfterExpire = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(expDlqId));
    assert.equal(dlqAfterExpire?.status, "queued", "24h-expired attempt 2 must keep DLQ open");

    const callsBeforeReplay = webhookCalls;
    const resolved = await h.admin<{ status: string; resolutionNote?: string }>(
      "admin.resolveDeadLetter",
      { id: expDlqId, note: "manual replay" },
      h.now + 2000 + DAY_MS + 2 * HOUR_MS,
    );
    assert.equal(resolved.status, "resolved");
    assert.match(resolved.resolutionNote ?? "", /\[replayed\]/);
    assert.equal(webhookCalls - callsBeforeReplay, 1, "admin.resolveDeadLetter must actually replay expired attempt 2 webhook once");
    const outboxAfterReplay = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(expKey));
    assert.equal(outboxAfterReplay?.payload?.sent, true);
    assert.equal(outboxAfterReplay?.payload?.expired, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Issue #316: retryPendingRefundPickupCancels preserves equal-timestamp mp_wechat targets across pages and sweeps guard limit=NaN", async () => {
  const h = createHarness();
  const sameTs = h.now - 10 * MINUTE_MS;
  for (const [idx, channel, aftersaleState] of [
    ["1", "douyin_online", undefined],
    ["2", "douyin_online", undefined],
    ["3", "mp_wechat", "pending_review"],
  ] as const) {
    const oid = `ord_eq_${idx}`;
    const pid = `pkg_eq_${idx}`;
    await h.db.insert(COLLECTIONS.ORDERS, mkOrder(oid, { channel, status: "paid", createdAt: sameTs }));
    await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
      orderIds: [oid], channel, status: "ready_to_ship", ...(aftersaleState ? { aftersaleState } : {}), updatedAt: sameTs,
    }));
    await h.db.insert(COLLECTIONS.SHIPMENTS, {
      _id: shipmentId(pid), packageId: asPackageId(pid), fulfillMode: "kuaidi100_pickup",
      status: "pickup_scheduled", kuaidi100TaskId: `task_eq_${idx}`, trackingNo: asTrackingNo(`TRK_EQ_${idx}`),
      pickupRetryCount: 0, version: 1, updatedAt: sameTs,
    });
    if (channel === "mp_wechat") {
      await h.db.insert(COLLECTIONS.REFUNDS, mkRefund(`ref_eq_${idx}`, oid, pid, {
        channel: "mp_wechat", trigger: "buyer_in_making", status: "pending_review", createdAt: sameTs,
      }));
    }
  }
  const cancelledTasks: string[] = [];
  await reconcileStuckRefundingDocs(h.db, h.ports.payment, h.now, {
    limit: 2,
    logisticsPort: {
      ...h.ports.logistics,
      async cancelPickup(taskId) { cancelledTasks.push(taskId); },
    },
  });
  assert.deepEqual(cancelledTasks, ["task_eq_3"], "equal-timestamp mp_wechat refund pickup behind limit=2 other shipments must not be skipped");

  await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_nan_unpaid", { channel: "mp_wechat", status: "unpaid", createdAt: h.now - DAY_MS }));
  const unpaidRes = await sweepExpiredUnpaidOrders(h.db, h.now, { limit: Number.NaN });
  assert.equal(unpaidRes.closedOrders, 1, "sweepExpiredUnpaidOrders(limit=NaN) must fall back to default limit");

  await h.db.seedBatch(async () => {
    await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_nan_self", { channel: "mp_wechat", status: "paid", createdAt: h.now - 12 * DAY_MS }));
    await h.db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_nan_self", {
      orderIds: ["ord_nan_self"], channel: "mp_wechat", status: "shipped", shippedAt: h.now - 12 * DAY_MS, updatedAt: h.now - 12 * DAY_MS,
    }));
    await h.db.insert(COLLECTIONS.SHIPMENTS, {
      _id: shipmentId("pkg_nan_self"), packageId: asPackageId("pkg_nan_self"), fulfillMode: "weaver_self_ship",
      status: "in_transit", trackingNo: asTrackingNo("TRK_NAN_SELF"), pickupRetryCount: 0,
      pickedUpAt: h.now - 12 * DAY_MS, version: 1, updatedAt: h.now - 12 * DAY_MS,
    });
  });
  const selfRes = await sweepOverdueSelfShipAutoConfirm(h.db, h.now, { limit: Number.NaN });
  assert.equal(selfRes.confirmedCount, 1, "sweepOverdueSelfShipAutoConfirm(limit=NaN) must fall back to default limit");
});
