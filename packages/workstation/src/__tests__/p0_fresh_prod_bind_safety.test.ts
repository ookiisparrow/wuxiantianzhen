import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { DEFAULT_PROD_CLOUD_ENDPOINT_URL } from "../server.ts";
import { loadWorkstationState, saveWorkstationState } from "../stateStore.ts";
import { makeDeltaProbe, makeMockCloud, makeTransport, withTempDir, withWorkstationServer } from "./_helpers.ts";

interface SwitchProdResp {
  ok: boolean;
  code?: string;
  data?: {
    target: string;
    snapshot: {
      cloudEnvStage: string;
      config: {
        cloudEndpointUrl: string;
        autopilotEnabled: boolean;
        autopilotMode: string;
      };
    };
  };
}

function makeHealthyTransport() {
  return makeTransport({
    async runDeltaProbe() {
      return makeDeltaProbe({ ok: true, stockUpOrders: 0, aftersaleWaitAuditCount: 0 });
    },
  });
}

function makeProdCloud(onCall?: (action: string) => void) {
  return makeMockCloud(
    {
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" }, alertWebhook: { hasUrl: true } }),
      "admin.refreshSession": () => ({
        token: "prod_jwt_refreshed",
        refreshToken: "prod_ref_rotated",
        deviceId: "dev_fresh_ref",
      }),
      "admin.workstationHeartbeat": () => ({ ok: true, pendingCancelPickupCount: 0 }),
    },
    (action) => {
      onCall?.(action);
    },
  );
}

test("1. Fresh prod bind with omitted autopilot fields defaults to disabled confirm_once in snapshot and prodProfile", async () => {
  await withTempDir("wxtz-p0-fresh-prod-", async (dir) => {
    const stateDefaultPath = path.join(dir, "default.json");
    saveWorkstationState(stateDefaultPath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        cloudAdminToken: "local_tok",
      },
    });
    await withWorkstationServer(
      { statePath: stateDefaultPath, queuePath: null, transport: makeHealthyTransport(), cloudClient: makeProdCloud() },
      async ({ req }) => {
        const res = await req("/api/workstation/switch-env", {
          body: { target: "prod", cloudAdminToken: "prod_tok_fresh_1", runSelfCheck: false },
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as SwitchProdResp;
        assert.equal(json.ok, true);
        assert.equal(json.data?.snapshot.cloudEnvStage, "prod");
        assert.equal(json.data?.snapshot.config.autopilotEnabled, false);
        assert.equal(json.data?.snapshot.config.autopilotMode, "confirm_once");

        const persisted = loadWorkstationState(stateDefaultPath);
        assert.equal(persisted.prodProfile?.autopilotEnabled, false);
        assert.equal(persisted.prodProfile?.autopilotMode, "confirm_once");
      },
    );

    const stateLocalFullAutoPath = path.join(dir, "local-full-auto.json");
    saveWorkstationState(stateLocalFullAutoPath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        cloudAdminToken: "local_tok",
        autopilotEnabled: true,
        autopilotMode: "full_auto",
      },
    });
    await withWorkstationServer(
      { statePath: stateLocalFullAutoPath, queuePath: null, transport: makeHealthyTransport(), cloudClient: makeProdCloud() },
      async ({ req }) => {
        const res = await req("/api/workstation/switch-env", {
          body: { target: "prod", cloudAdminToken: "prod_tok_fresh_2", runSelfCheck: false },
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as SwitchProdResp;
        assert.equal(json.ok, true);
        assert.equal(json.data?.snapshot.config.autopilotEnabled, false);
        assert.equal(json.data?.snapshot.config.autopilotMode, "confirm_once");

        const persisted = loadWorkstationState(stateLocalFullAutoPath);
        assert.equal(persisted.prodProfile?.autopilotEnabled, false);
        assert.equal(persisted.prodProfile?.autopilotMode, "confirm_once");
      },
    );

    const stateRefreshFreshPath = path.join(dir, "refresh-fresh.json");
    saveWorkstationState(stateRefreshFreshPath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        cloudAdminToken: "local_tok",
        autopilotEnabled: true,
        autopilotMode: "full_auto",
      },
    });
    await withWorkstationServer(
      { statePath: stateRefreshFreshPath, queuePath: null, transport: makeHealthyTransport(), cloudClient: makeProdCloud() },
      async ({ req }) => {
        const res = await req("/api/workstation/switch-env", {
          body: {
            target: "prod",
            deviceId: "dev_fresh_ref",
            deviceRefreshToken: "prod_ref_initial",
            runSelfCheck: false,
          },
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as SwitchProdResp;
        assert.equal(json.ok, true);
        assert.equal(json.data?.snapshot.config.autopilotEnabled, false);
        assert.equal(json.data?.snapshot.config.autopilotMode, "confirm_once");

        const persisted = loadWorkstationState(stateRefreshFreshPath);
        assert.equal(persisted.prodProfile?.autopilotEnabled, false);
        assert.equal(persisted.prodProfile?.autopilotMode, "confirm_once");
      },
    );
  });
});

