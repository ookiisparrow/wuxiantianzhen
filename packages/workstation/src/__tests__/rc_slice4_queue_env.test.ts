import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DEFAULT_PROD_CLOUD_ENDPOINT_URL } from "../server.ts";
import { loadWorkstationState, saveWorkstationState } from "../stateStore.ts";
import { TASK_POLICIES, WorkstationTaskQueue } from "../taskQueue.ts";
import { makeDeltaProbe, makeMockCloud, makeTransport, withTempDir, withWorkstationServer } from "./_helpers.ts";

void test("RC2-a: create_product is non-retryable and goes straight to dead_letter on CDP_EVAL_TIMEOUT", async () => {
  assert.equal(TASK_POLICIES.create_product.retryable, false);
  assert.equal(TASK_POLICIES.create_product.defaultMaxAttempts, 1);
  assert.equal(TASK_POLICIES.create_product.onCrash, "dead_letter");
  assert.equal(TASK_POLICIES.dispatch.onCrash, "reconcile_first");
  assert.equal(TASK_POLICIES.dispatch.confirmationTtlMs, 2 * 60 * 60_000);

  let execCalls = 0;
  let now = 1_764_200_000_000;

  const queue = new WorkstationTaskQueue({
    queuePath: null,
    retryBackoffMs: [10, 20, 30],
    nowFn: () => now,
    executor: async () => {
      execCalls++;
      throw new Error("CDP_EVAL_TIMEOUT: clone page timed out after submit click");
    },
  });

  try {
    const enq = queue.enqueue({
      kind: "create_product",
      idempotencyKey: "create_product:TZ-RC2A-01",
      maxAttempts: 5,
      payload: { skuCode: "TZ-RC2A-01" },
    });
    assert.equal(enq.task.maxAttempts, 1, "non-retryable task must clamp maxAttempts to 1");

    await queue.drain();
    now += 60_000;
    await queue.drain();

    const task = queue.getSnapshot().tasks[0];
    assert.ok(task);
    assert.equal(execCalls, 1, "non-idempotent create_product must never auto-retry");
    assert.equal(task.status, "dead_letter");
  } finally {
    queue.dispose();
  }
});

void test("create_product crash recovery and aborted execution move task to dead_letter instead of requeuing", async () => {
  await withTempDir("wxtz-rc-slice4-crash-", async (dir) => {
    const queuePath = path.join(dir, "queue.json");
    const baseNow = 1_764_200_000_000;
    fs.writeFileSync(
      queuePath,
      JSON.stringify({
        breakerState: "closed",
        tasks: [
          {
            id: "tsk_cp_crash_1",
            kind: "create_product",
            idempotencyKey: "create_product:TZ-CRASH-01",
            payload: { skuCode: "TZ-CRASH-01" },
            status: "running",
            attempts: 1,
            maxAttempts: 3,
            createdAt: baseNow - 5_000,
            updatedAt: baseNow - 1_000,
          },
        ],
      }),
      "utf8",
    );

    let execCalls = 0;
    const recovered = new WorkstationTaskQueue({
      queuePath,
      nowFn: () => baseNow,
      executor: async () => {
        execCalls++;
        return { ok: true };
      },
    });
    try {
      const snap = recovered.getSnapshot();
      assert.equal(snap.tasks.length, 1);
      assert.equal(snap.tasks[0]?.status, "dead_letter");
      assert.equal(snap.tasks[0]?.maxAttempts, 1);
      assert.match(snap.tasks[0]?.lastError ?? "", /死信队列/);

      await recovered.drain();
      assert.equal(execCalls, 0, "crash-recovered create_product must not run automatically");
    } finally {
      recovered.dispose();
    }

    const abortQueue = new WorkstationTaskQueue({
      queuePath: null,
      nowFn: () => baseNow,
      executor: async () => {
        throw new Error("TASK_ABORTED: operator stopped mid-submit");
      },
    });
    try {
      abortQueue.enqueue({
        kind: "create_product",
        idempotencyKey: "create_product:TZ-ABORT-01",
        payload: { skuCode: "TZ-ABORT-01" },
      });
      await abortQueue.drain();
      const t = abortQueue.getSnapshot().tasks[0];
      assert.equal(t?.status, "dead_letter", "aborted non-retryable task must move to dead_letter");
      assert.match(t?.lastError ?? "", /TASK_ABORTED/);
    } finally {
      abortQueue.dispose();
    }
  });
});

