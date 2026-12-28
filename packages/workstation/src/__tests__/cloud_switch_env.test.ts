import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { WorkstationExceptionCard } from "../autopilotEngine.ts";
import { DEFAULT_PROD_CLOUD_ENDPOINT_URL, migrateLegacyWorkstationStateIfNeeded } from "../server.ts";
import { loadWorkstationState, saveWorkstationState, upsertDispatchCheckpoint } from "../stateStore.ts";
import { makeDeltaProbe, makeMockCloud, makeTransport, withTempDir, withWorkstationServer } from "./_helpers.ts";

function makeHealthyTransport() {
  return makeTransport({
    async runDeltaProbe() {
      return makeDeltaProbe({ ok: true, stockUpOrders: 0, aftersaleWaitAuditCount: 0 });
    },
  });
}

test("1. Boot migration hydrates prodProfile from hijacked :50080 state without copying local JWT", async () => {
  await withTempDir("wxtz-switch-boot-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api",
        cloudAdminToken: "jwt_local_50080_should_not_copy",
        deviceId: "dev_prod_001",
        deviceRefreshToken: "ref_prod_30d_initial",
      },
    });

    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" }, alertWebhook: { hasUrl: true } }),
    });

    await withWorkstationServer(
      { statePath, queuePath: null, transport: makeHealthyTransport(), cloudClient: cloud },
      async ({ req }) => {
        const res = await req("/api/workstation/status");
        assert.equal(res.status, 200);
        const rawBody = await res.text();
        assert.equal(rawBody.includes("ref_prod_30d_initial"), false, "status response must never leak deviceRefreshToken");
        assert.equal(rawBody.includes("jwt_local_50080_should_not_copy"), false, "status response must never leak cloudAdminToken");

        const body = JSON.parse(rawBody) as {
          ok: boolean;
          data: {
            cloudEnvStage: string;
            config: { cloudEndpointUrl: string; prodEndpointLocked?: boolean };
            prodSwitchStatus: {
              prodEndpointUrl: string;
              hasProdToken: boolean;
              hasProdDeviceRefreshToken: boolean;
              prodDeviceId?: string;
              prodEndpointLocked: boolean;
            };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.cloudEnvStage, "local");
        assert.equal(body.data.config.cloudEndpointUrl, "http://127.0.0.1:50080/wxtz-api");
        assert.deepEqual(body.data.prodSwitchStatus, {
          prodEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
          hasProdToken: false,
          hasProdDeviceRefreshToken: true,
          prodDeviceId: "dev_prod_001",
          prodEndpointLocked: true,
        });

        const persisted = loadWorkstationState(statePath);
        assert.ok(persisted.prodProfile, "hydrated prodProfile must be persisted to disk");
        assert.equal(persisted.prodProfile?.cloudEndpointUrl, DEFAULT_PROD_CLOUD_ENDPOINT_URL);
        assert.equal(persisted.prodProfile?.cloudAdminToken, undefined, "local :50080 JWT must NOT be copied to prodProfile");
        assert.equal(persisted.prodProfile?.deviceId, "dev_prod_001");
        assert.equal(persisted.prodProfile?.deviceRefreshToken, "ref_prod_30d_initial");
        assert.ok(typeof persisted.prodProfile?.updatedAt === "number" && persisted.prodProfile.updatedAt > 0);
      },
    );
  });
});

