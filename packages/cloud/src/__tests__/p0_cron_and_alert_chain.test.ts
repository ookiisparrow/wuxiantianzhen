import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AppError,
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  MINUTE_MS,
  asFen,
  asNonNegativeFen,
  asNotificationId,
  asOrderId,
  asWeaverAccountId, asUserId,
  formatCstCompactYmd,
  type NotificationDoc,
  type OrderDoc,
  type SystemConfigDoc,
  type WeaverAccountDoc, asSkuCode,
} from "@wxtz/shared";
import {
  ALERT_CLAIM_SCENE,
  ALERT_OUTBOX_LEGACY_SNAPSHOT_SCENE,
  ALERT_OUTBOX_LEGACY_STATE_DOC_ID,
  ALERT_OUTBOX_SCENE,
  InMemoryDb,
  acquireConfigLease,
  alertClaimDocId,
  alertOutboxDocId,
  cleanupLegacyConfigAlertOutbox,
  createCloudMainHandler,
  createMockExternalPorts,
  drainAlertOutbox,
  listOpenDeadLetters,
  mergeSystemConfig,
  readMaskedCloudAlertWebhook,
  recordCronWatchdogStatus,
  releaseConfigLease,
  renewConfigLease,
  replayOrClearAlertOutboxDeadLetter,
  resolveCloudAlertWebhookUrl,
  restoreLegacyConfigAlertOutboxSnapshot,
  saveCloudAlertWebhookConfig,
  sendOperatorAlert,
  type SystemHealthReport,
} from "../index.ts";
import { T0, TEST_SECRET, createHarness, makeMockWxCloud } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

