import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  COLLECTIONS,
  DEFAULT_PROD_API_URL,
  DEFAULT_PROD_ENV_ID,
  HOUR_MS,
  MINUTE_MS,
  asNotificationId,
  formatCstCompactYmd,
  type NotificationDoc,
  type SystemConfigDoc,
} from "@wxtz/shared";
import { recordInvariantQuarantineDeadLetter } from "../kit/resilience.ts";
import { runDailyMorningDigest } from "../services/systemOpsService.ts";
import { createHarness, mkPkg, seedDoc } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const PROBE_SCRIPT = path.join(ROOT, "scripts/post-deploy-probe.mjs");
const RELEASE_SCRIPT = path.join(ROOT, "scripts/release-deploy.mjs");

type ProbeModule = {
  DEFAULT_PROBE_TIMEOUT_MS: number;
  DEFAULT_PROD_ENV_ID: string;
  DEFAULT_PROD_API_URL: string;
  parseProbeCliArgs: (argv: string[]) => Record<string, unknown>;
  runPostDeployProbe: (opts: Record<string, unknown>) => Promise<{
    ok: boolean;
    phase: string;
    durationMs: number;
    dbWrites: number;
    failedCheck?: string;
    error?: string;
    checks: Array<{ name: string; ok: boolean }>;
  }>;
};

type ReleaseModule = {
  isWithinSafeReleaseWindowCst: (nowUtcMs: number) => boolean;
  runReleaseDeploy: (opts: Record<string, unknown>) => Promise<{
    ok: boolean;
    blockedAt: string | null;
    rolledBack?: boolean;
    rollbackTarget?: string | null;
    steps: Array<{ name: string; status: string }>;
    executed: Array<{ name: string }>;
  }>;
};