test("2. switch-env target=prod refreshes via refreshSession, persists rotated token, locks prod, purges transient cards, preserves business cards, sends heartbeat & runs light self-check", async () => {
  await withTempDir("wxtz-switch-prod-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api",
        cloudAdminToken: "jwt_local_50080",
        deviceId: "dev_prod_002",
        deviceRefreshToken: "ref_old_token_001",
        prodEndpointLocked: false,
      },
      riskPaused: {
        kind: "auth_expired",
        source: "cloud",
        reason: "旧云端会话已失效",
        pausedAt: Date.now() - 60_000,
      },
    });

    const calledActions: Array<{ action: string; payload: Record<string, unknown> }> = [];
    const cloud = makeMockCloud(
      {
        "admin.refreshSession": (p) => {
          assert.equal(p.deviceId, "dev_prod_002");
          assert.equal(p.refreshToken, "ref_old_token_001");
          return {
            token: "jwt_prod_fresh_002",
            refreshToken: "ref_rotated_002",
            deviceId: "dev_prod_002",
          };
        },
        "admin.getSettingsSnapshot": () => ({
          doudian: { driver: "ego_cdp" },
          alertWebhook: { hasUrl: true },
        }),
        "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
        "admin.overview": () => ({ envStage: "prod", pendingCancelPickupCount: 0 }),
      },
      (action, payload) => {
        calledActions.push({ action, payload });
      },
    );

    await withWorkstationServer(
      { statePath, queuePath: null, transport: makeHealthyTransport(), cloudClient: cloud },
      async ({ ws, req }) => {
        const engineInternals = ws.engine as unknown as {
          st: {
            exceptions: WorkstationExceptionCard[];
            dailySlotFailures: Record<string, { dateKey: string; failures: number; nextRetryAt: number }>;
          };
        };
        engineInternals.st.dailySlotFailures.reconcile = {
          dateKey: "2026-12-13",
          failures: 3,
          nextRetryAt: Date.now() + 60_000,
        };
        engineInternals.st.exceptions.push(
          {
            id: "exc_fetch_failed",
            kind: "system_error",
            severity: "warn",
            title: "同步订单受阻",
            detail: "fetch failed: connect ECONNREFUSED 127.0.0.1:50080",
            sourcePhase: "sync_orders",
            createdAt: Date.now(),
          },
          {
            id: "exc_daily_slot",
            kind: "daily_slot_exhausted",
            severity: "critical",
            title: "2026-12-13 每日对账连续失败 3 次，当日已停跑",
            detail: "今日 每日对账（reconcile）已连续失败 3 次",
            createdAt: Date.now(),
          },
          {
            id: "exc_cloud_auth",
            kind: "auth_expired",
            severity: "critical",
            title: "运营后台登录已过期",
            detail: "旧会话过期",
            createdAt: Date.now(),
          },
          {
            id: "exc_biz_dispatch_ready",
            kind: "dispatch_ready",
            severity: "warn",
            title: "今日 2 位织女待确认发件",
            detail: "请在总控台确认发件波次",
            createdAt: Date.now(),
          },
          {
            id: "exc_biz_wal_stuck",
            kind: "dispatch_wal_stuck",
            severity: "critical",
            title: "发件 WAL 检查点待核销",
            detail: "weaver ZJ26108",
            createdAt: Date.now(),
          },
        );

        const res = await req("/api/workstation/switch-env", {
          body: { target: "prod" },
        });
        assert.equal(res.status, 200);
        const raw = await res.text();
        assert.equal(raw.includes("ref_rotated_002"), false, "switch-env HTTP response must NEVER return deviceRefreshToken");
        assert.equal(raw.includes("ref_old_token_001"), false, "switch-env HTTP response must NEVER return old deviceRefreshToken");

        const json = JSON.parse(raw) as {
          ok: boolean;
          data: {
            target: string;
            cloudEndpointUrl: string;
            cloudAdminToken: string;
            purged: { clearedExceptionsCount: number; resetDailySlots: boolean };
            heartbeatOk: boolean;
            selfCheck: { mode: string; status: string } | null;
            steps: Array<{ id: string; ok: boolean }>;
            snapshot: {
              cloudEnvStage: string;
              riskPaused?: unknown;
              config: { cloudEndpointUrl: string; prodEndpointLocked?: boolean; hasCloudToken: boolean; hasDeviceRefreshToken: boolean };
              prodSwitchStatus: {
                prodEndpointUrl: string;
                hasProdToken: boolean;
                hasProdDeviceRefreshToken: boolean;
                prodDeviceId?: string;
                prodEndpointLocked: boolean;
              };
              exceptions: WorkstationExceptionCard[];
            };
          };
        };

        assert.equal(json.ok, true);
        assert.equal(json.data.target, "prod");
        assert.equal(json.data.cloudEndpointUrl, DEFAULT_PROD_CLOUD_ENDPOINT_URL);
        assert.equal(json.data.cloudAdminToken, "jwt_prod_fresh_002");
        assert.equal(json.data.purged.clearedExceptionsCount, 3);
        assert.equal(json.data.purged.resetDailySlots, true);
        assert.equal(json.data.heartbeatOk, true);
        assert.ok(json.data.selfCheck, "light self-check must run by default");
        assert.equal(json.data.selfCheck?.mode, "light");
        assert.deepEqual(
          json.data.steps.map((s) => s.id),
          ["auth_verify", "bind_and_lock", "purge_transient_errors", "cloud_heartbeat", "light_self_check"],
        );
        assert.equal(json.data.snapshot.cloudEnvStage, "prod");
        assert.equal(json.data.snapshot.riskPaused, undefined, "cloud riskPaused must be cleared");
        assert.equal(json.data.snapshot.config.cloudEndpointUrl, DEFAULT_PROD_CLOUD_ENDPOINT_URL);
        assert.equal(json.data.snapshot.config.prodEndpointLocked, true);
        assert.equal(json.data.snapshot.prodSwitchStatus.hasProdToken, true);
        assert.equal(json.data.snapshot.prodSwitchStatus.hasProdDeviceRefreshToken, true);
        assert.equal(json.data.snapshot.prodSwitchStatus.prodEndpointLocked, true);

        const remainingKinds = json.data.snapshot.exceptions.map((e) => e.kind).sort();
        assert.deepEqual(remainingKinds, ["dispatch_ready", "dispatch_wal_stuck"]);
        assert.deepEqual(engineInternals.st.dailySlotFailures, {});

        assert.ok(calledActions.some((c) => c.action === "admin.refreshSession"));
        assert.ok(calledActions.some((c) => c.action === "admin.workstationHeartbeat"));

        const persisted = loadWorkstationState(statePath);
        assert.equal(persisted.config?.cloudEndpointUrl, DEFAULT_PROD_CLOUD_ENDPOINT_URL);
        assert.equal(persisted.config?.cloudAdminToken, "jwt_prod_fresh_002");
        assert.equal(persisted.config?.deviceRefreshToken, "ref_rotated_002");
        assert.equal(persisted.config?.prodEndpointLocked, true);
        assert.equal(persisted.prodProfile?.cloudEndpointUrl, DEFAULT_PROD_CLOUD_ENDPOINT_URL);
        assert.equal(persisted.prodProfile?.cloudAdminToken, "jwt_prod_fresh_002");
        assert.equal(persisted.prodProfile?.deviceRefreshToken, "ref_rotated_002");
      },
    );
  });
});

