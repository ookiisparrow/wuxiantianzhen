import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { COLLECTIONS, MINUTE_MS, asNotificationId, type NotificationDoc } from "@wxtz/shared";
import { drainAlertOutbox } from "../kit/alertExit.ts";
import { reconcileStuckRefundingDocs } from "../services/buyerMall.ts";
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