function makeStubFetch(overrides: Record<string, { status?: number; body: unknown }> = {}) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}));
    const bodyStr = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, method, headers, body: bodyStr });

    let key = url;
    if (bodyStr) {
      try {
        const parsed = JSON.parse(bodyStr) as { action?: string };
        if (parsed.action) key = `${url}#${parsed.action}`;
      } catch {}
    }

    const match = Object.entries(overrides).find(([pat]) => key.includes(pat));
    if (match) {
      const cfg = match[1];
      return new Response(JSON.stringify(cfg.body), {
        status: cfg.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (url.includes("/wxtz-api/health")) {
      return new Response(JSON.stringify({ ok: true, service: "wxtz-api" }), { status: 200 });
    }
    if (key.includes("#buyer.listCatalog")) {
      return new Response(JSON.stringify({ ok: true, data: [] }), { status: 200 });
    }
    if (key.includes("#admin.systemHealthCheck")) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            checks: {
              ledgerReconcile: { status: "green", summary: "ok" },
              cloudCrons: { status: "green", summary: "ok" },
            },
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/admin/release.json")) {
      return new Response(JSON.stringify({ gitSha: "abc1234567890" }), { status: 200 });
    }
    if (url.includes(":3881/health")) {
      return new Response(JSON.stringify({ ok: true, status: "ok", authRequired: true }), { status: 200 });
    }
    if (url.includes(":3881/api/workstation/status")) {
      return new Response(JSON.stringify({ ok: true, data: { runtimeMode: "prod" } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 });
  };
  return { calls, fetchFn };
}

test("BP10-08: post-deploy-probe verifies zero-write read-only checks and fails closed on 500, ledger red, SHA mismatch, or non-prod runtimeMode", async () => {
  const probeMod = (await import(pathToFileURL(PROBE_SCRIPT).href)) as ProbeModule;
  const baseOpts = {
    phase: "all",
    apiUrl: "https://api.example.com/wxtz-api",
    adminUrl: "https://cdn.example.com/admin",
    wsUrl: "http://127.0.0.1:3881",
    expectedGitSha: "abc1234567890",
    adminToken: "adm-tok",
    wsToken: "ws-tok",
    readLocalState: false,
  };

  // Happy path
  const okStub = makeStubFetch();
  const okRes = await probeMod.runPostDeployProbe({ ...baseOpts, fetchFn: okStub.fetchFn });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.dbWrites, 0);
  assert.ok(okRes.durationMs <= probeMod.DEFAULT_PROBE_TIMEOUT_MS);
  assert.deepEqual(okRes.checks.map((c) => c.name), [
    "fn_health",
    "buyer_list_catalog",
    "admin_system_health",
    "hosting_release_sha",
    "workstation_health",
  ]);
  // Workstation status check carries X-Workstation-Token
  const wsStatusCall = okStub.calls.find((c) => c.url.includes("/api/workstation/status"));
  assert.equal(wsStatusCall?.headers["X-Workstation-Token"], "ws-tok");

  // 500 on health
  const f500 = makeStubFetch({ "/wxtz-api/health": { status: 500, body: { ok: false } } });
  const r500 = await probeMod.runPostDeployProbe({ ...baseOpts, fetchFn: f500.fetchFn });
  assert.equal(r500.ok, false);
  assert.equal(r500.failedCheck, "fn_health");

  // Ledger red
  const fRed = makeStubFetch({
    "#admin.systemHealthCheck": {
      body: { ok: true, data: { checks: { ledgerReconcile: { status: "red", summary: "mismatch" }, cloudCrons: { status: "green" } } } },
    },
  });
  const rRed = await probeMod.runPostDeployProbe({ ...baseOpts, fetchFn: fRed.fetchFn });
  assert.equal(rRed.ok, false);
  assert.equal(rRed.failedCheck, "admin_system_health");

  // SHA mismatch
  const fSha = makeStubFetch({ "/admin/release.json": { body: { gitSha: "deadbeef00000" } } });
  const rSha = await probeMod.runPostDeployProbe({ ...baseOpts, fetchFn: fSha.fetchFn });
  assert.equal(rSha.ok, false);
  assert.equal(rSha.failedCheck, "hosting_release_sha");

  // Workstation non-prod runtimeMode
  const fMode = makeStubFetch({
    "/api/workstation/status": { body: { ok: true, data: { runtimeMode: "dev_sim" } } },
  });
  const rMode = await probeMod.runPostDeployProbe({ ...baseOpts, fetchFn: fMode.fetchFn });
  assert.equal(rMode.ok, false);
  assert.equal(rMode.failedCheck, "workstation_health");

  // Missing admin token fails closed
  const rNoTok = await probeMod.runPostDeployProbe({ ...baseOpts, adminToken: "", fetchFn: okStub.fetchFn });
  assert.equal(rNoTok.ok, false);
  assert.equal(rNoTok.failedCheck, "admin_system_health");

  // Custom non-prod envId, apiUrl, or wsUrl must NOT load local prod credentials from WXTZ_WORKSTATION_HOME
  const wsHomeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp11-07-probe-home-"));
  try {
    fs.writeFileSync(
      path.join(wsHomeTmp, "workstation-state.json"),
      JSON.stringify({ prodProfile: { cloudAdminToken: "prod-secret-admin" }, workstationToken: "prod-secret-ws" }),
      "utf8",
    );
    const probeEnv = { WXTZ_WORKSTATION_HOME: wsHomeTmp };

    const stagingApiStub = makeStubFetch();
    const rStagingEnv = await probeMod.runPostDeployProbe({
      phase: "fn",
      envId: "staging-env-123",
      env: probeEnv,
      fetchFn: stagingApiStub.fetchFn,
    });
    assert.equal(rStagingEnv.ok, false);
    assert.equal(rStagingEnv.failedCheck, "admin_system_health");
    assert.equal(stagingApiStub.calls.some((c) => JSON.stringify(c).includes("prod-secret-admin")), false);

    const customApiStub = makeStubFetch();
    const rCustomApi = await probeMod.runPostDeployProbe({
      phase: "fn",
      envId: "cloud1-d8g0zdtwsc86f0ed8",
      apiUrl: "https://custom-staging.example.com/wxtz-api",
      env: probeEnv,
      fetchFn: customApiStub.fetchFn,
    });
    assert.equal(rCustomApi.ok, false);
    assert.equal(rCustomApi.failedCheck, "admin_system_health");
    assert.equal(customApiStub.calls.some((c) => JSON.stringify(c).includes("prod-secret-admin")), false);

    const customWsStub = makeStubFetch({
      "http://127.0.0.1:4999/health": { body: { ok: true, status: "ok", authRequired: true } },
    });
    const rCustomWs = await probeMod.runPostDeployProbe({
      phase: "edge",
      envId: "cloud1-d8g0zdtwsc86f0ed8",
      wsUrl: "http://127.0.0.1:4999",
      checkHosting: false,
      checkWorkstation: true,
      env: probeEnv,
      fetchFn: customWsStub.fetchFn,
    });
    assert.equal(rCustomWs.ok, false);
    assert.equal(rCustomWs.failedCheck, "workstation_health");
    assert.equal(customWsStub.calls.some((c) => JSON.stringify(c).includes("prod-secret-ws")), false);

    // Default prod envId without custom host overrides still loads local prod tokens and hits envStage.ts DEFAULT_PROD_API_URL
    assert.equal(probeMod.DEFAULT_PROD_ENV_ID, DEFAULT_PROD_ENV_ID);
    assert.equal(probeMod.DEFAULT_PROD_API_URL, DEFAULT_PROD_API_URL);
    const prodFallbackStub = makeStubFetch();
    const rProdFallback = await probeMod.runPostDeployProbe({
      phase: "all",
      envId: "cloud1-d8g0zdtwsc86f0ed8",
      expectedGitSha: "abc1234567890",
      env: probeEnv,
      fetchFn: prodFallbackStub.fetchFn,
    });
    assert.equal(rProdFallback.ok, true);
    assert.equal(prodFallbackStub.calls[0]?.url, `${DEFAULT_PROD_API_URL}/health`);
    assert.equal(prodFallbackStub.calls.some((c) => c.headers.Authorization === "Bearer prod-secret-admin"), true);
    assert.equal(prodFallbackStub.calls.some((c) => c.headers["X-Workstation-Token"] === "prod-secret-ws"), true);
  } finally {
    fs.rmSync(wsHomeTmp, { recursive: true, force: true });
  }

  // Unknown CLI flag rejected strictly
  assert.throws(() => probeMod.parseProbeCliArgs(["--unknown"]));
});

test("BP10-08: release-deploy enforces 10:00-16:00 CST window, audits emergency override, and auto-rolls back failed probe stages", async () => {
  const releaseMod = (await import(pathToFileURL(RELEASE_SCRIPT).href)) as ReleaseModule;
  const night0130 = Date.parse("2026-12-28T01:30:00+08:00");
  const day1000 = Date.parse("2026-12-28T10:00:00+08:00");
  const day1559 = Date.parse("2026-12-28T15:59:00+08:00");
  const day1600 = Date.parse("2026-12-28T16:00:00+08:00");

  assert.equal(releaseMod.isWithinSafeReleaseWindowCst(night0130), false);
  assert.equal(releaseMod.isWithinSafeReleaseWindowCst(day1000), true);
  assert.equal(releaseMod.isWithinSafeReleaseWindowCst(day1559), true);
  assert.equal(releaseMod.isWithinSafeReleaseWindowCst(day1600), false);

  const deployTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp10-08-deploy-"));
  try {
    const auditEntries: Array<Record<string, unknown>> = [];
    const runCmdOk = () => ({ status: 0, stdout: "", stderr: "", error: null });

    // Nighttime without reason is hard-blocked
    const blocked = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "hosting",
      confirmProdRelease: true,
      nowUtcMs: night0130,
      runCmd: runCmdOk,
      checkDeployConfigExists: () => true,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blockedAt, "release_window");

    // Nighttime WITH emergency reason succeeds and emits audit record
    const override = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "hosting",
      confirmProdRelease: true,
      nowUtcMs: night0130,
      emergencyWindowReason: "urgent prod fix",
      recordWindowAuditFn: (_dir: string, entry: Record<string, unknown>) => { auditEntries.push(entry); },
      probeFn: async () => ({ ok: true }),
      runCmd: runCmdOk,
      checkDeployConfigExists: () => true,
    });
    assert.equal(override.ok, true);
    assert.equal(auditEntries.length, 1);
    assert.equal(auditEntries[0]?.reason, "urgent prod fix");

    // Missing ledgerReconcile/cloudCrons statuses must fail closed (not silently pass)
    const probeMod = (await import(pathToFileURL(PROBE_SCRIPT).href)) as ProbeModule;
    const fMissing = makeStubFetch({
      "#admin.systemHealthCheck": { body: { ok: true, data: { checks: {} } } },
    });
    const rMissing = await probeMod.runPostDeployProbe({
      phase: "fn",
      apiUrl: "https://api.example.com/wxtz-api",
      adminToken: "adm-tok",
      readLocalState: false,
      fetchFn: fMissing.fetchFn,
    });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.failedCheck, "admin_system_health");

    // Custom non-default envId derives apiUrl and fails closed if adminUrl missing for hosting check
    const rCustomEnv = await probeMod.runPostDeployProbe({
      phase: "edge",
      envId: "staging-env-123",
      expectedGitSha: "abc1234567890",
      checkHosting: true,
      checkWorkstation: false,
      readLocalState: false,
      fetchFn: makeStubFetch().fetchFn,
    });
    assert.equal(rCustomEnv.ok, false);
    assert.equal(rCustomEnv.failedCheck, "hosting_release_sha");

    // Probe exception still triggers auto-rollback and blocks downstream stages
    const throwRbTargets: string[] = [];
    const throwProbe = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "all",
      confirmProdRelease: true,
      nowUtcMs: day1000,
      releaseMeta: { version: "1.1.0", gitSha: "abc1234", releaseId: "1.1.0-abc1234" },
      checkDeployConfigExists: () => true,
      runCmd: runCmdOk,
      probeFn: async () => { throw new Error("network boom"); },
      rollbackFn: async (ctx: { target: string }) => {
        throwRbTargets.push(ctx.target);
        return { ok: true };
      },
    });
    assert.equal(throwProbe.ok, false);
    assert.equal(throwProbe.blockedAt, "post_fn_probe");
    assert.equal(throwProbe.rolledBack, true);
    assert.deepEqual(throwRbTargets, ["fn"]);
    assert.equal(throwProbe.executed.some((e) => e.name === "deploy_hosting_release"), false);

    // Probe failure at hosting blocks workstation and auto-rolls back hosting AND previously deployed fn
    const rolledBackTargets: string[] = [];
    const hostingFail = await releaseMod.runReleaseDeploy({
      rootDir: deployTmp,
      target: "all",
      confirmProdRelease: true,
      nowUtcMs: day1000,
      releaseMeta: { version: "1.1.0", gitSha: "abc1234", releaseId: "1.1.0-abc1234" },
      checkDeployConfigExists: () => true,
      runCmd: runCmdOk,
      probeFn: async (ctx: { phase?: string; checkHosting?: boolean }) => ctx.phase === "edge" && ctx.checkHosting
        ? { ok: false, error: "hosting_release_sha mismatch" }
        : { ok: true },
      rollbackFn: async (ctx: { target: string }) => {
        rolledBackTargets.push(ctx.target);
        return { ok: true };
      },
    });
    assert.equal(hostingFail.ok, false);
    assert.equal(hostingFail.blockedAt, "post_hosting_probe");
    assert.equal(hostingFail.rolledBack, true);
    assert.deepEqual(rolledBackTargets, ["hosting", "fn"]);
    assert.equal(hostingFail.executed.some((e) => e.name === "deploy_workstation"), false);
  } finally {
    fs.rmSync(deployTmp, { recursive: true, force: true });
  }

  // When history contains [R1, R2] and unrecorded R3 fails probe, rollback MUST target R2 (not R1)
  const histTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp10-08-rb-"));
  try {
    const relRoot = path.join(histTmp, ".local-dev/releases");
    fs.mkdirSync(relRoot, { recursive: true });
    fs.writeFileSync(
      path.join(relRoot, "history.jsonl"),
      `${JSON.stringify({ kind: "deploy", releaseId: "1.1.0-r111111", previousReleaseId: null })}\n${JSON.stringify({ kind: "deploy", releaseId: "1.1.0-r222222", previousReleaseId: "1.1.0-r111111" })}\n`,
      "utf8",
    );
    const rbTargets: Array<{ target: string; to?: string }> = [];
    const r3Fail = await releaseMod.runReleaseDeploy({
      rootDir: histTmp,
      target: "fn",
      confirmProdRelease: true,
      nowUtcMs: day1000,
      releaseMeta: { version: "1.1.0", gitSha: "r333333", releaseId: "1.1.0-r333333" },
      checkDeployConfigExists: () => true,
      runCmd: () => ({ status: 0, stdout: "", stderr: "", error: null }),
      probeFn: async () => ({ ok: false, error: "500" }),
      rollbackFn: async (ctx: { target: string; to?: string }) => {
        rbTargets.push({ target: ctx.target, to: ctx.to });
        return { ok: true };
      },
    });
    assert.equal(r3Fail.ok, false);
    assert.deepEqual(rbTargets, [{ target: "fn", to: "1.1.0-r222222" }]);
  } finally {
    fs.rmSync(histTmp, { recursive: true, force: true });
  }
});

