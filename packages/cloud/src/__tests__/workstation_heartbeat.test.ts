import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { COLLECTIONS, ERROR_CODES, MINUTE_MS, asNotificationId, type NotificationDoc, type SystemConfigDoc } from "@wxtz/shared";
import { WORKSTATION_HEARTBEAT_STALE_MS, type SystemHealthReport } from "../index.ts";
import { createHarness } from "./_helpers.ts";

async function startLoopbackWebhookServer(): Promise<{
  url: string;
  requests: Array<{ method: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ method: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch {}
      requests.push({ method: req.method ?? "", headers: req.headers, body: parsed });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/webhook/alerts`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("admin.workstationHeartbeat requires admin JWT and persists heartbeat state", async () => {
  const h = createHarness();
  const unauth = await h.callErr("admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: true });
  assert.equal(unauth.code, ERROR_CODES.FORBIDDEN);
  const weaverErr = await h.weaverErr("oid_w_hb", "admin.workstationHeartbeat", { shopId: "D1" });
  assert.equal(weaverErr.code, ERROR_CODES.FORBIDDEN);

  const res1 = await h.admin<{ ok: boolean; shopId: string; lastHeartbeatAt: number }>("admin.workstationHeartbeat", {
    shopId: "D2",
    phase: "dispatching",
    autopilotEnabled: true,
    running: true,
    riskPaused: true,
    riskReason: "命中滑块验证",
    hasAlertWebhook: true,
  }, h.now + 1000);
  assert.deepEqual(res1, {
    ok: true,
    shopId: "D2",
    lastHeartbeatAt: h.now + 1000,
    pendingCancelPickupCount: 0,
    pendingCancelPickupPackageIds: [],
    cloudCron: { fiveMinuteWatchdogLastOkAt: null, dispatchTickLastOkAt: null },
  });

  const doc1 = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat");
  assert.ok(doc1);
  assert.equal(doc1.updatedBy, "workstation");
  assert.equal(doc1.value?.shopId, "D2");
  assert.equal(doc1.value?.phase, "dispatching");
  assert.equal(doc1.value?.autopilotEnabled, true);
  assert.equal(doc1.value?.running, true);
  assert.equal(doc1.value?.riskPaused, true);
  assert.equal(doc1.value?.riskReason, "命中滑块验证");
  assert.equal(doc1.value?.hasAlertWebhook, true);
  assert.equal(doc1.value?.lastHeartbeatAt, h.now + 1000);

  const res2 = await h.admin<{ ok: boolean; shopId: string; lastHeartbeatAt: number }>("admin.workstationHeartbeat", {}, h.now + 2000);
  assert.deepEqual(res2, {
    ok: true,
    shopId: "D1",
    lastHeartbeatAt: h.now + 2000,
    pendingCancelPickupCount: 0,
    pendingCancelPickupPackageIds: [],
    cloudCron: { fiveMinuteWatchdogLastOkAt: null, dispatchTickLastOkAt: null },
  });
  const doc2 = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat");
  assert.equal(doc2?.value?.shopId, "D1");
  assert.equal(doc2?.value?.phase, "idle");
  assert.equal(doc2?.value?.autopilotEnabled, false);
  assert.equal(doc2?.value?.riskPaused, false);
  assert.equal(doc2?.value?.riskReason, "");
  assert.equal(doc2?.value?.lastHeartbeatAt, h.now + 2000);
});

test("admin.workstationHeartbeat defensively redacts PII/JWT and truncates >300-char riskReason without failing", async () => {
  const h = createHarness();
  const rawPhone = "13812345678";
  const rawJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3JfYWRtaW4ifQ.sigPart1234567890";
  const rawRiskReason = `风控命中 联系 ${rawPhone} auth=${rawJwt} ${"补充诊断信息".repeat(60)}`;
  assert.ok(rawRiskReason.length > 300);

  const res = await h.admin<{ ok: boolean; shopId: string; lastHeartbeatAt: number }>("admin.workstationHeartbeat", {
    shopId: "D1",
    phase: "paused",
    autopilotEnabled: true,
    riskPaused: true,
    riskReason: rawRiskReason,
  }, h.now + 1000);
  assert.deepEqual(res, {
    ok: true,
    shopId: "D1",
    lastHeartbeatAt: h.now + 1000,
    pendingCancelPickupCount: 0,
    pendingCancelPickupPackageIds: [],
    cloudCron: { fiveMinuteWatchdogLastOkAt: null, dispatchTickLastOkAt: null },
  });

  const doc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat");
  const storedReason = String(doc?.value?.riskReason ?? "");
  assert.ok(storedReason.length > 0 && storedReason.length <= 300);
  assert.equal(storedReason.includes(rawPhone), false);
  assert.equal(storedReason.includes(rawJwt), false);
  assert.equal(storedReason.includes("138****5678"), true);
  assert.equal(storedReason.includes("[REDACTED_JWT]"), true);

  const report = await h.admin<SystemHealthReport>("admin.systemHealthCheck", {}, h.now + 2000);
  assert.equal(report.checks.workstationHeartbeat.status, "yellow");
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(rawPhone), false);
  assert.equal(serialized.includes(rawJwt), false);
  assert.equal(serialized.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"), false);
  assert.equal(serialized.includes("138****5678"), true);
  assert.equal(serialized.includes("[REDACTED_JWT]"), true);
});

test("admin.systemHealthCheck reports green (never_seen / fresh), yellow (riskPaused), and red (autopilot stale > 30m)", async () => {
  const h = createHarness();
  assert.equal(WORKSTATION_HEARTBEAT_STALE_MS, 30 * MINUTE_MS);

  const rNever = await h.admin<SystemHealthReport>("admin.systemHealthCheck", {}, h.now);
  assert.equal(rNever.checks.workstationHeartbeat.status, "green");
  assert.equal(rNever.checks.workstationHeartbeat.metrics.state, "never_seen");
  assert.equal(rNever.checks.workstationHeartbeat.metrics.lastHeartbeatAt, null);
  assert.equal(rNever.checks.workstationHeartbeat.metrics.ageMin, null);
  assert.equal(rNever.status, "green");
  assert.equal(rNever.healthy, true);

  await h.admin("admin.workstationHeartbeat", { shopId: "D1", phase: "idle", autopilotEnabled: true, running: false, riskPaused: false }, h.now);
  const rFreshBoundary = await h.admin<SystemHealthReport>("admin.systemHealthCheck", {}, h.now + 30 * MINUTE_MS);
  assert.equal(rFreshBoundary.checks.workstationHeartbeat.status, "green");
  assert.equal(rFreshBoundary.checks.workstationHeartbeat.metrics.state, "online");
  assert.equal(rFreshBoundary.checks.workstationHeartbeat.metrics.ageMin, 30);
  assert.match(rFreshBoundary.checks.workstationHeartbeat.summary, /自动发件工作站在线/);
  assert.equal(rFreshBoundary.status, "green");

  await h.admin("admin.workstationHeartbeat", { shopId: "D1", phase: "paused", autopilotEnabled: true, riskPaused: true, riskReason: "登录态失效" }, h.now + 31 * MINUTE_MS);
  const rPaused = await h.admin<SystemHealthReport>("admin.systemHealthCheck", {}, h.now + 35 * MINUTE_MS);
  assert.equal(rPaused.checks.workstationHeartbeat.status, "yellow");
  assert.equal(rPaused.checks.workstationHeartbeat.metrics.state, "risk_paused");
  assert.match(rPaused.checks.workstationHeartbeat.summary, /登录态失效/);
  assert.equal(rPaused.status, "yellow");
  assert.equal(rPaused.healthy, true);

  const rStale = await h.admin<SystemHealthReport>("admin.systemHealthCheck", {}, h.now + 31 * MINUTE_MS + 31 * MINUTE_MS);
  assert.equal(rStale.checks.workstationHeartbeat.status, "red");
  assert.equal(rStale.checks.workstationHeartbeat.metrics.state, "stale");
  assert.equal(rStale.checks.workstationHeartbeat.metrics.ageMin, 31);
  assert.equal(rStale.checks.workstationHeartbeat.metrics.autopilotEnabled, true);
  assert.match(rStale.checks.workstationHeartbeat.summary, /已失联 31 分钟/);
  assert.equal(rStale.status, "red");
  assert.equal(rStale.healthy, false);

  await h.admin("admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: false, riskPaused: false }, h.now + 100 * MINUTE_MS);
  const rStandbyOld = await h.admin<SystemHealthReport>("admin.systemHealthCheck", {}, h.now + 160 * MINUTE_MS);
  assert.equal(rStandbyOld.checks.workstationHeartbeat.status, "green");
  assert.equal(rStandbyOld.checks.workstationHeartbeat.metrics.state, "online");
  assert.match(rStandbyOld.checks.workstationHeartbeat.summary, /自动发件工作站待命/);
});

test("cron.fiveMinuteWatchdog alerts once per stale outage (alert + SMS + loopback webhook), dedups, and re-alerts after recovery", async () => {
  const h = createHarness();
  const webhook = await startLoopbackWebhookServer();
  const prevWebhookUrl = process.env.WXTZ_ALERT_WEBHOOK_URL;
  const prevAlertPhone = process.env.WXTZ_ALERT_PHONE;
  process.env.WXTZ_ALERT_WEBHOOK_URL = webhook.url;
  process.env.WXTZ_ALERT_PHONE = "13800138999";

  try {
    const smsLogs = () => h.ports.logs.notifications.filter((n): n is Extract<typeof n, { type: "sms" }> => n.type === "sms");

    const wdNever = await h.cron("cron.fiveMinuteWatchdog", {}, h.now);
    assert.deepEqual(wdNever.workstationHeartbeat, { checked: true, stale: false, alerted: false });
    assert.equal(webhook.requests.length, 0);

    await h.admin("admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: false }, h.now);
    const wdDisabled = await h.cron("cron.fiveMinuteWatchdog", {}, h.now + 45 * MINUTE_MS);
    assert.deepEqual(wdDisabled.workstationHeartbeat, { checked: true, stale: false, alerted: false });
    assert.equal(webhook.requests.length, 0);
    assert.equal(smsLogs().length, 0);

    const hb1At = h.now + 50 * MINUTE_MS;
    await h.admin("admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: true, running: true }, hb1At);
    const wdFresh = await h.cron("cron.fiveMinuteWatchdog", {}, hb1At + 30 * MINUTE_MS);
    assert.deepEqual(wdFresh.workstationHeartbeat, { checked: true, stale: false, ageMin: 30, alerted: false });
    assert.equal(webhook.requests.length, 0);

    const stale1At = hb1At + 35 * MINUTE_MS;
    const wdStale1 = await h.cron("cron.fiveMinuteWatchdog", {}, stale1At);
    assert.deepEqual(wdStale1.workstationHeartbeat, {
      checked: true,
      stale: true,
      ageMin: 35,
      alerted: true,
      smsSent: true,
      webhookSent: true,
    });

    const alertDoc1 = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`alert_ws_offline_${hb1At}`));
    assert.ok(alertDoc1);
    assert.equal(alertDoc1.channel, "system_alert");
    assert.equal(alertDoc1.scene, "workstation_heartbeat_stale");
    assert.equal(alertDoc1.payload?.shopId, "D1");
    assert.equal(alertDoc1.payload?.lastHeartbeatAt, hb1At);
    assert.equal(alertDoc1.payload?.ageMin, 35);

    assert.equal(smsLogs().length, 1);
    assert.equal(smsLogs()[0]?.templateCode, "SMS_WORKSTATION_OFFLINE");
    assert.equal(smsLogs()[0]?.phone, "13800138999");

    assert.equal(webhook.requests.length, 1);
    assert.equal(webhook.requests[0]?.method, "POST");
    assert.equal(webhook.requests[0]?.body.event, "heartbeat_stale");
    assert.equal(webhook.requests[0]?.body.severity, "critical");
    assert.equal(webhook.requests[0]?.body.shopId, "D1");
    assert.equal(webhook.requests[0]?.body.title, "无限天真 · 发件工作站失联告警");
    assert.match(String(webhook.requests[0]?.body.message), /35 分钟/);

    const wdDedup = await h.cron("cron.fiveMinuteWatchdog", {}, stale1At + 5 * MINUTE_MS);
    assert.deepEqual(wdDedup.workstationHeartbeat, {
      checked: true,
      stale: true,
      ageMin: 40,
      alerted: false,
      deduped: true,
    });
    assert.equal(webhook.requests.length, 1);
    assert.equal(smsLogs().length, 1);

    const hb2At = stale1At + 10 * MINUTE_MS;
    await h.admin("admin.workstationHeartbeat", { shopId: "D2", autopilotEnabled: true, running: true }, hb2At);
    const wdRecoveredFresh = await h.cron("cron.fiveMinuteWatchdog", {}, hb2At + 10 * MINUTE_MS);
    assert.deepEqual(wdRecoveredFresh.workstationHeartbeat, { checked: true, stale: false, ageMin: 10, alerted: false });

    const stale2At = hb2At + 32 * MINUTE_MS;
    const wdStale2 = await h.cron("cron.fiveMinuteWatchdog", {}, stale2At);
    assert.deepEqual(wdStale2.workstationHeartbeat, {
      checked: true,
      stale: true,
      ageMin: 32,
      alerted: true,
      smsSent: true,
      webhookSent: true,
    });
    const alertDoc2 = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`alert_ws_offline_${hb2At}`));
    assert.ok(alertDoc2);
    assert.equal(alertDoc2.payload?.shopId, "D2");
    assert.equal(webhook.requests.length, 2);
    assert.equal(webhook.requests[1]?.body.shopId, "D2");
    assert.equal(smsLogs().length, 2);
  } finally {
    if (prevWebhookUrl === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL;
    else process.env.WXTZ_ALERT_WEBHOOK_URL = prevWebhookUrl;
    if (prevAlertPhone === undefined) delete process.env.WXTZ_ALERT_PHONE;
    else process.env.WXTZ_ALERT_PHONE = prevAlertPhone;
    await webhook.close();
  }
});

test("cron.fiveMinuteWatchdog blocks external non-loopback alert webhooks under WXTZ_SIM_ONLY=1 while keeping loopback enabled", async () => {
  const h = createHarness();
  const webhook = await startLoopbackWebhookServer();
  const prevSimOnly = process.env.WXTZ_SIM_ONLY;
  const prevWebhookUrl = process.env.WXTZ_ALERT_WEBHOOK_URL;
  const prevAlertPhone = process.env.WXTZ_ALERT_PHONE;
  const origFetch = globalThis.fetch;
  const fetchedUrls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const targetUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    fetchedUrls.push(targetUrl);
    if (!targetUrl.startsWith("http://127.0.0.1:")) {
      throw new Error(`Unexpected external fetch under WXTZ_SIM_ONLY=1: ${targetUrl}`);
    }
    return origFetch(input, init);
  }) as typeof fetch;

  process.env.WXTZ_SIM_ONLY = "1";
  delete process.env.WXTZ_ALERT_PHONE;

  try {
    process.env.WXTZ_ALERT_WEBHOOK_URL = "https://oapi.dingtalk.com/robot/send?access_token=sim_should_not_fire";
    const hb1At = h.now + 10 * MINUTE_MS;
    await h.admin("admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: true, running: true }, hb1At);
    const wdExternal = await h.cron("cron.fiveMinuteWatchdog", {}, hb1At + 35 * MINUTE_MS);
    assert.deepEqual(wdExternal.workstationHeartbeat, {
      checked: true,
      stale: true,
      ageMin: 35,
      alerted: true,
      smsSent: false,
      webhookSent: false,
    });
    assert.deepEqual(fetchedUrls, []);

    process.env.WXTZ_ALERT_WEBHOOK_URL = webhook.url;
    const hb2At = hb1At + 50 * MINUTE_MS;
    await h.admin("admin.workstationHeartbeat", { shopId: "D2", autopilotEnabled: true, running: true }, hb2At);
    const wdLoopback = await h.cron("cron.fiveMinuteWatchdog", {}, hb2At + 35 * MINUTE_MS);
    assert.deepEqual(wdLoopback.workstationHeartbeat, {
      checked: true,
      stale: true,
      ageMin: 35,
      alerted: true,
      smsSent: false,
      webhookSent: true,
    });
    assert.deepEqual(fetchedUrls, [webhook.url]);
    assert.equal(webhook.requests.length, 1);
    assert.equal(webhook.requests[0]?.body.shopId, "D2");
  } finally {
    globalThis.fetch = origFetch;
    if (prevSimOnly === undefined) delete process.env.WXTZ_SIM_ONLY;
    else process.env.WXTZ_SIM_ONLY = prevSimOnly;
    if (prevWebhookUrl === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL;
    else process.env.WXTZ_ALERT_WEBHOOK_URL = prevWebhookUrl;
    if (prevAlertPhone === undefined) delete process.env.WXTZ_ALERT_PHONE;
    else process.env.WXTZ_ALERT_PHONE = prevAlertPhone;
    await webhook.close();
  }
});