test("3. Missing/rejected credentials return 401 PROD_AUTH_REQUIRED without corrupting active config; unreachable network returns 502 CLOUD_UNREACHABLE without wiping prodProfile", async () => {
  await withTempDir("wxtz-switch-errors-", async (dir) => {
    const stateMissingPath = path.join(dir, "missing.json");
    saveWorkstationState(stateMissingPath, {
      config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "local_tok" },
    });
    await withWorkstationServer(
      { statePath: stateMissingPath, queuePath: null, transport: makeHealthyTransport(), cloudClient: makeMockCloud({}) },
      async ({ req }) => {
        const res = await req("/api/workstation/switch-env", { body: { target: "prod" } });
        assert.equal(res.status, 401);
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, "PROD_AUTH_REQUIRED");

        const status = (await (await req("/api/workstation/status")).json()) as {
          data: { config: { cloudEndpointUrl: string } };
        };
        assert.equal(status.data.config.cloudEndpointUrl, "http://127.0.0.1:3880/wxtz-api");
      },
    );

    const stateRejectedPath = path.join(dir, "rejected.json");
    saveWorkstationState(stateRejectedPath, {
      config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "local_tok_keep" },
      prodProfile: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "expired_prod_jwt",
        deviceId: "dev_revoked",
        deviceRefreshToken: "ref_revoked",
        updatedAt: Date.now() - 1000,
      },
    });
    const rejectingCloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => {
        throw new Error("[UNAUTHORIZED] 运营后台登录状态已过期");
      },
      "admin.refreshSession": () => {
        throw new Error("[FORBIDDEN] 设备免密续期凭证已吊销");
      },
    });
    await withWorkstationServer(
      { statePath: stateRejectedPath, queuePath: null, transport: makeHealthyTransport(), cloudClient: rejectingCloud },
      async ({ req }) => {
        const res = await req("/api/workstation/switch-env", { body: { target: "prod" } });
        assert.equal(res.status, 401);
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, "PROD_AUTH_REQUIRED");

        const persisted = loadWorkstationState(stateRejectedPath);
        assert.equal(persisted.config?.cloudEndpointUrl, "http://127.0.0.1:3880/wxtz-api");
        assert.equal(persisted.config?.cloudAdminToken, "local_tok_keep");
        assert.equal(persisted.prodProfile?.cloudAdminToken, undefined, "invalid prod token must be cleared");
        assert.equal(persisted.prodProfile?.deviceRefreshToken, undefined, "revoked refreshToken must be cleared");
      },
    );

    const stateNetPath = path.join(dir, "network.json");
    saveWorkstationState(stateNetPath, {
      config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "local_tok_keep" },
      prodProfile: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        deviceId: "dev_net_ok",
        deviceRefreshToken: "ref_must_survive_502",
        updatedAt: Date.now() - 1000,
      },
    });
    const unreachableCloud = makeMockCloud({
      "admin.refreshSession": () => {
        throw new Error("fetch failed: ECONNRESET");
      },
    });
    await withWorkstationServer(
      { statePath: stateNetPath, queuePath: null, transport: makeHealthyTransport(), cloudClient: unreachableCloud },
      async ({ req }) => {
        const res = await req("/api/workstation/switch-env", { body: { target: "prod" } });
        assert.equal(res.status, 502);
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, "CLOUD_UNREACHABLE");

        const persisted = loadWorkstationState(stateNetPath);
        assert.equal(persisted.config?.cloudEndpointUrl, "http://127.0.0.1:3880/wxtz-api");
        assert.equal(persisted.prodProfile?.deviceRefreshToken, "ref_must_survive_502", "502 must NOT wipe prodProfile");
      },
    );

    const origFetch = globalThis.fetch;
    let directHttpSawProdPost = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const targetUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (targetUrl === DEFAULT_PROD_CLOUD_ENDPOINT_URL) {
        directHttpSawProdPost = true;
        throw new TypeError("fetch failed");
      }
      return origFetch(input, init);
    }) as typeof fetch;
    try {
      await withWorkstationServer(
        { statePath: stateNetPath, queuePath: null, transport: makeHealthyTransport() },
        async ({ req }) => {
          const res = await req("/api/workstation/switch-env", { body: { target: "prod" } });
          assert.equal(res.status, 502);
          const json = (await res.json()) as { ok: boolean; code: string };
          assert.equal(json.code, "CLOUD_UNREACHABLE");
          assert.equal(directHttpSawProdPost, true, "direct HTTP mode must POST to prod endpoint");
          const persisted = loadWorkstationState(stateNetPath);
          assert.equal(persisted.prodProfile?.deviceRefreshToken, "ref_must_survive_502");
        },
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test("4. prodEndpointLocked blocks silent downgrade via self-check (ignored) and config (409 PROD_ENDPOINT_LOCKED)", async () => {
  await withTempDir("wxtz-switch-lock-", async (dir) => {
    const statePath = path.join(dir, "locked.json");
    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" }, alertWebhook: { hasUrl: true } }),
      "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
    });

    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        transport: makeHealthyTransport(),
        cloudClient: cloud,
        initialConfig: {
          cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
          cloudAdminToken: "prod_tok_locked",
          deviceId: "dev_locked",
          deviceRefreshToken: "ref_locked",
          prodEndpointLocked: true,
        },
      },
      async ({ ws, req }) => {
        const scRes = await req("/api/workstation/self-check", {
          headers: { Origin: "http://127.0.0.1:3880" },
          body: {
            mode: "light",
            force: true,
            cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
            cloudAdminToken: "local_hijack_token",
          },
        });
        assert.equal(scRes.status, 200);
        const liveAfterSc = ws.engine.getConfig();
        assert.equal(liveAfterSc.cloudEndpointUrl, DEFAULT_PROD_CLOUD_ENDPOINT_URL);
        assert.equal(liveAfterSc.cloudAdminToken, "prod_tok_locked");

        const cfgRes = await req("/api/workstation/config", {
          body: {
            cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api",
            cloudAdminToken: "local_hijack_token",
          },
        });
        assert.equal(cfgRes.status, 409);
        const cfgJson = (await cfgRes.json()) as { ok: boolean; code: string };
        assert.equal(cfgJson.ok, false);
        assert.equal(cfgJson.code, "PROD_ENDPOINT_LOCKED");
        assert.equal(ws.engine.getConfig().cloudEndpointUrl, DEFAULT_PROD_CLOUD_ENDPOINT_URL);
        assert.equal(ws.engine.getConfig().cloudAdminToken, "prod_tok_locked");

        const prodUpdateRes = await req("/api/workstation/config", {
          body: { cloudAdminToken: "prod_tok_updated" },
        });
        assert.equal(prodUpdateRes.status, 200);
        assert.equal(loadWorkstationState(statePath).prodProfile?.cloudAdminToken, "prod_tok_updated");
      },
    );
  });
});