void test("dispatch humanConfirmed TTL expires on loadFromDisk, resume, and right before drain execution", async () => {
  await withTempDir("wxtz-rc-slice4-ttl-", async (dir) => {
    const ttlMs = TASK_POLICIES.dispatch.confirmationTtlMs;
    const t0 = 1_764_200_000_000;

    // 1) loadFromDisk expires stale humanConfirmed on both queued and running dispatch tasks
    const reloadPath = path.join(dir, "reload-queue.json");
    fs.writeFileSync(
      reloadPath,
      JSON.stringify({
        breakerState: "closed",
        tasks: [
          {
            id: "tsk_disp_queued_stale",
            kind: "dispatch",
            idempotencyKey: "dispatch:stale-queued",
            payload: { mode: "confirm_once", humanConfirmed: true, humanConfirmedAt: t0 },
            status: "queued",
            attempts: 0,
            maxAttempts: 3,
            createdAt: t0,
            updatedAt: t0,
          },
          {
            id: "tsk_disp_running_stale",
            kind: "dispatch",
            idempotencyKey: "dispatch:stale-running",
            payload: { mode: "confirm_once", humanConfirmed: true },
            status: "running",
            attempts: 1,
            maxAttempts: 3,
            createdAt: t0,
            updatedAt: t0,
          },
        ],
      }),
      "utf8",
    );

    const qReload = new WorkstationTaskQueue({
      queuePath: reloadPath,
      nowFn: () => t0 + ttlMs + 1_000,
      executor: async () => ({ ok: true }),
    });
    try {
      const byId = new Map(qReload.getSnapshot().tasks.map((t) => [t.id, t]));
      const qTask = byId.get("tsk_disp_queued_stale");
      assert.equal(qTask?.payload.humanConfirmed, false);
      assert.equal(qTask?.payload.expiredHumanConfirmation, true);

      const rTask = byId.get("tsk_disp_running_stale");
      assert.equal(rTask?.status, "queued");
      assert.equal(rTask?.requiresReconcileBeforeRetry, true);
      assert.equal(rTask?.payload.reconcileBeforeDispatch, true);
      assert.equal(rTask?.payload.humanConfirmed, false);
      assert.equal(rTask?.payload.expiredHumanConfirmation, true);
    } finally {
      qReload.dispose();
    }

    // 2) resume expires stale humanConfirmed on paused task
    let resumeClock = t0;
    const qResume = new WorkstationTaskQueue({
      queuePath: null,
      nowFn: () => resumeClock,
      executor: async () => {
        throw new Error("[UNAUTHORIZED] cloud session expired");
      },
    });
    try {
      const enq = qResume.enqueue({
        kind: "dispatch",
        idempotencyKey: "dispatch:resume-ttl",
        payload: { mode: "confirm_once", humanConfirmed: true },
      });
      assert.equal(enq.task.payload.humanConfirmedAt, t0, "enqueue must stamp humanConfirmedAt");
      await qResume.drain();
      assert.equal(qResume.getSnapshot().tasks[0]?.status, "paused_auth");

      resumeClock = t0 + ttlMs + 5_000;
      qResume.resume();
      const afterResume = qResume.getSnapshot().tasks[0];
      assert.equal(afterResume?.status, "queued");
      assert.equal(afterResume?.payload.humanConfirmed, false);
      assert.equal(afterResume?.payload.expiredHumanConfirmation, true);
    } finally {
      qResume.dispose();
    }

    // 3) drain checks TTL right before executor (fresh passes true, expired passes false)
    let drainClock = t0;
    const observedPayloads: Array<Record<string, unknown>> = [];
    const qDrain = new WorkstationTaskQueue({
      queuePath: null,
      nowFn: () => drainClock,
      executor: async (task) => {
        observedPayloads.push({ ...task.payload });
        return { ok: true };
      },
    });
    try {
      qDrain.enqueue({
        kind: "dispatch",
        idempotencyKey: "dispatch:fresh",
        payload: { mode: "confirm_once", humanConfirmed: true },
      });
      drainClock = t0 + ttlMs - 1_000;
      await qDrain.drain();
      assert.equal(observedPayloads[0]?.humanConfirmed, true);
      assert.equal(observedPayloads[0]?.expiredHumanConfirmation, undefined);

      qDrain.enqueue({
        kind: "dispatch",
        idempotencyKey: "dispatch:expired-before-exec",
        payload: { mode: "confirm_once", humanConfirmed: true },
      });
      drainClock += ttlMs + 1_000;
      await qDrain.drain();
      assert.equal(observedPayloads[1]?.humanConfirmed, false);
      assert.equal(observedPayloads[1]?.expiredHumanConfirmation, true);
    } finally {
      qDrain.dispose();
    }
  });
});