test("2. Explicit autopilotMode is respected, empty string falls back to confirm_once, and invalid/non-string autopilotMode returns 400", async () => {
  await withTempDir("wxtz-p0-mode-validation-", async (dir) => {
    for (const mode of ["full_auto", "confirm_once", "assist_fill"] as const) {
      const statePath = path.join(dir, `explicit-${mode}.json`);
      saveWorkstationState(statePath, {
        config: {
          cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
          cloudAdminToken: "local_tok",
          autopilotMode: mode === "full_auto" ? "assist_fill" : "full_auto",
        },
      });
      await withWorkstationServer(
        { statePath, queuePath: null, transport: makeHealthyTransport(), cloudClient: makeProdCloud() },
        async ({ req }) => {
          const res = await req("/api/workstation/switch-env", {
            body: {
              target: "prod",
              cloudAdminToken: "prod_tok_mode",
              autopilotMode: mode,
              runSelfCheck: false,
            },
          });
          assert.equal(res.status, 200);
          const json = (await res.json()) as SwitchProdResp;
          assert.equal(json.data?.snapshot.config.autopilotEnabled, false);
          assert.equal(json.data?.snapshot.config.autopilotMode, mode);
          const persisted = loadWorkstationState(statePath);
          assert.equal(persisted.prodProfile?.autopilotEnabled, false);
          assert.equal(persisted.prodProfile?.autopilotMode, mode);
        },
      );
    }

    const emptyModePath = path.join(dir, "empty-mode.json");
    saveWorkstationState(emptyModePath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        cloudAdminToken: "local_tok",
        autopilotMode: "full_auto",
      },
    });
    await withWorkstationServer(
      { statePath: emptyModePath, queuePath: null, transport: makeHealthyTransport(), cloudClient: makeProdCloud() },
      async ({ req }) => {
        const res = await req("/api/workstation/switch-env", {
          body: {
            target: "prod",
            cloudAdminToken: "prod_tok_empty_mode",
            autopilotMode: "",
            runSelfCheck: false,
          },
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as SwitchProdResp;
        assert.equal(json.data?.snapshot.config.autopilotEnabled, false);
        assert.equal(json.data?.snapshot.config.autopilotMode, "confirm_once");
        assert.equal(loadWorkstationState(emptyModePath).prodProfile?.autopilotMode, "confirm_once");
      },
    );

    const invalidModePath = path.join(dir, "invalid-mode.json");
    saveWorkstationState(invalidModePath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        cloudAdminToken: "local_tok",
      },
    });
    const cloudCalls: string[] = [];
    await withWorkstationServer(
      {
        statePath: invalidModePath,
        queuePath: null,
        transport: makeHealthyTransport(),
        cloudClient: makeProdCloud((action) => cloudCalls.push(action)),
      },
      async ({ req }) => {
        for (const badMode of ["invalid_mode", "observe_only", 123, true, null, { mode: "full_auto" }]) {
          const res = await req("/api/workstation/switch-env", {
            body: {
              target: "prod",
              cloudAdminToken: "prod_tok_never_used",
              autopilotMode: badMode,
              runSelfCheck: false,
            },
          });
          assert.equal(res.status, 400, `expected 400 for autopilotMode=${JSON.stringify(badMode)}`);
          const json = (await res.json()) as SwitchProdResp;
          assert.equal(json.ok, false);
        }
        assert.deepEqual(cloudCalls, []);
        const persisted = loadWorkstationState(invalidModePath);
        assert.equal(persisted.config?.cloudEndpointUrl, "http://127.0.0.1:3880/wxtz-api");
        assert.equal(persisted.prodProfile, undefined);
      },
    );
  });
});