test("5. switch-env target=local preserves prodProfile and enables 1-click passwordless switch back to prod", async () => {
  await withTempDir("wxtz-switch-roundtrip-", async (dir) => {
    const statePath = path.join(dir, "roundtrip.json");
    let prodProbeCalls = 0;
    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => {
        prodProbeCalls++;
        if (prodProbeCalls === 1) {
          throw new Error("[UNAUTHORIZED] 运营后台登录状态已过期");
        }
        return { doudian: { driver: "ego_cdp" }, alertWebhook: { hasUrl: true } };
      },
      "admin.refreshSession": (p) => {
        assert.equal(p.deviceId, "dev_roundtrip");
        assert.equal(p.refreshToken, "ref_roundtrip_1");
        return {
          token: "prod_tok_roundtrip_2",
          refreshToken: "ref_roundtrip_2",
          deviceId: "dev_roundtrip",
        };
      },
      "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
    });

    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        transport: makeHealthyTransport(),
        cloudClient: cloud,
        initialConfig: {
          cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
          cloudAdminToken: "prod_tok_roundtrip_1",
          deviceId: "dev_roundtrip",
          deviceRefreshToken: "ref_roundtrip_1",
          prodEndpointLocked: true,
        },
      },
      async ({ req }) => {
        const toLocalRes = await req("/api/workstation/switch-env", {
          body: {
            target: "local",
            cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
            cloudAdminToken: "local_dev_jwt",
          },
        });
        assert.equal(toLocalRes.status, 200);
        const toLocalJson = (await toLocalRes.json()) as {
          ok: boolean;
          data: {
            target: string;
            cloudEndpointUrl: string;
            snapshot: {
              cloudEnvStage: string;
              config: { cloudEndpointUrl: string; hasDeviceRefreshToken: boolean };
              prodSwitchStatus: {
                prodEndpointUrl: string;
                hasProdToken: boolean;
                hasProdDeviceRefreshToken: boolean;
                prodDeviceId?: string;
                prodEndpointLocked: boolean;
              };
            };
          };
        };
        assert.equal(toLocalJson.ok, true);
        assert.equal(toLocalJson.data.target, "local");
        assert.equal(toLocalJson.data.cloudEndpointUrl, "http://127.0.0.1:3880/wxtz-api");
        assert.equal(toLocalJson.data.snapshot.cloudEnvStage, "local");
        assert.equal(toLocalJson.data.snapshot.config.hasDeviceRefreshToken, false, "local active config should not carry prod refresh token");
        assert.equal(toLocalJson.data.snapshot.prodSwitchStatus.hasProdDeviceRefreshToken, true, "prodProfile must stay preserved");
        assert.equal(toLocalJson.data.snapshot.prodSwitchStatus.prodDeviceId, "dev_roundtrip");

        const diskAfterLocal = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
          config?: { cloudEndpointUrl?: string; deviceRefreshToken?: string };
          prodProfile?: { cloudEndpointUrl?: string; deviceRefreshToken?: string };
        };
        assert.equal(diskAfterLocal.config?.cloudEndpointUrl, "http://127.0.0.1:3880/wxtz-api");
        assert.equal(diskAfterLocal.prodProfile?.cloudEndpointUrl, DEFAULT_PROD_CLOUD_ENDPOINT_URL);
        assert.equal(diskAfterLocal.prodProfile?.deviceRefreshToken, "ref_roundtrip_1");

        const backProdRes = await req("/api/workstation/switch-env", {
          body: { target: "prod" },
        });
        assert.equal(backProdRes.status, 200);
        const backProdJson = (await backProdRes.json()) as {
          ok: boolean;
          data: {
            target: string;
            cloudEndpointUrl: string;
            cloudAdminToken: string;
            heartbeatOk: boolean;
            snapshot: {
              cloudEnvStage: string;
              prodSwitchStatus: {
                hasProdToken: boolean;
                hasProdDeviceRefreshToken: boolean;
                prodEndpointLocked: boolean;
              };
            };
          };
        };
        assert.equal(backProdJson.ok, true);
        assert.equal(backProdJson.data.target, "prod");
        assert.equal(backProdJson.data.cloudEndpointUrl, DEFAULT_PROD_CLOUD_ENDPOINT_URL);
        assert.equal(backProdJson.data.cloudAdminToken, "prod_tok_roundtrip_2");
        assert.equal(backProdJson.data.heartbeatOk, true);
        assert.equal(backProdJson.data.snapshot.cloudEnvStage, "prod");
        assert.equal(backProdJson.data.snapshot.prodSwitchStatus.hasProdToken, true);
        assert.equal(backProdJson.data.snapshot.prodSwitchStatus.hasProdDeviceRefreshToken, true);
        assert.equal(backProdJson.data.snapshot.prodSwitchStatus.prodEndpointLocked, true);

        const diskAfterProd = loadWorkstationState(statePath);
        assert.equal(diskAfterProd.config?.cloudEndpointUrl, DEFAULT_PROD_CLOUD_ENDPOINT_URL);
        assert.equal(diskAfterProd.config?.deviceRefreshToken, "ref_roundtrip_2");
        assert.equal(diskAfterProd.prodProfile?.deviceRefreshToken, "ref_roundtrip_2");
      },
    );
  });
});