void test("RC5-d: switch-env atomically syncs rotated prod refreshToken before verifyProbe 502 and config save never downgrades it", async () => {
  await withTempDir("wxtz-rc-slice4-rc5d-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "jwt_prod_expired_v1",
        deviceId: "dev_prod_rc5d",
        deviceRefreshToken: "ref_old_revoked_v1",
        prodEndpointLocked: true,
        autopilotEnabled: false,
      },
      prodProfile: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "jwt_prod_expired_v1",
        deviceId: "dev_prod_rc5d",
        deviceRefreshToken: "ref_old_revoked_v1",
        updatedAt: Date.now() - 60_000,
      },
    });

    let settingsCalls = 0;
    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => {
        settingsCalls++;
        if (settingsCalls === 1) throw new Error("[UNAUTHORIZED] 管理员登录已过期");
        throw new Error("fetch failed: 502 Bad Gateway");
      },
      "admin.refreshSession": () => ({
        token: "jwt_prod_fresh_v2",
        refreshToken: "ref_rotated_valid_v2",
        deviceId: "dev_prod_rc5d",
      }),
    });

    await withWorkstationServer(
      { statePath, queuePath: null, transport: makeTransport(), cloudClient: cloud },
      async ({ ws, req }) => {
        const swRes = await req("/api/workstation/switch-env", { body: { target: "prod" } });
        assert.equal(swRes.status, 502);

        assert.equal(ws.engine.getConfig().cloudAdminToken, "jwt_prod_fresh_v2");
        assert.equal(ws.engine.getConfig().deviceRefreshToken, "ref_rotated_valid_v2");

        const cfgRes = await req("/api/workstation/config", { body: { maxFreightFen: 550 } });
        assert.equal(cfgRes.status, 200);

        const persisted = loadWorkstationState(statePath);
        assert.equal(persisted.config?.deviceRefreshToken, "ref_rotated_valid_v2");
        assert.equal(persisted.config?.cloudAdminToken, "jwt_prod_fresh_v2");
        assert.equal(persisted.prodProfile?.deviceRefreshToken, "ref_rotated_valid_v2");
        assert.equal(persisted.prodProfile?.cloudAdminToken, "jwt_prod_fresh_v2");
      },
    );
  });
});