async function startLoopbackWebhookServer(): Promise<{
  url: string;
  requests: Array<{ method: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ method: string; body: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {}
      requests.push({ method: req.method ?? "", body: parsed });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/webhook/p0`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("P0-1.1: cloudbaserc.prod.json sets wxtz-api timeout >= 120", () => {
  const rcPath = path.join(ROOT, "cloudbaserc.prod.json");
  const rc = JSON.parse(fs.readFileSync(rcPath, "utf8")) as {
    functions: Array<{ name: string; timeout?: number }>;
  };
  const fn = rc.functions.find((f) => f.name === "wxtz-api");
  assert.ok(fn, "wxtz-api function entry must exist in cloudbaserc.prod.json");
  assert.ok(typeof fn.timeout === "number" && fn.timeout >= 120, `expected timeout >= 120, got ${String(fn.timeout)}`);
});

test("P0-1.2: verified SCF timer throws on { ok: false } or watchdog subtask errors while forged/unknown timer returns structured error", async () => {
  const db = new InMemoryDb();
  let wxCtx: { TRIGGER_SRC?: string; SOURCE?: string } = {};
  const baseFindWhere = db.findWhere.bind(db);
  let failOnOffers = false;
  let failAllFindWhere = false;
  db.findWhere = (async (col: any, filter: any, refine: any, opts: any) => {
    if (failAllFindWhere) throw new Error("SIMULATED_DB_OUTAGE_ON_TIMER");
    if (failOnOffers && col === COLLECTIONS.DISPATCH_OFFERS) {
      throw new Error("SIMULATED_OFFERS_SUBTASK_BOOM");
    }
    return baseFindWhere(col, filter, refine, opts);
  }) as typeof db.findWhere;

  const handler = createCloudMainHandler({
    wxCloud: makeMockWxCloud(db, () => wxCtx),
    ports: createMockExternalPorts(),
    env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "prod", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
  });

  // Forged / unverified timer in prod must NOT throw; returns FORBIDDEN
  wxCtx = {};
  const forged = await handler({ Type: "Timer", TriggerName: "dailySettle0200" });
  assert.equal(forged.ok, false);
  if (!forged.ok) assert.equal(forged.code, ERROR_CODES.FORBIDDEN);

  // Unknown timer trigger must NOT throw; returns NOT_FOUND
  wxCtx = { TRIGGER_SRC: "timer" };
  const unknown = await handler({ Type: "Timer", TriggerName: "nonExistentTrigger" });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.code, ERROR_CODES.NOT_FOUND);

  // Verified timer returning { ok: false } (db outage) must throw [CRON_FAILED]
  failAllFindWhere = true;
  await assert.rejects(
    () => handler({ Type: "Timer", TriggerName: "dailySettle0200" }),
    (err: unknown) => err instanceof Error && err.message.includes("[CRON_FAILED] cron.dailySettleAndReconcile"),
  );
  failAllFindWhere = false;

  // Verified watchdog timer with subtask errors must throw [CRON_FAILED]
  failOnOffers = true;
  await assert.rejects(
    () => handler({ Type: "Timer", TriggerName: "fiveMinWatchdog" }),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes("[CRON_FAILED] cron.fiveMinuteWatchdog") &&
      err.message.includes("SIMULATED_OFFERS_SUBTASK_BOOM"),
  );
  failOnOffers = false;

  // Router emits structured error log when AppError is thrown under timer invocationSource
  const h = createHarness();
  const logged: string[] = [];
  const origErr = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const badTimer = await h.call("cron.dispatchTick", { maxWaitingPerTick: 999_999 }, { invocationSource: "timer" });
    assert.equal(badTimer.ok, false);
    assert.ok(
      logged.some((line) => line.includes('"source":"timer"') && line.includes('"code":"VALIDATION_ERROR"')),
      `expected structured timer AppError log, got: ${logged.join(" | ")}`,
    );
  } finally {
    console.error = origErr;
  }
});

test("P0-1.3: cronJob_* writes running pre-marker, records failed + alert + webhook on error, watchdog catches up missed/failed jobs and alerts on exhaustion", async () => {
  const webhook = await startLoopbackWebhookServer();
  const prevWh = process.env.WXTZ_ALERT_WEBHOOK_URL;
  const prevPhone = process.env.WXTZ_ALERT_PHONE;
  process.env.WXTZ_ALERT_WEBHOOK_URL = webhook.url;
  process.env.WXTZ_ALERT_PHONE = "13800138111";

  try {
    // 1. Pre-write running marker verified via db spy + guard against admin.setConfig overwrite
    const h = createHarness();
    const forbidden = await h.adminErr("admin.setConfig", { key: "cronJob_dailySettleAndReconcile", value: { status: "succeeded" } });
    assert.equal(forbidden.code, ERROR_CODES.FORBIDDEN);

    let sawRunningDuringBody = false;
    const origFindWhere = h.db.findWhere.bind(h.db);
    let injectSettleError = false;
    h.db.findWhere = (async (col: any, filter: any, refine: any, opts: any) => {
      if (col === COLLECTIONS.ORDER_PACKAGES) {
        const ledger = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dailySettleAndReconcile");
        if (ledger?.value?.status === "running") sawRunningDuringBody = true;
        if (injectSettleError) throw new Error("SETTLE_STAGE_TIMEOUT_SIM");
      }
      return origFindWhere(col, filter, refine, opts);
    }) as typeof h.db.findWhere;

    const cst0230 = Date.parse("2026-12-14T02:30:00+08:00");
    const ymd = formatCstCompactYmd(cst0230);
    assert.equal(ymd, "20261214");

    // Trigger failure on first attempt
    injectSettleError = true;
    const failRes = await h.call("cron.dailySettleAndReconcile", {}, { invocationSource: "timer", nowUtcMs: cst0230 });
    injectSettleError = false;
    assert.equal(failRes.ok, false);
    assert.equal(sawRunningDuringBody, true, "cronJob_dailySettleAndReconcile must be written with status='running' before executing body");

    const failedDoc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dailySettleAndReconcile");
    assert.equal(failedDoc?.value?.status, "failed");
    assert.equal(failedDoc?.value?.periodKey, ymd);
    assert.equal(failedDoc?.value?.attempts, 1);
    assert.match(String(failedDoc?.value?.lastError), /SETTLE_STAGE_TIMEOUT_SIM/);

    const failAlert = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`alert_cron_fail_dailySettleAndReconcile_${ymd}`));
    assert.ok(failAlert, "expected cron_job_failed system alert");
    assert.equal(failAlert.scene, "cron_job_failed");
    assert.ok(webhook.requests.some((r) => r.body.event === "cron_job_failed" && String(r.body.title).includes("dailySettleAndReconcile")));

    // Health check escalates ledgerReconcile to yellow when attempts < 3
    const hcYellow = await h.admin<SystemHealthReport>("admin.systemHealthCheck", {}, cst0230 + MINUTE_MS);
    assert.equal(hcYellow.checks.ledgerReconcile.status, "yellow");
    assert.equal(hcYellow.checks.ledgerReconcile.metrics.cronJobStatus, "failed");
    assert.equal(hcYellow.checks.ledgerReconcile.metrics.cronJobAttempts, 1);

    // Watchdog within 5-minute backoff skips retry
    const wdBackoff = await h.cron("cron.fiveMinuteWatchdog", {}, cst0230 + 2 * MINUTE_MS);
    assert.deepEqual(wdBackoff.scheduledCronCatchup.skippedBackoff, ["dailySettleAndReconcile"]);
    assert.deepEqual(wdBackoff.scheduledCronCatchup.caughtUp, []);

    // Watchdog after 5-minute backoff catches up and succeeds
    const wdCatchup = await h.cron("cron.fiveMinuteWatchdog", {}, cst0230 + 6 * MINUTE_MS);
    assert.ok(wdCatchup.scheduledCronCatchup.caughtUp.includes("dailySettleAndReconcile"));
    const recoveredDoc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dailySettleAndReconcile");
    assert.equal(recoveredDoc?.value?.status, "succeeded");
    assert.equal(recoveredDoc?.value?.lastSucceededPeriodKey, ymd);
    assert.equal(recoveredDoc?.value?.attempts, 2);

    // 2. Prod missed-schedule catch-up for all 3 jobs (Monday 09:20 CST)
    const hProd = createHarness({ extra: { envStage: "prod" } });
    const mon0920 = Date.parse("2026-12-14T09:20:00+08:00");
    const wdProd = await hProd.cron("cron.fiveMinuteWatchdog", {}, mon0920);
    assert.deepEqual(
      [...wdProd.scheduledCronCatchup.caughtUp].sort(),
      ["dailyDueAndStockAlert", "dailySettleAndReconcile", "weeklyGovernance"],
    );
    const wdProdAgain = await hProd.cron("cron.fiveMinuteWatchdog", {}, mon0920 + 5 * MINUTE_MS);
    assert.deepEqual(wdProdAgain.scheduledCronCatchup.caughtUp, []);

    // 3. Exhausted job (attempts >= 3) emits cron_job_exhausted alert + webhook + SMS and escalates health to red
    const exSeedHolder = `seed_ex_${cst0230}`;
    await acquireConfigLease(h.db, {
      key: "cronJob_dailySettleAndReconcile",
      holderId: exSeedHolder,
      ttlMs: 3 * MINUTE_MS,
      nowUtcMs: cst0230,
      buildDoc: (_prev, { holderId, expiresAt }) => ({
        _id: "cronJob_dailySettleAndReconcile",
        jobKey: "dailySettleAndReconcile",
        periodKey: ymd,
        status: "running",
        holderId,
        leaseExpiresAt: expiresAt,
        startedAt: cst0230,
        value: { jobKey: "dailySettleAndReconcile", periodKey: ymd, status: "running", holderId, leaseExpiresAt: expiresAt, startedAt: cst0230 },
        updatedBy: "system_cron",
        updatedAt: cst0230,
      }),
    });
    await releaseConfigLease(h.db, {
      key: "cronJob_dailySettleAndReconcile",
      holderId: exSeedHolder,
      nowUtcMs: cst0230,
      buildDoc: () => ({
        _id: "cronJob_dailySettleAndReconcile",
        jobKey: "dailySettleAndReconcile",
        periodKey: ymd,
        status: "failed",
        startedAt: cst0230,
        failedAt: cst0230,
        attempts: 3,
        lastError: "PERSISTENT_DB_ERROR",
        holderId: null,
        leaseExpiresAt: 0,
        value: {
          jobKey: "dailySettleAndReconcile",
          periodKey: ymd,
          status: "failed",
          startedAt: cst0230,
          failedAt: cst0230,
          attempts: 3,
          lastError: "PERSISTENT_DB_ERROR",
          holderId: null,
          leaseExpiresAt: 0,
        },
        updatedBy: "system_cron",
        updatedAt: cst0230,
      }),
    });
    const hcRed = await h.admin<SystemHealthReport>("admin.systemHealthCheck", {}, cst0230 + 10 * MINUTE_MS);
    assert.equal(hcRed.checks.ledgerReconcile.status, "red");
    assert.equal(hcRed.healthy, false);

    const wdExhausted = await h.cron("cron.fiveMinuteWatchdog", {}, cst0230 + 10 * MINUTE_MS);
    assert.deepEqual(wdExhausted.scheduledCronCatchup.exhausted, ["dailySettleAndReconcile"]);
    const exAlert = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`alert_cron_exhausted_dailySettleAndReconcile_${ymd}`));
    assert.ok(exAlert);
    assert.equal(exAlert.scene, "cron_job_exhausted");
    assert.ok(webhook.requests.some((r) => r.body.event === "cron_job_exhausted"));
    assert.ok(
      h.ports.logs.notifications.some((n) => n.type === "sms" && n.templateCode === "SMS_CRON_JOB_EXHAUSTED"),
      "expected SMS_CRON_JOB_EXHAUSTED urgent SMS",
    );
  } finally {
    if (prevWh === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL;
    else process.env.WXTZ_ALERT_WEBHOOK_URL = prevWh;
    if (prevPhone === undefined) delete process.env.WXTZ_ALERT_PHONE;
    else process.env.WXTZ_ALERT_PHONE = prevPhone;
    await webhook.close();
  }
});

test("P0-2.1: never_seen workstation heartbeat in prod and with active device session reports yellow (<30m), red (>30m), and alerts once via watchdog", async () => {
  const webhook = await startLoopbackWebhookServer();
  const prevWh = process.env.WXTZ_ALERT_WEBHOOK_URL;
  const prevPhone = process.env.WXTZ_ALERT_PHONE;
  process.env.WXTZ_ALERT_WEBHOOK_URL = webhook.url;
  process.env.WXTZ_ALERT_PHONE = "13800138222";

  try {
    // Case A: envStage === "prod" without any device session
    const hProd = createHarness({ extra: { envStage: "prod" } });
    const tStart = Date.parse("2026-12-14T01:00:00+08:00");

    const rInit = await hProd.admin<SystemHealthReport>("admin.systemHealthCheck", {}, tStart);
    assert.equal(rInit.checks.workstationHeartbeat.status, "yellow");
    assert.equal(rInit.checks.workstationHeartbeat.metrics.state, "never_seen");

    // First watchdog tick records neverSeenSinceAt without alerting
    const wd1 = await hProd.cron("cron.fiveMinuteWatchdog", {}, tStart);
    assert.deepEqual(wd1.workstationHeartbeat, { checked: true, stale: false, neverSeen: true, alerted: false });
    assert.equal(webhook.requests.length, 0);

    // At +20m: still yellow, still no alert
    const r20 = await hProd.admin<SystemHealthReport>("admin.systemHealthCheck", {}, tStart + 20 * MINUTE_MS);
    assert.equal(r20.checks.workstationHeartbeat.status, "yellow");
    assert.equal(r20.checks.workstationHeartbeat.metrics.firstExpectedAt, tStart);
    const wd20 = await hProd.cron("cron.fiveMinuteWatchdog", {}, tStart + 20 * MINUTE_MS);
    assert.deepEqual(wd20.workstationHeartbeat, { checked: true, stale: false, neverSeen: true, alerted: false });

    // At +35m: health check reports red never_seen_stale, watchdog alerts once (SMS + Webhook)
    const r35 = await hProd.admin<SystemHealthReport>("admin.systemHealthCheck", {}, tStart + 35 * MINUTE_MS);
    assert.equal(r35.checks.workstationHeartbeat.status, "red");
    assert.equal(r35.checks.workstationHeartbeat.metrics.state, "never_seen_stale");
    assert.equal(r35.checks.workstationHeartbeat.metrics.firstExpectedAt, tStart);

    const wd35 = await hProd.cron("cron.fiveMinuteWatchdog", {}, tStart + 35 * MINUTE_MS);
    assert.deepEqual(wd35.workstationHeartbeat, {
      checked: true,
      stale: true,
      neverSeen: true,
      alerted: true,
      smsSent: true,
      webhookSent: true,
    });
    const alertDoc = await hProd.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`alert_ws_never_seen_${tStart}`));
    assert.ok(alertDoc);
    assert.equal(webhook.requests.length, 1);
    assert.equal(webhook.requests[0]?.body.event, "heartbeat_never_seen");
    assert.equal(webhook.requests[0]?.body.title, "无限天真 · 发件工作站首次接入超时未上报心跳");
    assert.equal(
      hProd.ports.logs.notifications.filter((n) => n.type === "sms" && n.templateCode === "SMS_WORKSTATION_OFFLINE").length,
      1,
    );

    // At +40m: deduplicated, no duplicate SMS or Webhook
    const wd40 = await hProd.cron("cron.fiveMinuteWatchdog", {}, tStart + 40 * MINUTE_MS);
    assert.equal(wd40.workstationHeartbeat.alerted, false);
    assert.equal(wd40.workstationHeartbeat.deduped, true);
    assert.equal(webhook.requests.length, 1);

    // Case B: local envStage with active admin_device_session:*
    const hDev = createHarness();
    await hDev.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
      _id: "admin_device_session:dev_ws_01",
      kind: "admin_device_session",
      value: {
        sub: "usr_admin",
        tokenHash: "hash_1",
        deviceLabel: "mac-workstation",
        deviceType: "win11_helper",
        expiresAt: T0 + 30 * DAY_MS,
        revoked: false,
        createdAt: T0,
        lastRefreshedAt: T0,
      },
      updatedAt: T0,
    });
    const rDevBefore = await hDev.admin<SystemHealthReport>("admin.systemHealthCheck", {}, T0 + 10 * MINUTE_MS);
    assert.equal(rDevBefore.checks.workstationHeartbeat.status, "yellow");
    assert.equal(rDevBefore.checks.workstationHeartbeat.metrics.state, "never_seen");
    assert.equal(rDevBefore.checks.workstationHeartbeat.metrics.firstExpectedAt, T0);

    const rDevAfter = await hDev.admin<SystemHealthReport>("admin.systemHealthCheck", {}, T0 + 35 * MINUTE_MS);
    assert.equal(rDevAfter.checks.workstationHeartbeat.status, "red");
    assert.equal(rDevAfter.checks.workstationHeartbeat.metrics.state, "never_seen_stale");
  } finally {
    if (prevWh === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL;
    else process.env.WXTZ_ALERT_WEBHOOK_URL = prevWh;
    if (prevPhone === undefined) delete process.env.WXTZ_ALERT_PHONE;
    else process.env.WXTZ_ALERT_PHONE = prevPhone;
    await webhook.close();
  }
});

test("P0-2.2: alertWebhook cleared in DB falls back to WXTZ_ALERT_WEBHOOK_URL env while enabled=false disables delivery", async () => {
  const db = new InMemoryDb();
  const prevEnv = process.env.WXTZ_ALERT_WEBHOOK_URL;
  const envUrl = "https://open.feishu.cn/open-apis/bot/v2/hook/env-fallback-token-999";
  process.env.WXTZ_ALERT_WEBHOOK_URL = envUrl;

  try {
    // DB url saved then cleared ({ url: "" }) -> falls back to env URL
    await saveCloudAlertWebhookConfig(db, { url: "https://open.feishu.cn/open-apis/bot/v2/hook/db-token-111", enabled: true }, T0, "adm");
    assert.equal(await resolveCloudAlertWebhookUrl(db), "https://open.feishu.cn/open-apis/bot/v2/hook/db-token-111");

    const clearedView = await saveCloudAlertWebhookConfig(db, { url: "" }, T0 + 1000, "adm");
    assert.equal(clearedView.enabled, true);
    assert.equal(clearedView.hasUrl, true);
    assert.equal(clearedView.source, "env");
    assert.equal(await resolveCloudAlertWebhookUrl(db), envUrl);

    // Explicitly disabled in DB (enabled: false) -> resolve returns "", masked reports enabled: false & source: "env"
    const disabledView = await saveCloudAlertWebhookConfig(db, { enabled: false }, T0 + 2000, "adm");
    assert.equal(disabledView.enabled, false);
    assert.equal(disabledView.hasUrl, true);
    assert.equal(disabledView.source, "env");
    assert.equal(await resolveCloudAlertWebhookUrl(db), "");

    const maskedAgain = await readMaskedCloudAlertWebhook(db);
    assert.deepEqual(maskedAgain, disabledView);

    // Without env URL and disabled in DB -> source: "none", hasUrl: false, enabled: false
    delete process.env.WXTZ_ALERT_WEBHOOK_URL;
    const noEnvDisabled = await readMaskedCloudAlertWebhook(db);
    assert.equal(noEnvDisabled.enabled, false);
    assert.equal(noEnvDisabled.hasUrl, false);
    assert.equal(noEnvDisabled.source, "none");
    assert.equal(await resolveCloudAlertWebhookUrl(db), "");
  } finally {
    if (prevEnv === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL;
    else process.env.WXTZ_ALERT_WEBHOOK_URL = prevEnv;
  }
});

test("P0-2.3: scripts/doctor.mjs evaluateProdAlertWebhookReadiness detects cloud enabled=false or hasUrl=false despite valid local env", async () => {
  const doctorUrl = pathToFileURL(path.join(ROOT, "scripts/doctor.mjs")).href;
  const { evaluateProdAlertWebhookReadiness } = (await import(doctorUrl)) as {
    evaluateProdAlertWebhookReadiness: (args: {
      env?: Record<string, string | undefined>;
      wsConfigs?: Array<Record<string, unknown>>;
      cloudAlertWebhook?: { enabled?: boolean; hasUrl?: boolean; source?: string } | null;
    }) => { ok: boolean; detail: string };
  };

  const validEnv = { WXTZ_ALERT_WEBHOOK_URL: "https://open.feishu.cn/open-apis/bot/v2/hook/prod-valid-hook" };

  // Live cloud enabled: false must FAIL even with valid env
  const cloudOff = evaluateProdAlertWebhookReadiness({
    env: validEnv,
    wsConfigs: [],
    cloudAlertWebhook: { enabled: false, hasUrl: true, source: "db" },
  });
  assert.equal(cloudOff.ok, false);
  assert.match(cloudOff.detail, /云端 alertWebhook 已被关闭/);

  // Live cloud hasUrl: false must FAIL even with valid env
  const cloudNoUrl = evaluateProdAlertWebhookReadiness({
    env: validEnv,
    wsConfigs: [],
    cloudAlertWebhook: { enabled: true, hasUrl: false, source: "none" },
  });
  assert.equal(cloudNoUrl.ok, false);
  assert.match(cloudNoUrl.detail, /未配置有效地址/);

  // Cached wsConfigs.cloudSettings.alertWebhook disabled must FAIL when live cloud not fetched
  const cachedCloudOff = evaluateProdAlertWebhookReadiness({
    env: validEnv,
    wsConfigs: [{ cloudSettings: { alertWebhook: { enabled: false, hasUrl: true, source: "env" } } }],
    cloudAlertWebhook: null,
  });
  assert.equal(cachedCloudOff.ok, false);
  assert.match(cachedCloudOff.detail, /source=env/);

  // Live cloud enabled: true && hasUrl: true requires local workstation webhook URL too (M7-04)
  const cloudOnlyNoLocal = evaluateProdAlertWebhookReadiness({
    env: {},
    wsConfigs: [],
    cloudAlertWebhook: { enabled: true, hasUrl: true, source: "db" },
  });
  assert.equal(cloudOnlyNoLocal.ok, false);
  assert.match(cloudOnlyNoLocal.detail, /本机工作站未配置 alertWebhookUrl/);

  const cloudOk = evaluateProdAlertWebhookReadiness({
    env: validEnv,
    wsConfigs: [],
    cloudAlertWebhook: { enabled: true, hasUrl: true, source: "db" },
  });
  assert.equal(cloudOk.ok, true);
  assert.match(cloudOk.detail, /云端告警通道已生效/);

  // Local workstation disabled overrides cloud enabled
  const localDisabled = evaluateProdAlertWebhookReadiness({
    env: validEnv,
    wsConfigs: [{ config: { alertWebhookEnabled: false } }],
    cloudAlertWebhook: { enabled: true, hasUrl: true, source: "db" },
  });
  assert.equal(localDisabled.ok, false);

  // Fallback to strict HTTPS check when no cloud info is present
  const envOk = evaluateProdAlertWebhookReadiness({ env: validEnv, wsConfigs: [], cloudAlertWebhook: null });
  assert.equal(envOk.ok, true);

  const envLocalhost = evaluateProdAlertWebhookReadiness({
    env: { WXTZ_ALERT_WEBHOOK_URL: "https://127.0.0.1/hook" },
    wsConfigs: [],
    cloudAlertWebhook: null,
  });
  assert.equal(envLocalhost.ok, false);
});

test("P0-3.1: runTrackedCronJob serializes concurrent invocations via CAS lease, ignores CAS_CONFLICT in catchup, reclaims expired lease, and fences stale holder", async () => {
  const h = createHarness({ extra: { envStage: "prod" } });
  const cst0230 = Date.parse("2026-12-14T02:30:00+08:00");
  const ymd = formatCstCompactYmd(cst0230);

  let bodyRuns = 0;
  let holdFirstBody = true;
  let notifyEnteredBody!: () => void;
  let releaseFirstBody!: () => void;
  const enteredBodyPromise = new Promise<void>((r) => { notifyEnteredBody = r; });
  const holdPromise = new Promise<void>((r) => { releaseFirstBody = r; });

  const origFindWhere = h.db.findWhere.bind(h.db);
  h.db.findWhere = (async (col: any, filter: any, refine: any, opts: any) => {
    if (col === COLLECTIONS.ORDER_PACKAGES && filter?.status === "signed") {
      bodyRuns += 1;
      if (holdFirstBody) {
        holdFirstBody = false;
        notifyEnteredBody();
        await holdPromise;
      }
    }
    return origFindWhere(col, filter, refine, opts);
  }) as typeof h.db.findWhere;

  // Launch first invocation and wait until it holds the active lease inside fn()
  const p1 = h.call("cron.dailySettleAndReconcile", {}, { invocationSource: "timer", nowUtcMs: cst0230 });
  await enteredBodyPromise;

  const activeLeaseDoc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dailySettleAndReconcile");
  assert.equal(activeLeaseDoc?.value?.status, "running");
  assert.ok(typeof activeLeaseDoc?.value?.holderId === "string" && activeLeaseDoc.value.holderId.length > 0);
  assert.equal(activeLeaseDoc?.value?.leaseExpiresAt, cst0230 + 3 * MINUTE_MS);

  // Concurrent second invocation must fail fast with CAS_CONFLICT before executing fn()
  const p2 = await h.call("cron.dailySettleAndReconcile", {}, { invocationSource: "timer", nowUtcMs: cst0230 + 10_000 });
  assert.equal(p2.ok, false);
  if (!p2.ok) assert.equal(p2.code, ERROR_CODES.CAS_CONFLICT);
  assert.equal(bodyRuns, 1, "concurrent invocation must not execute job body");

  // Watchdog scheduledCronCatchup skips active lease cleanly without error
  const wdDuringActive = await h.cron("cron.fiveMinuteWatchdog", {}, cst0230 + 30_000);
  assert.equal(wdDuringActive.scheduledCronCatchup.failed, undefined);
  assert.ok(!wdDuringActive.scheduledCronCatchup.caughtUp.includes("dailySettleAndReconcile"));

  // Finish first invocation -> lease cleared and status succeeded
  releaseFirstBody();
  const r1 = await p1;
  assert.equal(r1.ok, true);
  const doneDoc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dailySettleAndReconcile");
  assert.equal(doneDoc?.value?.status, "succeeded");
  assert.equal(doneDoc?.value?.holderId, null);
  assert.equal(doneDoc?.value?.leaseExpiresAt, 0);

  // Verify scheduledCronCatchup ignores CAS_CONFLICT when it races into runTrackedCronJob against an active lease from a prior period
  const hRace = createHarness({ extra: { envStage: "prod" } });
  const prevYmd = formatCstCompactYmd(cst0230 - DAY_MS);
  await acquireConfigLease(hRace.db, {
    key: "cronJob_dailySettleAndReconcile",
    holderId: "lease_other_instance",
    ttlMs: 3 * MINUTE_MS,
    nowUtcMs: cst0230 - MINUTE_MS,
    buildDoc: (_prev, { holderId, expiresAt }) => ({
      _id: "cronJob_dailySettleAndReconcile",
      jobKey: "dailySettleAndReconcile",
      periodKey: prevYmd,
      status: "running",
      holderId,
      leaseExpiresAt: expiresAt,
      startedAt: cst0230 - MINUTE_MS,
      attempts: 1,
      lastError: null,
      value: {
        jobKey: "dailySettleAndReconcile",
        periodKey: prevYmd,
        status: "running",
        holderId,
        leaseExpiresAt: expiresAt,
        startedAt: cst0230 - MINUTE_MS,
        attempts: 1,
        lastError: null,
      },
      updatedBy: "system_cron",
      updatedAt: cst0230 - MINUTE_MS,
    }),
  });
  const wdRace = await hRace.cron("cron.fiveMinuteWatchdog", {}, cst0230);
  assert.equal(wdRace.scheduledCronCatchup.failed, undefined);
  assert.ok(!wdRace.scheduledCronCatchup.caughtUp.includes("dailySettleAndReconcile"));

  // Expired lease (> 3m) can be reclaimed, and stale holder completion is fenced out
  let notifySlowEntered!: () => void;
  let releaseSlow!: () => void;
  const slowEnteredPromise = new Promise<void>((r) => { notifySlowEntered = r; });
  const slowHoldPromise = new Promise<void>((r) => { releaseSlow = r; });
  let pauseNextSlow = true;
  h.db.findWhere = (async (col: any, filter: any, refine: any, opts: any) => {
    if (col === COLLECTIONS.ORDER_PACKAGES && filter?.status === "signed" && pauseNextSlow) {
      pauseNextSlow = false;
      notifySlowEntered();
      await slowHoldPromise;
    }
    return origFindWhere(col, filter, refine, opts);
  }) as typeof h.db.findWhere;

  const tSlow = cst0230 + 10 * MINUTE_MS;
  const tReclaim = tSlow + 4 * MINUTE_MS;
  const pSlow = h.call("cron.dailySettleAndReconcile", {}, { invocationSource: "timer", nowUtcMs: tSlow });
  await slowEnteredPromise;

  // At tSlow + 4m, lease expired -> reclaimer succeeds
  const reclaimRes = await h.call("cron.dailySettleAndReconcile", {}, { invocationSource: "timer", nowUtcMs: tReclaim });
  assert.equal(reclaimRes.ok, true);
  const reclaimedDoc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dailySettleAndReconcile");
  assert.equal(reclaimedDoc?.value?.status, "succeeded");
  assert.equal(reclaimedDoc?.value?.startedAt, tReclaim);
  assert.equal(reclaimedDoc?.value?.periodKey, ymd);

  // Release stale slow holder -> fenced finalize must NOT clobber reclaimer's succeeded doc
  releaseSlow();
  await pSlow;
  const afterStaleDoc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dailySettleAndReconcile");
  assert.equal(afterStaleDoc?.value?.status, "succeeded");
  assert.equal(afterStaleDoc?.value?.startedAt, tReclaim);
  assert.equal(afterStaleDoc?.value?.holderId, null);
});

test("P0-3.2: daily reconcile/due webhook 502 persists pending outbox and fiveMinuteWatchdog retries, delivers, resolves DLQ, and deduplicates", async () => {
  let responseStatus = 502;
  const requests: Array<{ status: number; body: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {}
      requests.push({ status: responseStatus, body: parsed });
      res.writeHead(responseStatus, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(responseStatus === 200 ? { ok: true } : { error: "bad_gateway" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  const webhookUrl = `http://127.0.0.1:${addr.port}/webhook/outbox`;

  const prevWh = process.env.WXTZ_ALERT_WEBHOOK_URL;
  process.env.WXTZ_ALERT_WEBHOOK_URL = webhookUrl;

  try {
    const h = createHarness({ db: new InMemoryDb({ worldInvariantOptions: { skipLedgerReplay: true } }) });
    const cst0900 = Date.parse("2026-12-14T09:00:00+08:00");
    const ymd = formatCstCompactYmd(cst0900);

    // Seed ledger mismatch so dailySettleAndReconcile triggers dailyReconcileWebhook_<ymd>
    await h.db.put<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, {
      _id: asWeaverAccountId("acc_usr_mismatch_outbox"),
      userId: asUserId("usr_mismatch_outbox"),
      yarnPoolBalanceFen: asFen(5000),
      payableBalanceFen: asNonNegativeFen(0),
      depositFen: asNonNegativeFen(0),
      version: 1,
      updatedAt: cst0900 - MINUTE_MS,
    });

    // Seed paid order exceeding tax alert threshold (8,000,000 fen) so dailyDueAndStockAlert triggers dailyDueWebhook_<ymd>
    await h.db.insert(COLLECTIONS.ORDERS, {
      _id: asOrderId("ord_tax_redline_outbox"),
      channel: "mp_wechat",
      buyerUserId: asUserId("usr_buyer_1"),
      legalEntityId: "sole_prop",
      skuCode: asSkuCode("SKU_TEST"),
      qty: 1,
      totalPaidFen: asNonNegativeFen(8_500_000),
      buyerShipFeeFen: asNonNegativeFen(0),
      status: "paid",
      paidAt: cst0900 - MINUTE_MS,
      createdAt: cst0900 - MINUTE_MS,
      updatedAt: cst0900 - MINUTE_MS,
    });

    // 1. Both daily jobs succeed (do NOT throw on webhook 502) and persist pending outbox docs
    const settleRes = await h.callOk("cron.dailySettleAndReconcile", {}, { invocationSource: "timer", nowUtcMs: cst0900 });
    assert.equal(settleRes.mismatches.length, 1);
    assert.equal(settleRes.alertWebhookSent, undefined);

    const dueRes = await h.callOk("cron.dailyDueAndStockAlert", {}, { invocationSource: "timer", nowUtcMs: cst0900 });
    assert.equal(dueRes.taxAlertTriggered, true);
    assert.equal(dueRes.alertWebhookSent, undefined);

    const recKey = `dailyReconcileWebhook_${ymd}`;
    const dueKey = `dailyDueWebhook_${ymd}`;
    assert.equal(await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, recKey), null, "new outbox writes must not create CONFIG docs");
    assert.equal(await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, dueKey), null, "new outbox writes must not create CONFIG docs");
    const recDoc1 = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(recKey));
    const dueDoc1 = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(dueKey));
    assert.equal(recDoc1?.status, "queued");
    assert.equal(recDoc1?.scene, ALERT_OUTBOX_SCENE);
    assert.equal(recDoc1?.payload?.sent, false);
    assert.equal(recDoc1?.payload?.pending, true);
    assert.equal(recDoc1?.payload?.attempts, 1);
    assert.equal(recDoc1?.payload?.legacyConfigKey, recKey);
    assert.equal(dueDoc1?.status, "queued");
    assert.equal(dueDoc1?.scene, ALERT_OUTBOX_SCENE);
    assert.equal(dueDoc1?.payload?.sent, false);
    assert.equal(dueDoc1?.payload?.pending, true);
    assert.equal(dueDoc1?.payload?.attempts, 1);
    assert.equal(dueDoc1?.payload?.legacyConfigKey, dueKey);

    // 2. Two failing watchdog ticks push attempts to 3 and record open DLQ entries
    const wdFail1 = await h.cron("cron.fiveMinuteWatchdog", {}, cst0900 + 5 * MINUTE_MS);
    assert.equal(wdFail1.pendingAlertWebhooks.retriedCount, 2);
    assert.equal(wdFail1.pendingAlertWebhooks.deliveredCount, 0);
    assert.equal(wdFail1.pendingAlertWebhooks.stillPendingCount, 2);

    const wdFail2 = await h.cron("cron.fiveMinuteWatchdog", {}, cst0900 + 10 * MINUTE_MS);
    assert.equal(wdFail2.pendingAlertWebhooks.retriedCount, 2);
    assert.equal(wdFail2.pendingAlertWebhooks.stillPendingCount, 2);
    const openDlqsBefore = await listOpenDeadLetters(h.db, 20);
    assert.ok(openDlqsBefore.some((d) => d.id === `dlq_${recKey}`));
    assert.ok(openDlqsBefore.some((d) => d.id === `dlq_${dueKey}`));

    // 3. Webhook recovers to 200 -> next watchdog tick delivers both, flips sent=true/pending=false, and resolves DLQ
    responseStatus = 200;
    const wdRecover = await h.cron("cron.fiveMinuteWatchdog", {}, cst0900 + 15 * MINUTE_MS);
    assert.equal(wdRecover.pendingAlertWebhooks.retriedCount, 2);
    assert.equal(wdRecover.pendingAlertWebhooks.deliveredCount, 2);
    assert.equal(wdRecover.pendingAlertWebhooks.stillPendingCount, 0);

    const recDoc2 = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(recKey));
    const dueDoc2 = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(dueKey));
    assert.equal(recDoc2?.status, "sent");
    assert.equal(recDoc2?.payload?.sent, true);
    assert.equal(recDoc2?.payload?.pending, false);
    assert.equal(recDoc2?.payload?.lastError, null);
    assert.equal(dueDoc2?.status, "sent");
    assert.equal(dueDoc2?.payload?.sent, true);
    assert.equal(dueDoc2?.payload?.pending, false);
    assert.equal(dueDoc2?.payload?.lastError, null);
    assert.equal(await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, recKey), null);
    assert.equal(await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, dueKey), null);

    const openDlqsAfter = await listOpenDeadLetters(h.db, 20);
    assert.equal(openDlqsAfter.filter((d) => d.id === `dlq_${recKey}` || d.id === `dlq_${dueKey}`).length, 0);

    const deliveredDailyEvents = requests.filter((r) => r.status === 200 && (r.body.event === "daily_reconcile_mismatch" || r.body.event === "tax_redline"));
    assert.equal(deliveredDailyEvents.length, 2);
    assert.ok(requests.some((r) => r.status === 200 && r.body.event === "daily_reconcile_mismatch"));
    assert.ok(requests.some((r) => r.status === 200 && r.body.event === "tax_redline"));
    assert.ok(requests.some((r) => r.status === 200 && r.body.event === "cron_job_exhausted"), "unresolved mismatch across 3 catchup retries must also emit cron_job_exhausted");

    // 4. Subsequent watchdog tick deduplicates and sends 0 additional requests
    const countBeforeDedup = requests.filter((r) => r.status === 200).length;
    const wdDedup = await h.cron("cron.fiveMinuteWatchdog", {}, cst0900 + 20 * MINUTE_MS);
    assert.equal(wdDedup.pendingAlertWebhooks.retriedCount, 0);
    assert.equal(wdDedup.pendingAlertWebhooks.deliveredCount, 0);
    assert.equal(requests.filter((r) => r.status === 200).length, countBeforeDedup);
  } finally {
    if (prevWh === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL;
    else process.env.WXTZ_ALERT_WEBHOOK_URL = prevWh;
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("P0-3.3: mergeSystemConfig rejects non-system_cron writes to dailyReconcileWebhook_*, dailyDueWebhook_*, and cronFailWebhook_*", async () => {
  const db = new InMemoryDb();
  const protectedKeys = [
    "dailyReconcileWebhook_20261214",
    "dailyDueWebhook_20261214",
    "cronFailWebhook_dailySettleAndReconcile_20261214",
    "cronExhaustedWebhook_dailySettleAndReconcile_20261214",
  ];
  for (const key of protectedKeys) {
    await assert.rejects(
      () => mergeSystemConfig(db, key, { sent: true }, T0, undefined, "usr_admin"),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
      `expected FORBIDDEN for non-system_cron write to ${key}`,
    );
    await assert.rejects(
      () => mergeSystemConfig(db, key, { sent: true }, T0, undefined, undefined),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
      `expected FORBIDDEN for anonymous write to ${key}`,
    );
    const okDoc = await mergeSystemConfig(db, key, { sent: false, pending: true }, T0, undefined, "system_cron");
    assert.equal(okDoc._id, key);
    assert.equal(okDoc.updatedBy, "system_cron");
  }
});

test("PR-01d: sendOperatorAlert writes new outbox to NOTIFICATIONS (never creating CONFIG), respects sentAttempt and legacy CONFIG dedup", async () => {
  const db = new InMemoryDb();
  const prevFetch = globalThis.fetch;
  const prevSimOnly = process.env.WXTZ_SIM_ONLY;
  process.env.WXTZ_SIM_ONLY = "0";
  let hits = 0;
  let status = 200;
  globalThis.fetch = (async () => {
    hits += 1;
    return new Response(JSON.stringify({ ok: status === 200 }), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    // 1. Unconfigured webhook with outboxConfigKey queues to NOTIFICATIONS only (no new CONFIG doc)
    const noWhKey = "dailyDueWebhook_20261215";
    const noWhRes = await sendOperatorAlert({
      db,
      nowUtcMs: T0,
      dedupKey: noWhKey,
      outboxConfigKey: noWhKey,
      persistOutbox: true,
      outboxExtra: { ymd: "20261215" },
      payload: { kind: "tax_redline", severity: "critical", title: "税务红线", message: "test", ts: T0 },
    });
    assert.equal(noWhRes.queuedForRetry, true);
    assert.equal(await db.get(COLLECTIONS.CONFIG, noWhKey), null);
    const noWhNotif = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(noWhKey));
    assert.equal(noWhNotif?.status, "queued");
    assert.equal(noWhNotif?.payload?.attempts, 1);
    assert.equal(noWhNotif?.payload?.legacyConfigKey, noWhKey);

    // 2. Configure active webhook -> sentAttempt progression on cronFailWebhook_* lives in NOTIFICATIONS only
    await saveCloudAlertWebhookConfig(db, { url: "http://127.0.0.1:19991/hook", enabled: true }, T0);
    const failKey = "cronFailWebhook_dailySettleAndReconcile_20261215";
    const r1 = await sendOperatorAlert({
      db,
      nowUtcMs: T0 + 1000,
      dedupKey: `${failKey}_a1`,
      outboxConfigKey: failKey,
      persistOutbox: true,
      outboxExtra: { sentAttempt: 1, jobKey: "dailySettleAndReconcile" },
      payload: { kind: "cron_job_failed", severity: "critical", title: "失败1", message: "attempt 1", ts: T0 + 1000 },
    });
    assert.equal(r1.sent, true);
    assert.equal(hits, 1);
    assert.equal(await db.get(COLLECTIONS.CONFIG, failKey), null);

    // Repeating sentAttempt=1 is deduped
    const r1Dup = await sendOperatorAlert({
      db,
      nowUtcMs: T0 + 2000,
      dedupKey: `${failKey}_a1_retry`,
      outboxConfigKey: failKey,
      persistOutbox: true,
      outboxExtra: { sentAttempt: 1, jobKey: "dailySettleAndReconcile" },
      payload: { kind: "cron_job_failed", severity: "critical", title: "失败1重发", message: "dup", ts: T0 + 2000 },
    });
    assert.equal(r1Dup.deduped, true);
    assert.equal(hits, 1);

    // Advancing to sentAttempt=2 delivers once
    const r2 = await sendOperatorAlert({
      db,
      nowUtcMs: T0 + 3000,
      dedupKey: `${failKey}_a2`,
      outboxConfigKey: failKey,
      persistOutbox: true,
      outboxExtra: { sentAttempt: 2, jobKey: "dailySettleAndReconcile" },
      payload: { kind: "cron_job_failed", severity: "critical", title: "失败2", message: "attempt 2", ts: T0 + 3000 },
    });
    assert.equal(r2.sent, true);
    assert.equal(hits, 2);
    assert.equal(await db.get(COLLECTIONS.CONFIG, failKey), null);
    const failNotif = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(failKey));
    assert.equal(failNotif?.status, "sent");
    assert.equal(failNotif?.payload?.sentAttempt, 2);

    // 3. Pre-existing legacy CONFIG doc already marked sent=true prevents resending
    const legacySentKey = "dailyReconcileWebhook_20261216";
    await mergeSystemConfig(db, legacySentKey, { alertOutbox: true, sent: true, pending: false, sentAt: T0, channel: "primary" }, T0, undefined, "system_cron");
    const rLegacySent = await sendOperatorAlert({
      db,
      nowUtcMs: T0 + 4000,
      dedupKey: legacySentKey,
      outboxConfigKey: legacySentKey,
      persistOutbox: true,
      payload: { kind: "daily_reconcile_mismatch", severity: "critical", title: "已发旧记录", message: "must not resend", ts: T0 + 4000 },
    });
    assert.equal(rLegacySent.deduped, true);
    assert.equal(rLegacySent.sent, false);
    assert.equal(hits, 2);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSimOnly === undefined) delete process.env.WXTZ_SIM_ONLY;
    else process.env.WXTZ_SIM_ONLY = prevSimOnly;
  }
});

test("PR-01d: retired legacy CONFIG scan skips CONFIG, snapshot-gated cleanup & restore work, DLQ replay, and mid-flight lease recovery", async () => {
  const db = new InMemoryDb();
  const prevFetch = globalThis.fetch;
  const prevSimOnly = process.env.WXTZ_SIM_ONLY;
  process.env.WXTZ_SIM_ONLY = "0";
  let status = 200;
  const sentTitles: string[] = [];
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    if (status === 200) sentTitles.push(body);
    return new Response(JSON.stringify({ ok: status === 200 }), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    await saveCloudAlertWebhookConfig(db, { url: "http://127.0.0.1:19992/hook", enabled: true }, T0);

    // Scenario 1: Legacy CONFIG-only pending record is NOT migrated or sent after migration retirement
    const legacyOnlyKey = "dailyReconcileWebhook_20261217";
    await mergeSystemConfig(db, legacyOnlyKey, {
      alertOutbox: true,
      dedupKey: legacyOnlyKey,
      sent: false,
      pending: true,
      ymd: "20261217",
      kind: "daily_reconcile_mismatch",
      payload: { kind: "daily_reconcile_mismatch", severity: "critical", title: "legacy-only-event", message: "m1", ts: T0 },
      attempts: 2,
      firstFailedAt: T0 - 15 * MINUTE_MS,
      lastAttemptAt: T0 - 5 * MINUTE_MS,
      nextRetryAt: T0,
      lastError: "HTTP 502",
      dlqId: `dlq_${legacyOnlyKey}`,
    }, T0, undefined, "system_cron");

    // Scenario 2a: Dual pending records use NOTIFICATIONS state only (no legacy CONFIG attempt merge)
    const dualKey = "dailyDueWebhook_20261217";
    await mergeSystemConfig(db, dualKey, {
      alertOutbox: true,
      dedupKey: dualKey,
      sent: false,
      pending: true,
      kind: "tax_redline",
      payload: { kind: "tax_redline", severity: "critical", title: "dual-pending-event", message: "m2", ts: T0 },
      attempts: 3,
      firstFailedAt: T0 - 20 * MINUTE_MS,
      lastAttemptAt: T0 - 5 * MINUTE_MS,
      nextRetryAt: T0,
      dlqId: `dlq_${dualKey}`,
    }, T0, undefined, "system_cron");
    await db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
      _id: alertOutboxDocId(dualKey),
      userId: "usr_admin",
      channel: "system_alert",
      scene: ALERT_OUTBOX_SCENE,
      status: "queued",
      payload: {
        eventKey: dualKey,
        dedupKey: dualKey,
        sent: false,
        pending: true,
        kind: "tax_redline",
        payload: { kind: "tax_redline", severity: "critical", title: "dual-pending-event", message: "m2", ts: T0 },
        attempts: 1,
        firstFailedAt: T0 - 10 * MINUTE_MS,
        lastAttemptAt: T0 - 5 * MINUTE_MS,
        nextRetryAt: T0,
        retryClaimedAt: 0,
        dlqId: `dlq_${dualKey}`,
      },
      createdAt: T0 - 10 * MINUTE_MS,
      updatedAt: T0 - 5 * MINUTE_MS,
    });

    // Scenario 2b: Dual where legacy CONFIG is already sent=true while NOTIFICATIONS is still queued -> point-get checkExternalSent settles with 0 sends
    const dualSentCfgKey = "cronExhaustedWebhook_weeklyGovernance_20261214";
    await mergeSystemConfig(db, dualSentCfgKey, {
      alertOutbox: true,
      dedupKey: dualSentCfgKey,
      sent: true,
      pending: false,
      sentAt: T0 - MINUTE_MS,
      channel: "primary",
    }, T0 - MINUTE_MS, undefined, "system_cron");
    await db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
      _id: alertOutboxDocId(dualSentCfgKey),
      userId: "usr_admin",
      channel: "system_alert",
      scene: ALERT_OUTBOX_SCENE,
      status: "queued",
      payload: {
        eventKey: dualSentCfgKey,
        dedupKey: dualSentCfgKey,
        legacyConfigKey: dualSentCfgKey,
        sent: false,
        pending: true,
        kind: "cron_job_exhausted",
        payload: { kind: "cron_job_exhausted", severity: "critical", title: "dual-already-sent-event", message: "must-not-send", ts: T0 },
        attempts: 1,
        firstFailedAt: T0 - 5 * MINUTE_MS,
        nextRetryAt: T0,
      },
      createdAt: T0 - 5 * MINUTE_MS,
      updatedAt: T0 - 5 * MINUTE_MS,
    });

    // Cleanup MUST refuse while legacy CONFIG queue or queued NOTIFICATIONS docs are not drained
    await assert.rejects(
      () => cleanupLegacyConfigAlertOutbox(db, T0),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    );
    const dryBlocked = await cleanupLegacyConfigAlertOutbox(db, T0, { dryRun: true });
    assert.equal(dryBlocked.drained, false);
    assert.deepEqual(dryBlocked.pendingConfigKeys.sort(), [dualKey, legacyOnlyKey].sort());
    assert.equal(dryBlocked.pendingNotificationIds.length, 2);
    assert.ok(await db.get(COLLECTIONS.CONFIG, legacyOnlyKey), "refused cleanup must not delete legacy CONFIG docs");

    // drainAlertOutbox performs ZERO findWhere scans on COLLECTIONS.CONFIG even BEFORE cleanup
    let configFindWhereCalls = 0;
    const origFindWhere = db.findWhere.bind(db);
    db.findWhere = (async (col: any, filter: any, refine: any, opts: any) => {
      if (col === COLLECTIONS.CONFIG) configFindWhereCalls += 1;
      return origFindWhere(col, filter, refine, opts);
    }) as typeof db.findWhere;
    const drained = await drainAlertOutbox(db, T0);
    db.findWhere = origFindWhere;
    assert.equal(configFindWhereCalls, 0, "drainAlertOutbox must not scan COLLECTIONS.CONFIG after migration retirement");
    assert.equal(drained.migratedCount, 0);
    assert.equal(drained.deliveredCount, 1);
    assert.equal(sentTitles.filter((b) => b.includes("legacy-only-event")).length, 0);
    assert.equal(await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(legacyOnlyKey)), null);
    assert.equal(sentTitles.filter((b) => b.includes("dual-pending-event")).length, 1);
    assert.equal(sentTitles.filter((b) => b.includes("dual-already-sent-event")).length, 0);

    const dualNotifDone = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(dualKey));
    assert.equal(dualNotifDone?.status, "sent");
    assert.equal(dualNotifDone?.payload?.attempts, 2, "retired migration does not merge legacy CONFIG attempts=3");
    assert.equal((await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(dualSentCfgKey)))?.status, "sent");

    // forceLegacyScan=true is also a no-op after migration retirement; cleanup still refuses while legacy CONFIG pending=true remains
    configFindWhereCalls = 0;
    db.findWhere = (async (col: any, filter: any, refine: any, opts: any) => {
      if (col === COLLECTIONS.CONFIG) configFindWhereCalls += 1;
      return origFindWhere(col, filter, refine, opts);
    }) as typeof db.findWhere;
    const forced = await drainAlertOutbox(db, T0 + 500, { forceLegacyScan: true });
    db.findWhere = origFindWhere;
    assert.equal(configFindWhereCalls, 0);
    assert.equal(forced.migratedCount, 0);
    const dryStillBlocked = await cleanupLegacyConfigAlertOutbox(db, T0 + 500, { dryRun: true });
    assert.equal(dryStillBlocked.drained, false);
    assert.deepEqual(dryStillBlocked.pendingConfigKeys.sort(), [dualKey, legacyOnlyKey].sort());
    assert.equal(dryStillBlocked.pendingNotificationIds.length, 0);
    await assert.rejects(
      () => cleanupLegacyConfigAlertOutbox(db, T0 + 500),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    );

    // Per HD-D1-02 / HD-D3-04 (pre-launch, no live legacy docs), synthetic legacy pending flags are cleared explicitly before exercising snapshot/delete/restore
    await mergeSystemConfig(db, legacyOnlyKey, { pending: false }, T0 + 1000, undefined, "system_cron");
    await mergeSystemConfig(db, dualKey, { pending: false }, T0 + 1000, undefined, "system_cron");
    const cleaned = await cleanupLegacyConfigAlertOutbox(db, T0 + MINUTE_MS);
    assert.equal(cleaned.drained, true);
    assert.equal(cleaned.deletedKeys.length, 3);
    assert.equal(await db.get(COLLECTIONS.CONFIG, legacyOnlyKey), null);
    assert.equal(await db.get(COLLECTIONS.CONFIG, dualKey), null);
    assert.equal(await db.get(COLLECTIONS.CONFIG, dualSentCfgKey), null);

    const snapDoc = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, cleaned.snapshotId);
    assert.equal(snapDoc?.scene, ALERT_OUTBOX_LEGACY_SNAPSHOT_SCENE);
    assert.equal(snapDoc?.payload?.docCount, 3);
    const stateDoc = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, ALERT_OUTBOX_LEGACY_STATE_DOC_ID);
    assert.equal(stateDoc?.payload?.legacyScanDisabled, true);

    // Snapshot restore recovers archived CONFIG docs cleanly
    const restored = await restoreLegacyConfigAlertOutboxSnapshot(db, cleaned.snapshotId, T0 + 3 * MINUTE_MS);
    assert.equal(restored.restoredKeys.length, 3);
    assert.equal((await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, dualSentCfgKey))?.value?.sent, true);

    // Scenario 5: Restart / mid-flight claim lease & external claim state verification
    const crashRecoverKey = "dailyReconcileWebhook_20261218";
    await db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
      _id: alertOutboxDocId(crashRecoverKey),
      userId: "usr_admin",
      channel: "system_alert",
      scene: ALERT_OUTBOX_SCENE,
      status: "queued",
      payload: {
        eventKey: crashRecoverKey,
        dedupKey: crashRecoverKey,
        sent: false,
        pending: true,
        kind: "daily_reconcile_mismatch",
        payload: { kind: "daily_reconcile_mismatch", severity: "critical", title: "crash-inflight-event", message: "m3", ts: T0 },
        attempts: 1,
        firstFailedAt: T0,
        lastAttemptAt: T0,
        nextRetryAt: T0,
        retryClaimedAt: T0,
        dlqId: `dlq_${crashRecoverKey}`,
      },
      createdAt: T0,
      updatedAt: T0,
    });
    // Within 2-minute lease: drain skips & DLQ replay rejects with CAS_CONFLICT (no double-send!)
    const duringLease = await drainAlertOutbox(db, T0 + MINUTE_MS);
    assert.equal(duringLease.retriedCount, 0);
    assert.equal(sentTitles.filter((b) => b.includes("crash-inflight-event")).length, 0);
    await assert.rejects(
      () => replayOrClearAlertOutboxDeadLetter(db, {
        dlqId: `dlq_${crashRecoverKey}`,
        operation: crashRecoverKey,
        targetId: crashRecoverKey,
        resolvedBy: "usr_admin",
        nowUtcMs: T0 + MINUTE_MS,
      }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT,
    );
    // After 2-minute lease expiry: drain reclaims and delivers once (no lost task!)
    const afterLease = await drainAlertOutbox(db, T0 + 3 * MINUTE_MS);
    assert.equal(afterLease.deliveredCount, 1);
    assert.equal(sentTitles.filter((b) => b.includes("crash-inflight-event")).length, 1);

    // Interrupted right AFTER claimId was marked sent, BEFORE outbox was updated -> must settle with 0 duplicate sends
    const claimAlreadySentKey = "dailyDueWebhook_20261218";
    await db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
      _id: alertClaimDocId(claimAlreadySentKey),
      userId: "usr_admin",
      channel: "system_alert",
      scene: ALERT_CLAIM_SCENE,
      status: "sent",
      payload: { dedupKey: claimAlreadySentKey, sentAt: T0, channel: "primary" },
      createdAt: T0,
      updatedAt: T0,
    });
    await db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
      _id: alertOutboxDocId(claimAlreadySentKey),
      userId: "usr_admin",
      channel: "system_alert",
      scene: ALERT_OUTBOX_SCENE,
      status: "queued",
      payload: {
        eventKey: claimAlreadySentKey,
        dedupKey: claimAlreadySentKey,
        sent: false,
        pending: true,
        kind: "tax_redline",
        payload: { kind: "tax_redline", severity: "critical", title: "claim-already-sent-event", message: "must-not-dup", ts: T0 },
        attempts: 1,
        firstFailedAt: T0,
        nextRetryAt: T0,
        retryClaimedAt: T0,
      },
      createdAt: T0,
      updatedAt: T0,
    });
    const settledNoDup = await drainAlertOutbox(db, T0 + 3 * MINUTE_MS);
    assert.equal(settledNoDup.retriedCount, 0);
    assert.equal(sentTitles.filter((b) => b.includes("claim-already-sent-event")).length, 0);
    assert.equal((await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(claimAlreadySentKey)))?.status, "sent");

    // Scenario 4: CONFIG-only legacy doc is NOT migrated on DLQ replay; NOTIFICATIONS DLQ replay fails closed on 500, delivers once on 200
    const legacyConfigOnlyDlqKey = "cronFailWebhook_legacy_only_20261219";
    await mergeSystemConfig(db, legacyConfigOnlyDlqKey, {
      alertOutbox: true,
      dedupKey: legacyConfigOnlyDlqKey,
      sent: false,
      pending: true,
      kind: "cron_job_failed",
      payload: { kind: "cron_job_failed", severity: "critical", title: "legacy-config-only-dlq", message: "skip", ts: T0 },
      attempts: 1,
      firstFailedAt: T0,
      dlqId: `dlq_${legacyConfigOnlyDlqKey}`,
    }, T0, undefined, "system_cron");
    const skippedLegacyDlq = await replayOrClearAlertOutboxDeadLetter(db, {
      dlqId: `dlq_${legacyConfigOnlyDlqKey}`,
      operation: legacyConfigOnlyDlqKey,
      targetId: legacyConfigOnlyDlqKey,
      resolvedBy: "usr_admin",
      nowUtcMs: T0 + 5_000,
    });
    assert.equal(skippedLegacyDlq.mode, "verified_terminal");
    assert.equal(await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(legacyConfigOnlyDlqKey)), null);

    const legacyDlqKey = "cronFailWebhook_dailyDueAndStockAlert_20261219";
    await mergeSystemConfig(db, legacyDlqKey, {
      alertOutbox: true,
      dedupKey: legacyDlqKey,
      sent: false,
      pending: true,
      kind: "cron_job_failed",
      attempts: 2,
      firstFailedAt: T0,
      dlqId: `dlq_${legacyDlqKey}`,
    }, T0, undefined, "system_cron");
    await db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
      _id: alertOutboxDocId(legacyDlqKey),
      userId: "usr_admin",
      channel: "system_alert",
      scene: ALERT_OUTBOX_SCENE,
      status: "queued",
      payload: {
        eventKey: legacyDlqKey,
        dedupKey: legacyDlqKey,
        legacyConfigKey: legacyDlqKey,
        sent: false,
        pending: true,
        kind: "cron_job_failed",
        payload: { kind: "cron_job_failed", severity: "critical", title: "legacy-dlq-replay-event", message: "dlq", ts: T0 },
        attempts: 2,
        firstFailedAt: T0,
        nextRetryAt: T0 + 5 * MINUTE_MS,
        retryClaimedAt: 0,
        dlqId: `dlq_${legacyDlqKey}`,
      },
      createdAt: T0,
      updatedAt: T0,
    });

    status = 500;
    await assert.rejects(
      () => replayOrClearAlertOutboxDeadLetter(db, {
        dlqId: `dlq_${legacyDlqKey}`,
        operation: legacyDlqKey,
        targetId: legacyDlqKey,
        resolvedBy: "usr_admin",
        nowUtcMs: T0 + 10_000,
      }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
    );
    const afterFailNotif = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(legacyDlqKey));
    assert.equal(afterFailNotif?.status, "queued");
    assert.equal(afterFailNotif?.payload?.attempts, 3, "failed replay must increment attempts and keep task queued");

    status = 200;
    const replayOk = await replayOrClearAlertOutboxDeadLetter(db, {
      dlqId: `dlq_${legacyDlqKey}`,
      operation: legacyDlqKey,
      targetId: legacyDlqKey,
      resolvedBy: "usr_admin",
      nowUtcMs: T0 + 20_000,
    });
    assert.equal(replayOk.mode, "replayed");
    assert.equal(sentTitles.filter((b) => b.includes("legacy-dlq-replay-event")).length, 1);
    assert.equal((await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertOutboxDocId(legacyDlqKey)))?.status, "sent");
    assert.equal((await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, legacyDlqKey))?.value?.sent, true);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSimOnly === undefined) delete process.env.WXTZ_SIM_ONLY;
    else process.env.WXTZ_SIM_ONLY = prevSimOnly;
  }
});