test("6. Live Doudian switch-env pauses live autopilot & stashes prod alerts on local, then restores autopilot & prod alerts while discarding local alerts on return to prod", async () => {
  await withTempDir("wxtz-switch-live-isolation-", async (dir) => {
    const statePath = path.join(dir, "live-iso.json");
    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" }, alertWebhook: { hasUrl: true } }),
      "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
    });

    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        transport: makeHealthyTransport(),
        cloudClient: cloud,
        doudianOrigin: "https://fxg.jinritemai.com",
        initialConfig: {
          cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
          cloudAdminToken: "prod_tok_live_1",
          deviceId: "dev_live_iso",
          deviceRefreshToken: "ref_live_iso_1",
          autopilotEnabled: true,
          autopilotMode: "confirm_once",
          prodEndpointLocked: true,
        },
      },
      async ({ ws, req }) => {
        const engineInternals = ws.engine as unknown as { st: { exceptions: WorkstationExceptionCard[] } };
        engineInternals.st.exceptions.push({
          id: "exc_prod_refund_01",
          kind: "making_refund_alert",
          severity: "critical",
          title: "高危制作中退单 PROD-001",
          detail: "真实正式退单预警",
          createdAt: Date.now(),
        });

        const toLocalRes = await req("/api/workstation/switch-env", {
          body: {
            target: "local",
            cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
            cloudAdminToken: "local_dev_jwt",
          },
        });
        assert.equal(toLocalRes.status, 200);
        const toLocalJson = (await toLocalRes.json()) as {
          ok: boolean;
          data: {
            snapshot: {
              cloudEnvStage: string;
              config: { autopilotEnabled: boolean };
              exceptions: WorkstationExceptionCard[];
            };
          };
        };
        assert.equal(toLocalJson.data.snapshot.cloudEnvStage, "local");
        assert.equal(toLocalJson.data.snapshot.config.autopilotEnabled, false);
        assert.equal(toLocalJson.data.snapshot.exceptions.length, 0);

        const diskOnLocal = loadWorkstationState(statePath);
        assert.equal(diskOnLocal.prodProfile?.autopilotEnabled, true);
        assert.equal(diskOnLocal.prodProfile?.autopilotMode, "confirm_once");

        engineInternals.st.exceptions.push({
          id: "exc_local_fake_01",
          kind: "dispatch_ready",
          severity: "warn",
          title: "本地测试模拟发件就绪",
          detail: "不应带回正式环境",
          createdAt: Date.now(),
        });

        const backProdRes = await req("/api/workstation/switch-env", {
          body: { target: "prod", runSelfCheck: false },
        });
        assert.equal(backProdRes.status, 200);
        const backProdJson = (await backProdRes.json()) as {
          ok: boolean;
          data: {
            purged: { clearedExceptionsCount: number };
            snapshot: {
              cloudEnvStage: string;
              config: { autopilotEnabled: boolean };
              exceptions: WorkstationExceptionCard[];
            };
          };
        };
        assert.equal(backProdJson.data.snapshot.cloudEnvStage, "prod");
        assert.equal(backProdJson.data.snapshot.config.autopilotEnabled, true);
        assert.equal(backProdJson.data.purged.clearedExceptionsCount, 1);
        assert.deepEqual(
          backProdJson.data.snapshot.exceptions.map((e) => e.id),
          ["exc_prod_refund_01"],
        );
      },
    );
  });
});