test("BP10-08: minor quarantine DLQs (<5), non-overdue manual_hold, and workstation confirm_once downgrade merge into single 09:15 CST morning digest", async () => {
  const h = createHarness({ extra: { envStage: "prod" } });
  const webhookBodies: Array<{ event?: string; title?: string; text?: string; message?: string }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    try {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      webhookBodies.push(parsed as { event?: string; title?: string; text?: string; message?: string });
    } catch {}
    return new Response(JSON.stringify({ StatusCode: 0 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    await h.admin("admin.setAlertWebhook", { url: "https://open.feishu.cn/open-apis/bot/v2/hook/bp10-08-digest", enabled: true });

    const before0915 = Date.parse("2026-12-28T09:10:00+08:00");
    const at0915 = Date.parse("2026-12-28T09:15:00+08:00");
    const at0920 = Date.parse("2026-12-28T09:20:00+08:00");
    const ymd = formatCstCompactYmd(at0915);

    // Seed 2 minor isolated quarantine DLQs (< 5)
    for (const i of [1, 2]) {
      await recordInvariantQuarantineDeadLetter(h.db, {
        service: "douyin_csv",
        operation: "ingest_row",
        targetId: `row_poison_${i}`,
        errorMessage: "INVARIANT_CAGE_TRIPPED",
        nowUtcMs: before0915,
      });
    }
    // Seed 1 non-overdue manual_hold package (deadline well past near-due window)
    await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_hold_fresh", {
      status: "manual_hold",
      dueAt: at0915 + 72 * HOUR_MS,
      promisedShipDeadlineAt: at0915 + 72 * HOUR_MS,
      updatedAt: before0915,
    }));
    // Seed workstation auto-downgraded to confirm_once
    await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
      _id: "workstationHeartbeat",
      value: {
        shopId: "D1",
        autopilotEnabled: true,
        autopilotMode: "confirm_once",
        autoDowngradedAt: before0915,
        downgradeReason: "连续 2 单读回异常",
        lastHeartbeatAt: before0915,
      },
      updatedAt: before0915,
    });

    // At 09:10 CST: minor quarantine DLQs MUST NOT trigger real-time webhook, and digest waits for 09:15
    const wdEarly = await h.cron<{ dlqWatch: { alerted: number; quarantineDeferredCount?: number }; morningDigest: { skippedBeforeWindow?: boolean } }>(
      "cron.fiveMinuteWatchdog",
      {},
      before0915,
    );
    assert.equal(wdEarly.dlqWatch.alerted, 0);
    assert.equal(wdEarly.dlqWatch.quarantineDeferredCount, 2);
    assert.equal(wdEarly.morningDigest.skippedBeforeWindow, true);
    assert.equal(webhookBodies.filter((b) => JSON.stringify(b).includes("每日经营早报")).length, 0);
    assert.equal(webhookBodies.filter((b) => JSON.stringify(b).includes("外部调用死信告警")).length, 0);

    // At 09:15 CST: single consolidated morning digest pushed
    const digest1 = await runDailyMorningDigest(h.db, at0915);
    assert.equal(digest1.sent, true);
    assert.ok("quarantineDlqCount" in digest1);
    assert.equal(digest1.quarantineDlqCount, 2);
    assert.equal(digest1.nonOverdueManualHoldCount, 1);
    assert.equal(digest1.workstationDowngradedConfirmOnce, true);

    const digests = webhookBodies.filter((b) => JSON.stringify(b).includes("每日经营早报"));
    assert.equal(digests.length, 1);
    const bodyText = JSON.stringify(digests[0]);
    assert.match(bodyText, /单单隔离死信：2/);
    assert.match(bodyText, /未超时人工滞留单：1/);
    assert.match(bodyText, /自动降档 confirm_once/);

    // At 09:20 CST: deduplicated, still strictly 1 digest for the day
    const digest2 = await runDailyMorningDigest(h.db, at0920);
    assert.equal(digest2.deduped, true);
    assert.equal(webhookBodies.filter((b) => JSON.stringify(b).includes("每日经营早报")).length, 1);

    const claim = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`alert_claim_morning_digest_${ymd}`));
    assert.equal(claim?.status, "sent");

    // Burst (>= 5 quarantine DLQs) DOES trigger real-time critical alert
    for (const i of [3, 4, 5]) {
      await recordInvariantQuarantineDeadLetter(h.db, {
        service: "douyin_csv",
        operation: "ingest_row",
        targetId: `row_poison_${i}`,
        errorMessage: "INVARIANT_CAGE_TRIPPED",
        nowUtcMs: at0920 + MINUTE_MS,
      });
    }
    const wdBurst = await h.cron<{ dlqWatch: { quarantineOpenCount?: number; quarantineBurstAlerted?: boolean } }>(
      "cron.fiveMinuteWatchdog",
      {},
      at0920 + 2 * MINUTE_MS,
    );
    assert.equal(wdBurst.dlqWatch.quarantineOpenCount, 5);
    assert.equal(wdBurst.dlqWatch.quarantineBurstAlerted, true);
    assert.equal(webhookBodies.filter((b) => JSON.stringify(b).includes("守恒隔离死信集中爆发")).length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("BP11-07: morning digest enforces 12:00 CST upper bound and records empty-day completion marker to skip repeated DB scans", async () => {
  const h = createHarness({ extra: { envStage: "prod" } });
  const webhookBodies: Array<Record<string, unknown>> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    try {
      webhookBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    } catch {}
    return new Response(JSON.stringify({ StatusCode: 0 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    await h.admin("admin.setAlertWebhook", { url: "https://open.feishu.cn/open-apis/bot/v2/hook/bp11-07-digest", enabled: true });

    let findCalls = 0;
    const origFindWhere = h.db.findWhere.bind(h.db);
    h.db.findWhere = (async (...args: Parameters<typeof h.db.findWhere>) => {
      findCalls += 1;
      return origFindWhere(...args);
    }) as typeof h.db.findWhere;

    const at0915 = Date.parse("2026-12-28T09:15:00+08:00");
    const at0920 = Date.parse("2026-12-28T09:20:00+08:00");
    const at1200 = Date.parse("2026-12-28T12:00:00+08:00");
    const nextDay0915 = Date.parse("2026-12-29T09:15:00+08:00");

    // Empty day at 09:15 scans once and writes singleton completion marker
    const empty1 = await runDailyMorningDigest(h.db, at0915);
    assert.equal(empty1.sent, false);
    assert.equal("skippedEmpty" in empty1 && empty1.skippedEmpty, true);
    assert.ok(findCalls > 0);

    // Subsequent tick on the same empty day performs 0 collection scans
    findCalls = 0;
    const empty2 = await runDailyMorningDigest(h.db, at0920);
    assert.equal(empty2.sent, false);
    assert.equal("skippedEmpty" in empty2 && empty2.skippedEmpty, true);
    assert.equal(findCalls, 0);

    // Seed an item after 12:00 CST -> afternoon tick skips with 0 scans and sends no 09:15 webhook
    await recordInvariantQuarantineDeadLetter(h.db, {
      service: "douyin_csv",
      operation: "ingest_row",
      targetId: "row_afternoon_1",
      errorMessage: "INVARIANT_CAGE_TRIPPED",
      nowUtcMs: at1200 - MINUTE_MS,
    });
    findCalls = 0;
    const afterWin = await runDailyMorningDigest(h.db, at1200);
    assert.equal(afterWin.sent, false);
    assert.equal("skippedAfterWindow" in afterWin && afterWin.skippedAfterWindow, true);
    assert.equal(findCalls, 0);
    assert.equal(webhookBodies.filter((b) => JSON.stringify(b).includes("每日经营早报")).length, 0);

    // Explicit force bypasses window and marker
    const forced = await runDailyMorningDigest(h.db, at1200, { force: true });
    assert.equal(forced.sent, true);
    assert.equal(webhookBodies.filter((b) => JSON.stringify(b).includes("每日经营早报")).length, 1);

    // Next day at 09:15 resets cleanly and runs again
    findCalls = 0;
    const nextDay = await runDailyMorningDigest(h.db, nextDay0915);
    assert.equal(nextDay.sent, true);
    assert.ok(findCalls > 0);
    assert.equal(webhookBodies.filter((b) => JSON.stringify(b).includes("每日经营早报")).length, 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});
