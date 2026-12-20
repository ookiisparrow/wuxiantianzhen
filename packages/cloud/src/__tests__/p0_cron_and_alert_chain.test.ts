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
  InMemoryDb,
  createCloudMainHandler,
  createMockExternalPorts,
  listOpenDeadLetters,
  mergeSystemConfig,
  readMaskedCloudAlertWebhook,
  resolveCloudAlertWebhookUrl,
  saveCloudAlertWebhookConfig,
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
    await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
      _id: "cronJob_dailySettleAndReconcile",
      value: {
        jobKey: "dailySettleAndReconcile",
        periodKey: ymd,
        status: "failed",
        startedAt: cst0230,
        failedAt: cst0230,
        attempts: 3,
        lastError: "PERSISTENT_DB_ERROR",
      },
      updatedBy: "system_cron",
      updatedAt: cst0230,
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
  await hRace.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "cronJob_dailySettleAndReconcile",
    value: {
      jobKey: "dailySettleAndReconcile",
      periodKey: prevYmd,
      status: "running",
      holderId: "lease_other_instance",
      leaseExpiresAt: cst0230 + 2 * MINUTE_MS,
      startedAt: cst0230 - MINUTE_MS,
      attempts: 1,
      lastError: null,
    },
    updatedBy: "system_cron",
    updatedAt: cst0230 - MINUTE_MS,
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
    const recDoc1 = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, recKey);
    const dueDoc1 = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, dueKey);
    assert.equal(recDoc1?.value?.sent, false);
    assert.equal(recDoc1?.value?.pending, true);
    assert.equal(recDoc1?.value?.attempts, 1);
    assert.equal(dueDoc1?.value?.sent, false);
    assert.equal(dueDoc1?.value?.pending, true);
    assert.equal(dueDoc1?.value?.attempts, 1);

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

    const recDoc2 = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, recKey);
    const dueDoc2 = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, dueKey);
    assert.equal(recDoc2?.value?.sent, true);
    assert.equal(recDoc2?.value?.pending, false);
    assert.equal(recDoc2?.value?.lastError, null);
    assert.equal(dueDoc2?.value?.sent, true);
    assert.equal(dueDoc2?.value?.pending, false);
    assert.equal(dueDoc2?.value?.lastError, null);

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