test("7. migrateLegacyWorkstationStateIfNeeded atomically moves legacy state + companions, upgrades hotfolder path, and is idempotent", async () => {
  await withTempDir("wxtz-migrate-home-", async (dir) => {
    const legacyDir = path.join(dir, ".local-dev");
    const targetDir = path.join(dir, ".wxtz-workstation");
    const legacyStatePath = path.join(legacyDir, "workstation-state.json");
    const targetStatePath = path.join(targetDir, "workstation-state.json");
    const legacyHot = path.join(legacyDir, "csv-hotfolder");
    const targetHot = path.join(targetDir, "csv-hotfolder");
    const legacyOverride = path.join(legacyDir, "locators.override.json");
    const targetOverride = path.join(targetDir, "locators.override.json");

    fs.mkdirSync(legacyDir, { recursive: true });
    saveWorkstationState(legacyStatePath, {
      workstationToken: "ws_tok_migrate_01",
      config: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        csvHotFolderDir: legacyHot,
        deviceId: "dev_migrate_01",
        deviceRefreshToken: "ref_migrate_01",
      },
    });
    fs.writeFileSync(`${legacyStatePath}.queue.json`, JSON.stringify({ tasks: [] }), "utf8");
    fs.writeFileSync(`${legacyStatePath}.dispatch-wal.json`, JSON.stringify({ checkpoints: [] }), "utf8");
    fs.writeFileSync(legacyOverride, JSON.stringify({ version: 1 }), "utf8");

    const first = migrateLegacyWorkstationStateIfNeeded({
      targetStatePath,
      legacyStatePath,
      targetOverridePath: targetOverride,
      legacyOverridePath: legacyOverride,
      targetHotFolderDir: targetHot,
      legacyHotFolderDir: legacyHot,
    });
    assert.equal(first.migrated, true);
    assert.equal(fs.existsSync(targetStatePath), true);
    assert.equal(fs.existsSync(legacyStatePath), false);
    assert.equal(fs.existsSync(`${targetStatePath}.queue.json`), true);
    assert.equal(fs.existsSync(`${legacyStatePath}.queue.json`), false);
    assert.equal(fs.existsSync(`${targetStatePath}.dispatch-wal.json`), true);
    assert.equal(fs.existsSync(`${legacyStatePath}.dispatch-wal.json`), false);
    assert.equal(fs.existsSync(targetOverride), true);
    assert.equal(fs.existsSync(legacyOverride), false);

    const migrated = loadWorkstationState(targetStatePath);
    assert.equal(migrated.workstationToken, "ws_tok_migrate_01");
    assert.equal(migrated.config?.deviceId, "dev_migrate_01");
    assert.equal(migrated.config?.csvHotFolderDir, targetHot);

    saveWorkstationState(legacyStatePath, { workstationToken: "stale_legacy_should_not_overwrite" });
    const second = migrateLegacyWorkstationStateIfNeeded({
      targetStatePath,
      legacyStatePath,
      targetOverridePath: targetOverride,
      legacyOverridePath: legacyOverride,
      targetHotFolderDir: targetHot,
      legacyHotFolderDir: legacyHot,
    });
    assert.equal(second.migrated, false);
    assert.equal(loadWorkstationState(targetStatePath).workstationToken, "ws_tok_migrate_01");
  });
});