test("PR-05: sole lease write entry enforces single holder concurrency, active renewal, expiry reclaim, stale holder fencing, and watchdog-vs-dispatchTick non-duplication", async () => {
  const db = new InMemoryDb();
  const base = Date.parse("2026-12-16T10:00:00+08:00");
  const ttlMs = 3 * MINUTE_MS;

  const mkCronLeaseDoc = (holderId: string, expiresAt: number, at: number): SystemConfigDoc => ({
    _id: "cronJob_dispatchTick",
    jobKey: "dispatchTick",
    periodKey: "20261216H10M00",
    status: "running",
    holderId,
    leaseExpiresAt: expiresAt,
    startedAt: at,
    attempts: 1,
    consecutiveFailures: 0,
    lastError: null,
    value: { jobKey: "dispatchTick", periodKey: "20261216H10M00", status: "running", holderId, leaseExpiresAt: expiresAt, startedAt: at, attempts: 1, consecutiveFailures: 0, lastError: null },
    updatedBy: "system_cron",
    updatedAt: at,
  });

  // 1. Concurrent acquire on cronJob_dispatchTick yields exactly one winner
  const racers = await Promise.all([
    acquireConfigLease(db, { key: "cronJob_dispatchTick", holderId: "h_a", ttlMs, nowUtcMs: base, buildDoc: (_p, l) => mkCronLeaseDoc(l.holderId, l.expiresAt, base) }),
    acquireConfigLease(db, { key: "cronJob_dispatchTick", holderId: "h_b", ttlMs, nowUtcMs: base, buildDoc: (_p, l) => mkCronLeaseDoc(l.holderId, l.expiresAt, base) }),
    acquireConfigLease(db, { key: "cronJob_dispatchTick", holderId: "h_c", ttlMs, nowUtcMs: base, buildDoc: (_p, l) => mkCronLeaseDoc(l.holderId, l.expiresAt, base) }),
  ]);
  const winners = racers.filter((r) => r.acquired);
  assert.equal(winners.length, 1, "only one concurrent acquirer may hold cronJob_dispatchTick");
  const winnerHolder = String(winners[0]?.doc?.value?.holderId ?? "");
  const loserHolder = winnerHolder === "h_a" ? "h_b" : "h_a";

  // 2. Active renewal extends TTL only for current holder; wrong holder rejected; contender still blocked
  const badRenew = await renewConfigLease(db, { key: "cronJob_dispatchTick", holderId: loserHolder, ttlMs, nowUtcMs: base + 2 * MINUTE_MS });
  assert.equal(badRenew.renewed, false);

  const okRenew = await renewConfigLease(db, { key: "cronJob_dispatchTick", holderId: winnerHolder, ttlMs, nowUtcMs: base + 2 * MINUTE_MS });
  assert.equal(okRenew.renewed, true);
  assert.equal(okRenew.doc?.value?.leaseExpiresAt, base + 5 * MINUTE_MS);

  const blockedDuringRenewed = await acquireConfigLease(db, {
    key: "cronJob_dispatchTick",
    holderId: "h_contender",
    ttlMs,
    nowUtcMs: base + 4 * MINUTE_MS,
    buildDoc: (_p, l) => mkCronLeaseDoc(l.holderId, l.expiresAt, base + 4 * MINUTE_MS),
  });
  assert.equal(blockedDuringRenewed.acquired, false);

  // 3. After renewed expiry, expired holder cannot renew; new holder reclaims; stale holder cannot release or overwrite new lease
  const expiredRenew = await renewConfigLease(db, { key: "cronJob_dispatchTick", holderId: winnerHolder, ttlMs, nowUtcMs: base + 5 * MINUTE_MS });
  assert.equal(expiredRenew.renewed, false, "expired lease cannot be revived via renewConfigLease");

  const reclaimed = await acquireConfigLease(db, {
    key: "cronJob_dispatchTick",
    holderId: "h_reclaimer",
    ttlMs,
    nowUtcMs: base + 5 * MINUTE_MS,
    buildDoc: (_p, l) => mkCronLeaseDoc(l.holderId, l.expiresAt, base + 5 * MINUTE_MS),
  });
  assert.equal(reclaimed.acquired, true);
  assert.equal(reclaimed.doc?.value?.holderId, "h_reclaimer");

  const staleRelease = await releaseConfigLease(db, {
    key: "cronJob_dispatchTick",
    holderId: winnerHolder,
    nowUtcMs: base + 5 * MINUTE_MS + 1000,
    buildDoc: () => ({ _id: "cronJob_dispatchTick", status: "succeeded", holderId: null, leaseExpiresAt: 0, value: { status: "succeeded", holderId: null, leaseExpiresAt: 0 }, updatedBy: "system_cron", updatedAt: base + 5 * MINUTE_MS + 1000 }),
  });
  assert.equal(staleRelease.released, false, "stale holder must not release reclaimed lease");
  const stillHeld = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dispatchTick");
  assert.equal(stillHeld?.value?.holderId, "h_reclaimer");
  assert.equal(stillHeld?.value?.status, "running");

  // 4. Malformed acquire/release doc shapes are rejected by lease write boundary
  await assert.rejects(
    () => releaseConfigLease(db, {
      key: "cronJob_dispatchTick",
      holderId: "h_reclaimer",
      nowUtcMs: base + 6 * MINUTE_MS,
      buildDoc: (cur) => ({ ...cur, status: "running", holderId: null, leaseExpiresAt: 0, value: { ...cur.value, status: "running", holderId: null, leaseExpiresAt: 0 } }),
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  const validRelease = await releaseConfigLease(db, {
    key: "cronJob_dispatchTick",
    holderId: "h_reclaimer",
    nowUtcMs: base + 6 * MINUTE_MS,
    buildDoc: (cur) => ({ ...cur, status: "succeeded", holderId: null, leaseExpiresAt: 0, value: { ...cur.value, status: "succeeded", holderId: null, leaseExpiresAt: 0 }, updatedAt: base + 6 * MINUTE_MS }),
  });
  assert.equal(validRelease.released, true);

  // 5. dispatchTickLock shares the exact same acquire/renew/release lease boundary
  const dtl1 = await acquireConfigLease(db, {
    key: "dispatchTickLock",
    holderId: "dtl_1",
    ttlMs: 180_000,
    nowUtcMs: base,
    buildDoc: (_p, l) => ({ _id: "dispatchTickLock", holderId: l.holderId, expiresAt: l.expiresAt, value: { holderId: l.holderId, expiresAt: l.expiresAt }, updatedBy: "dispatch_tick", updatedAt: base }),
  });
  assert.equal(dtl1.acquired, true);
  const dtlRenew = await renewConfigLease(db, { key: "dispatchTickLock", holderId: "dtl_1", ttlMs: 180_000, nowUtcMs: base + 120_000 });
  assert.equal(dtlRenew.renewed, true);
  assert.equal(dtlRenew.doc?.value?.expiresAt, base + 300_000);
  const dtlWrongRelease = await releaseConfigLease(db, {
    key: "dispatchTickLock",
    holderId: "dtl_wrong",
    nowUtcMs: base + 130_000,
    buildDoc: () => ({ _id: "dispatchTickLock", holderId: "", expiresAt: 0, value: { holderId: "", expiresAt: 0 }, updatedBy: "dispatch_tick", updatedAt: base + 130_000 }),
  });
  assert.equal(dtlWrongRelease.released, false);

  // 6. recordCronWatchdogStatus preserves lastSucceededAt across subsequent failure
  await recordCronWatchdogStatus(db, { jobKey: "fiveMinuteWatchdog", status: "succeeded", lastSucceededAt: base, finishedAt: base, lastError: null }, base);
  await recordCronWatchdogStatus(db, { jobKey: "fiveMinuteWatchdog", status: "failed", failedAt: base + 5 * MINUTE_MS, lastError: "SUBTASK_ERR" }, base + 5 * MINUTE_MS);
  const wdStatus = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_fiveMinuteWatchdog");
  assert.equal(wdStatus?.value?.status, "failed");
  assert.equal(wdStatus?.value?.lastSucceededAt, base);
  assert.equal(wdStatus?.value?.lastError, "SUBTASK_ERR");

  // 7. dispatchTick x fiveMinuteWatchdog race: watchdog does not duplicate running dispatchTick, reclaims after expiry, and fences stale worker
  const h = createHarness({ extra: { envStage: "prod" } });
  const tDispatch = Date.parse("2026-12-16T10:00:00+08:00");
  await h.cron("cron.dispatchTick", {}, tDispatch - 15 * MINUTE_MS);

  let dispatchBodyRuns = 0;
  let holdDispatch = true;
  let onEntered!: () => void;
  let releaseDispatch!: () => void;
  const entered = new Promise<void>((r) => { onEntered = r; });
  const gate = new Promise<void>((r) => { releaseDispatch = r; });
  const origFindWhere = h.db.findWhere.bind(h.db);
  h.db.findWhere = (async (col: any, filter: any, refine: any, opts: any) => {
    if (col === COLLECTIONS.ORDER_PACKAGES && filter?.status === "confirming") {
      dispatchBodyRuns += 1;
      if (holdDispatch) {
        holdDispatch = false;
        onEntered();
        await gate;
      }
    }
    return origFindWhere(col, filter, refine, opts);
  }) as typeof h.db.findWhere;

  const slowDispatch = h.call("cron.dispatchTick", {}, { invocationSource: "timer", nowUtcMs: tDispatch });
  await entered;

  // Watchdog runs while dispatchTick lease is still active (within 3m) -> must NOT duplicate dispatchTick
  const wdActive = await h.cron("cron.fiveMinuteWatchdog", {}, tDispatch + MINUTE_MS);
  assert.equal(wdActive.scheduledCronCatchup.failed, undefined);
  assert.ok(!wdActive.scheduledCronCatchup.caughtUp.includes("dispatchTick"));
  assert.equal(dispatchBodyRuns, 1);

  // Watchdog runs after 3m lease expiry -> reclaims expired lease and succeeds
  const tWdReclaim = tDispatch + 4 * MINUTE_MS;
  const wdReclaim = await h.cron("cron.fiveMinuteWatchdog", {}, tWdReclaim);
  assert.ok(wdReclaim.scheduledCronCatchup.caughtUp.includes("dispatchTick"));
  assert.equal(dispatchBodyRuns, 2);

  // Stale slow worker finishes -> fenced release must NOT overwrite watchdog's lastSucceededAt
  releaseDispatch();
  await slowDispatch;
  const finalDt = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dispatchTick");
  assert.equal(finalDt?.value?.status, "succeeded");
  assert.equal(finalDt?.value?.lastSucceededAt, tWdReclaim);
  assert.equal(finalDt?.value?.holderId, null);
});

test("#63: acquireConfigLease rejects cronJob_* docs with missing or non-running status while allowing valid running and dispatchTickLock", async () => {
  const db = new InMemoryDb();
  const base = Date.parse("2026-12-16T11:00:00+08:00");
  const ttlMs = 3 * MINUTE_MS;
  const key = "cronJob_dailySettleAndReconcile" as const;

  const badDocs: Array<{ label: string; build: (holderId: string, expiresAt: number) => SystemConfigDoc }> = [
    {
      label: "missing status everywhere",
      build: (holderId, expiresAt) => ({ _id: key, holderId, leaseExpiresAt: expiresAt, value: { holderId, leaseExpiresAt: expiresAt }, updatedAt: base }),
    },
    {
      label: "top-level succeeded",
      build: (holderId, expiresAt) => ({ _id: key, status: "succeeded", holderId, leaseExpiresAt: expiresAt, value: { status: "succeeded", holderId, leaseExpiresAt: expiresAt }, updatedAt: base }),
    },
    {
      label: "top-level failed",
      build: (holderId, expiresAt) => ({ _id: key, status: "failed", holderId, leaseExpiresAt: expiresAt, value: { status: "failed", holderId, leaseExpiresAt: expiresAt }, updatedAt: base }),
    },
    {
      label: "empty string status",
      build: (holderId, expiresAt) => ({ _id: key, status: "", holderId, leaseExpiresAt: expiresAt, value: { status: "", holderId, leaseExpiresAt: expiresAt }, updatedAt: base }),
    },
    {
      label: "non-string status",
      build: (holderId, expiresAt) => ({ _id: key, status: 123, holderId, leaseExpiresAt: expiresAt, value: { status: 123, holderId, leaseExpiresAt: expiresAt }, updatedAt: base }),
    },
    {
      label: "nested value.status non-running",
      build: (holderId, expiresAt) => ({ _id: key, holderId, leaseExpiresAt: expiresAt, value: { status: "succeeded", holderId, leaseExpiresAt: expiresAt }, updatedAt: base }),
    },
    {
      label: "top-level non-running shadows nested running",
      build: (holderId, expiresAt) => ({ _id: key, status: "succeeded", holderId, leaseExpiresAt: expiresAt, value: { status: "running", holderId, leaseExpiresAt: expiresAt }, updatedAt: base }),
    },
  ];

  for (const tc of badDocs) {
    await assert.rejects(
      () => acquireConfigLease(db, {
        key,
        holderId: "h_bad",
        ttlMs,
        nowUtcMs: base,
        buildDoc: (_prev, l) => tc.build(l.holderId, l.expiresAt),
      }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR && /status=running/.test(err.message),
      `expected VALIDATION_ERROR for ${tc.label}`,
    );
    assert.equal(await db.get(COLLECTIONS.CONFIG, key), null, `${tc.label} must not persist lease doc`);
  }

  // Valid nested-only status: "running" acquires the lease
  const acquired = await acquireConfigLease(db, {
    key,
    holderId: "h_nested_ok",
    ttlMs,
    nowUtcMs: base,
    buildDoc: (_prev, l) => ({
      _id: key,
      value: { status: "running", holderId: l.holderId, leaseExpiresAt: l.expiresAt },
      updatedAt: base,
    }),
  });
  assert.equal(acquired.acquired, true);

  // Releasing then re-acquiring with non-running status must leave prior succeeded doc untouched
  await releaseConfigLease(db, {
    key,
    holderId: "h_nested_ok",
    nowUtcMs: base + 1000,
    buildDoc: (cur) => ({
      ...cur,
      status: "succeeded",
      holderId: null,
      leaseExpiresAt: 0,
      value: { status: "succeeded", holderId: null, leaseExpiresAt: 0 },
      updatedAt: base + 1000,
    }),
  });
  await assert.rejects(
    () => acquireConfigLease(db, {
      key,
      holderId: "h_bad_after_ok",
      ttlMs,
      nowUtcMs: base + 2000,
      buildDoc: (prev, l) => ({
        ...prev!,
        status: "failed",
        holderId: l.holderId,
        leaseExpiresAt: l.expiresAt,
        value: { status: "failed", holderId: l.holderId, leaseExpiresAt: l.expiresAt },
        updatedAt: base + 2000,
      }),
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  const afterRejected = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, key);
  assert.equal(afterRejected?.value?.status, "succeeded");
  assert.equal(afterRejected?.value?.holderId, null);

  // Non-cronJob key (dispatchTickLock) remains allowed without status
  const tickLock = await acquireConfigLease(db, {
    key: "dispatchTickLock",
    holderId: "dtl_no_status",
    ttlMs,
    nowUtcMs: base,
    buildDoc: (_prev, l) => ({
      _id: "dispatchTickLock",
      holderId: l.holderId,
      expiresAt: l.expiresAt,
      value: { holderId: l.holderId, expiresAt: l.expiresAt },
      updatedAt: base,
    }),
  });
  assert.equal(tickLock.acquired, true);
});