test("3. Explicit autopilotEnabled=true or ensureAutopilot=true enables autopilot while keeping confirm_once unless full_auto is passed", async () => {
  await withTempDir("wxtz-p0-explicit-enable-", async (dir) => {
    const cases: Array<{ label: string; body: Record<string, unknown>; expectedMode: string }> = [
      {
        label: "autopilotEnabled-only",
        body: { target: "prod", cloudAdminToken: "prod_tok_1", autopilotEnabled: true, runSelfCheck: false },
        expectedMode: "confirm_once",
      },
      {
        label: "ensureAutopilot-only",
        body: { target: "prod", cloudAdminToken: "prod_tok_2", ensureAutopilot: true, runSelfCheck: false },
        expectedMode: "confirm_once",
      },
      {
        label: "ensureAutopilot-with-full-auto",
        body: {
          target: "prod",
          cloudAdminToken: "prod_tok_3",
          ensureAutopilot: true,
          autopilotMode: "full_auto",
          runSelfCheck: false,
        },
        expectedMode: "full_auto",
      },
    ];

    for (const c of cases) {
      const statePath = path.join(dir, `${c.label}.json`);
      saveWorkstationState(statePath, {
        config: {
          cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
          cloudAdminToken: "local_tok",
          autopilotEnabled: false,
          autopilotMode: "full_auto",
        },
      });
      await withWorkstationServer(
        { statePath, queuePath: null, transport: makeHealthyTransport(), cloudClient: makeProdCloud() },
        async ({ req }) => {
          const res = await req("/api/workstation/switch-env", { body: c.body });
          assert.equal(res.status, 200, c.label);
          const json = (await res.json()) as SwitchProdResp;
          assert.equal(json.data?.snapshot.config.autopilotEnabled, true, c.label);
          assert.equal(json.data?.snapshot.config.autopilotMode, c.expectedMode, c.label);
          const persisted = loadWorkstationState(statePath);
          assert.equal(persisted.prodProfile?.autopilotEnabled, true, c.label);
          assert.equal(persisted.prodProfile?.autopilotMode, c.expectedMode, c.label);
        },
      );
    }
  });
});

test("4. Existing prodProfile restore path preserves saved autopilotEnabled and autopilotMode across local drift", async () => {
  await withTempDir("wxtz-p0-restore-profile-", async (dir) => {
    const statePath = path.join(dir, "restore.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        cloudAdminToken: "local_tok",
        autopilotEnabled: false,
        autopilotMode: "full_auto",
      },
      prodProfile: {
        cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
        cloudAdminToken: "prod_tok_saved",
        autopilotEnabled: true,
        autopilotMode: "assist_fill",
        updatedAt: Date.now() - 5_000,
      },
    });
    await withWorkstationServer(
      { statePath, queuePath: null, transport: makeHealthyTransport(), cloudClient: makeProdCloud() },
      async ({ req }) => {
        const res = await req("/api/workstation/switch-env", {
          body: { target: "prod", runSelfCheck: false },
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as SwitchProdResp;
        assert.equal(json.data?.snapshot.config.autopilotEnabled, true);
        assert.equal(json.data?.snapshot.config.autopilotMode, "assist_fill");
        const persisted = loadWorkstationState(statePath);
        assert.equal(persisted.prodProfile?.autopilotEnabled, true);
        assert.equal(persisted.prodProfile?.autopilotMode, "assist_fill");
      },
    );
  });
});