test("8. envSlots isolates syncCursors and dailySchedule across prod -> local -> prod switches", async () => {
  await withTempDir("wxtz-env-slots-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "prod_tok_slot_1",
        deviceId: "dev_slot_1",
        deviceRefreshToken: "ref_slot_1",
        autopilotEnabled: false,
      },
      dailySchedule: {
        lastReconcileDateKey: "2026-12-13",
        lastDispatchDateKey: "2026-12-12",
      },
      syncCursors: {
        aftersaleWatermarkSec: 1797062139,
        parcelWatermarkSec: 1796742500,
      },
    });

    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" }, alertWebhook: { hasUrl: true } }),
      "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
    });

    await withWorkstationServer(
      { statePath, queuePath: null, transport: makeHealthyTransport(), cloudClient: cloud },
      async ({ ws, req }) => {
        assert.equal(ws.egoDriver.getSyncCursors().aftersaleWatermarkSec, 1797062139);

        const toLocal = await req("/api/workstation/switch-env", {
          body: {
            target: "local",
            cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
            cloudAdminToken: "local_tok_slot_1",
          },
        });
        assert.equal(toLocal.status, 200);
        assert.equal(ws.egoDriver.getSyncCursors().aftersaleWatermarkSec, undefined);

        ws.egoDriver.setSyncCursors({ aftersaleWatermarkSec: 1800000999, parcelWatermarkSec: 1800000888 });
        ws.engine.swapEnvironmentRuntimeSlot({
          dailySchedule: { lastReconcileDateKey: "2099-01-01" },
        });

        const backProd = await req("/api/workstation/switch-env", {
          body: { target: "prod", runSelfCheck: false },
        });
        assert.equal(backProd.status, 200);
        assert.equal(ws.egoDriver.getSyncCursors().aftersaleWatermarkSec, 1797062139);
        assert.equal(ws.egoDriver.getSyncCursors().parcelWatermarkSec, 1796742500);

        const persisted = loadWorkstationState(statePath);
        assert.equal(persisted.syncCursors?.aftersaleWatermarkSec, 1797062139);
        assert.equal(persisted.dailySchedule?.lastReconcileDateKey, "2026-12-13");
        assert.equal(persisted.envSlots?.prod?.syncCursors?.aftersaleWatermarkSec, 1797062139);
        assert.equal(persisted.envSlots?.prod?.dailySchedule?.lastReconcileDateKey, "2026-12-13");
        assert.equal(persisted.envSlots?.local?.syncCursors?.aftersaleWatermarkSec, 1800000999);
        assert.equal(persisted.envSlots?.local?.dailySchedule?.lastReconcileDateKey, "2099-01-01");
      },
    );
  });
});

test("9. switch-env back to prod preserves prodProfile.autopilotEnabled & autopilotMode when JWT refresh runs", async () => {
  await withTempDir("wxtz-switch-refresh-auto-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "expired_prod_jwt_001",
        deviceId: "dev_refresh_auto",
        deviceRefreshToken: "ref_refresh_auto",
        autopilotEnabled: true,
        autopilotMode: "confirm_once",
      },
    });

    let settingsCalls = 0;
    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => {
        settingsCalls++;
        if (settingsCalls === 1) throw new Error("[UNAUTHORIZED] token expired");
        return { doudian: { driver: "ego_cdp", shipPolicy: "dual" }, alertWebhook: { hasUrl: true } };
      },
      "admin.refreshSession": () => ({
        token: "fresh_prod_jwt_002",
        refreshToken: "ref_refresh_auto_rotated",
        deviceId: "dev_refresh_auto",
      }),
      "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
    });

    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        doudianOrigin: "https://fxg.jinritemai.com",
        transport: makeHealthyTransport(),
        cloudClient: cloud,
      },
      async ({ req }) => {
        const toLocal = await req("/api/workstation/switch-env", {
          body: { target: "local", cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "local_tok" },
        });
        assert.equal(toLocal.status, 200);
        assert.equal((await toLocal.json() as { data: { snapshot: { config: { autopilotEnabled: boolean } } } }).data.snapshot.config.autopilotEnabled, false);

        const backProd = await req("/api/workstation/switch-env", {
          body: { target: "prod", runSelfCheck: false },
        });
        assert.equal(backProd.status, 200);
        const backJson = (await backProd.json()) as {
          ok: boolean;
          data: { snapshot: { config: { autopilotEnabled: boolean; autopilotMode: string } } };
        };
        assert.equal(backJson.data.snapshot.config.autopilotEnabled, true);
        assert.equal(backJson.data.snapshot.config.autopilotMode, "confirm_once");
        const disk = loadWorkstationState(statePath);
        assert.equal(disk.prodProfile?.autopilotEnabled, true);
        assert.equal(disk.prodProfile?.autopilotMode, "confirm_once");
      },
    );
  });
});