void test("Shared single-flight refresh prevents concurrent 401 refresh and switch-env from racing on one-time refreshToken", async () => {
  await withTempDir("wxtz-rc-slice4-sf-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "jwt_expired_sf_1",
        deviceId: "dev_sf_1",
        deviceRefreshToken: "ref_once_sf_1",
        prodEndpointLocked: true,
        autopilotEnabled: false,
      },
      prodProfile: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "jwt_expired_sf_1",
        deviceId: "dev_sf_1",
        deviceRefreshToken: "ref_once_sf_1",
        updatedAt: Date.now() - 60_000,
      },
    });

    let refreshCallCount = 0;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let notifyRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>((resolve) => { notifyRefreshStarted = resolve; });

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const targetUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (targetUrl !== DEFAULT_PROD_CLOUD_ENDPOINT_URL) {
        return origFetch(input, init);
      }
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { action?: string; adminToken?: string };
      const jsonResp = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

      if (reqBody.action === "admin.refreshSession") {
        refreshCallCount++;
        notifyRefreshStarted();
        await refreshGate;
        if (refreshCallCount > 1) {
          return jsonResp(401, { ok: false, code: "UNAUTHORIZED", message: "refresh token already rotated" });
        }
        return jsonResp(200, {
          ok: true,
          data: { token: "jwt_fresh_sf_2", refreshToken: "ref_rotated_sf_2", deviceId: "dev_sf_1" },
        });
      }
      if (reqBody.adminToken !== "jwt_fresh_sf_2") {
        return jsonResp(401, { ok: false, code: "UNAUTHORIZED", message: "token expired" });
      }
      if (reqBody.action === "admin.getSettingsSnapshot") {
        return jsonResp(200, { ok: true, data: { doudian: { driver: "ego_cdp" }, alertWebhook: { hasUrl: true } } });
      }
      return jsonResp(200, { ok: true, data: { ok: true, pendingCancelPickupCount: 0 } });
    }) as typeof fetch;

    try {
      await withWorkstationServer(
        {
          statePath,
          queuePath: null,
          transport: makeTransport({
            async runDeltaProbe() {
              return makeDeltaProbe({ ok: true });
            },
          }),
        },
        async ({ req }) => {
          // Kick off background sync-settings (hits 401 -> enters shared refreshSingleFlight)
          const bgPromise = req("/api/workstation/sync-settings", { body: {} });
          await refreshStarted;
          // While refresh is in flight, switch-env also hits 401 and requests refresh
          const swPromise = req("/api/workstation/switch-env", { body: { target: "prod", runSelfCheck: false } });
          await new Promise((r) => setTimeout(r, 30));
          releaseRefresh();

          const [bgRes, swRes] = await Promise.all([bgPromise, swPromise]);
          assert.equal(bgRes.status, 200);
          assert.equal(swRes.status, 200);
          assert.equal(refreshCallCount, 1, "concurrent 401 refresh and switch-env must share one single-flight refreshSession call");

          const persisted = loadWorkstationState(statePath);
          assert.equal(persisted.config?.deviceRefreshToken, "ref_rotated_sf_2");
          assert.equal(persisted.prodProfile?.deviceRefreshToken, "ref_rotated_sf_2");
        },
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

void test("RC6-a & /self-check: cross-stage endpoint switching is rejected with 409 ENV_STAGE_SWITCH_REQUIRED", async () => {
  await withTempDir("wxtz-rc-slice4-rc6a-", async (dir) => {
    const localStatePath = path.join(dir, "local-state.json");
    saveWorkstationState(localStatePath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api",
        cloudAdminToken: "jwt_local_50080",
        prodEndpointLocked: false,
        autopilotEnabled: false,
      },
    });
    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" }, alertWebhook: { hasUrl: true } }),
    });

    await withWorkstationServer(
      { statePath: localStatePath, queuePath: null, transport: makeTransport(), cloudClient: cloud },
      async ({ ws, req }) => {
        ws.taskQueue.pause("paused_manual");
        ws.taskQueue.enqueue({
          kind: "dispatch",
          idempotencyKey: "dispatch:local_drill_01",
          payload: { mode: "full_auto" },
        });

        // /config local -> prod must return 409 ENV_STAGE_SWITCH_REQUIRED
        const cfgRes = await req("/api/workstation/config", {
          body: { cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL },
        });
        assert.equal(cfgRes.status, 409);
        assert.equal(((await cfgRes.json()) as { code: string }).code, "ENV_STAGE_SWITCH_REQUIRED");
        assert.equal(ws.engine.getConfig().cloudEndpointUrl, "http://127.0.0.1:50080/wxtz-api");

        // /self-check local -> prod must return 409 ENV_STAGE_SWITCH_REQUIRED
        const scRes = await req("/api/workstation/self-check", {
          headers: { Origin: "http://127.0.0.1:3880" },
          body: { mode: "light", force: true, cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL },
        });
        assert.equal(scRes.status, 409);
        assert.equal(((await scRes.json()) as { code: string }).code, "ENV_STAGE_SWITCH_REQUIRED");
        assert.equal(ws.engine.getConfig().cloudEndpointUrl, "http://127.0.0.1:50080/wxtz-api");
      },
    );

    // Unlocked prod -> local on /config and /self-check must also return 409 ENV_STAGE_SWITCH_REQUIRED
    const unlockedProdStatePath = path.join(dir, "unlocked-prod-state.json");
    saveWorkstationState(unlockedProdStatePath, {
      config: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "jwt_prod_unlocked",
        prodEndpointLocked: false,
        autopilotEnabled: false,
      },
    });
    await withWorkstationServer(
      { statePath: unlockedProdStatePath, queuePath: null, transport: makeTransport(), cloudClient: cloud },
      async ({ ws, req }) => {
        const cfgRes = await req("/api/workstation/config", {
          body: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api" },
        });
        assert.equal(cfgRes.status, 409);
        assert.equal(((await cfgRes.json()) as { code: string }).code, "ENV_STAGE_SWITCH_REQUIRED");

        const scRes = await req("/api/workstation/self-check", {
          headers: { Origin: "http://127.0.0.1:3880" },
          body: { mode: "light", force: true, cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api" },
        });
        assert.equal(scRes.status, 409);
        assert.equal(((await scRes.json()) as { code: string }).code, "ENV_STAGE_SWITCH_REQUIRED");
        assert.equal(ws.engine.getConfig().cloudEndpointUrl, DEFAULT_PROD_CLOUD_ENDPOINT_URL);
      },
    );
  });
});

void test("Task executor validates create_product spec via validateDoudianListingDraft before invoking browser transport", async () => {
  let cloneCalls = 0;
  await withWorkstationServer(
    {
      queuePath: null,
      dispatchCheckpointPath: null,
      incidentsDir: null,
      doudianOrigin: "http://127.0.0.1:3905",
      initialConfig: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api" },
      transport: makeTransport({
        async executeCloneListing() {
          cloneCalls++;
          throw new Error("should not reach executeCloneListing for invalid draft");
        },
      }),
    },
    async ({ ws }) => {
      ws.taskQueue.enqueue({
        kind: "create_product",
        idempotencyKey: "create_product:invalid-draft",
        payload: { spec: { skuCode: "BAD-SKU", title: "", skus: [] } },
      });
      await ws.taskQueue.drain();
      const task = ws.taskQueue.getSnapshot().tasks[0];
      assert.equal(cloneCalls, 0);
      assert.equal(task?.status, "dead_letter");
      assert.ok(task?.lastError && task.lastError.length > 0);
    },
  );
});