test("10. switch-env rejects cross-env switch with 409 when taskQueue has pending tasks or dispatch WAL is unresolved", async () => {
  await withTempDir("wxtz-switch-guard-busy-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const queuePath = path.join(dir, "workstation-state.json.queue.json");
    const walPath = path.join(dir, "workstation-state.json.dispatch-wal.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        cloudAdminToken: "local_tok",
        autopilotEnabled: false,
      },
      prodProfile: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "prod_tok_valid",
        updatedAt: Date.now(),
      },
      riskPaused: {
        kind: "auth_expired",
        source: "cloud",
        reason: "本地演练凭证过期",
        pausedAt: Date.now() - 5_000,
      },
    });
    fs.writeFileSync(
      queuePath,
      JSON.stringify({
        breakerState: "paused_auth",
        tasks: [
          {
            id: "task_local_1",
            kind: "dispatch",
            idempotencyKey: "dispatch_local_1",
            payload: {},
            status: "paused_auth",
            attempts: 1,
            maxAttempts: 3,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
      }),
      "utf8",
    );

    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" }, alertWebhook: { hasUrl: true } }),
      "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
    });

    await withWorkstationServer(
      { statePath, queuePath, dispatchCheckpointPath: walPath, transport: makeHealthyTransport(), cloudClient: cloud },
      async ({ req }) => {
        const blockedByQueue = await req("/api/workstation/switch-env", {
          body: { target: "prod", runSelfCheck: false },
        });
        assert.equal(blockedByQueue.status, 409);
        assert.equal((await blockedByQueue.json() as { code: string }).code, "WORKSTATION_BUSY");
      },
    );

    fs.rmSync(queuePath, { force: true });
    upsertDispatchCheckpoint(walPath, {
      weaverId: "usr_w_wal",
      weaverNo: "ZJ26101",
      targetOrderIds: ["DY-WAL-01"],
      status: "submitting",
      updatedAt: Date.now(),
    });

    await withWorkstationServer(
      { statePath, queuePath: null, dispatchCheckpointPath: walPath, transport: makeHealthyTransport(), cloudClient: cloud },
      async ({ req }) => {
        const blockedByWal = await req("/api/workstation/switch-env", {
          body: { target: "prod", runSelfCheck: false },
        });
        assert.equal(blockedByWal.status, 409);
        assert.equal((await blockedByWal.json() as { code: string }).code, "DISPATCH_WAL_STUCK");
      },
    );
  });
});

test("11. envSlots isolates cloudSettings & processedCsvHashes and switch-env(prod) preserves Doudian captcha cards", async () => {
  await withTempDir("wxtz-switch-isolation-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        cloudAdminToken: "local_tok",
        autopilotEnabled: false,
      },
      prodProfile: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "prod_tok_valid",
        updatedAt: Date.now(),
      },
      cloudSettings: {
        doudian: { driver: "ego_cdp", shipPolicy: "manual" },
        entity: { legalEntityId: "sole_prop", taxBrakeFen: 123_456 },
      },
      processedCsvHashes: { "local_csv_sha256_a": Date.now() },
      riskPaused: {
        kind: "auth_expired",
        source: "cloud",
        reason: "本地云端凭证过期",
        pausedAt: Date.now() - 10_000,
      },
    });

    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({
        doudian: { driver: "ego_cdp", shipPolicy: "dual" },
        entity: { legalEntityId: "sole_prop", taxBrakeFen: 9_500_000 },
        alertWebhook: { hasUrl: true },
      }),
      "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
    });

    await withWorkstationServer(
      { statePath, queuePath: null, transport: makeHealthyTransport(), cloudClient: cloud },
      async ({ ws, req }) => {
        const cards = (ws.engine as unknown as { st: { exceptions: WorkstationExceptionCard[] } }).st.exceptions;
        cards.push({
          id: "ex_doudian_captcha",
          kind: "captcha",
          severity: "critical",
          title: "抖店触发验证",
          detail: "需要人工滑块",
          createdAt: Date.now(),
        });

        const toProd = await req("/api/workstation/switch-env", {
          body: { target: "prod", runSelfCheck: false },
        });
        assert.equal(toProd.status, 200);
        const snap = (await toProd.json() as { data: { snapshot: { exceptions: WorkstationExceptionCard[]; riskPaused?: unknown } } }).data.snapshot;
        assert.equal(snap.riskPaused, undefined);
        assert.equal(snap.exceptions.some((e) => e.id === "ex_doudian_captcha"), true, "Doudian captcha card must survive cloud riskPaused clear");

        const diskOnProd = loadWorkstationState(statePath);
        assert.equal(diskOnProd.processedCsvHashes?.["local_csv_sha256_a"], undefined, "local CSV hash must not leak to prod");
        assert.equal(diskOnProd.envSlots?.local?.processedCsvHashes?.["local_csv_sha256_a"] !== undefined, true);
        assert.equal(diskOnProd.cloudSettings?.entity?.taxBrakeFen, 9_500_000);
        assert.equal(diskOnProd.envSlots?.local?.cloudSettings?.entity?.taxBrakeFen, 123_456);
      },
    );
  });
});
