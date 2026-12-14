import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { DEFAULT_PROD_CLOUD_ENDPOINT_URL } from "../server.ts";
import { saveWorkstationState } from "../stateStore.ts";
import { makeMockCloud, makeTransport, withTempDir, withWorkstationServer } from "./_helpers.ts";

void test("RC6-a: POST /api/workstation/config 在存在待执行任务时不得绕过 switch-env 直接切换云端环境阶段", async () => {
  await withTempDir("wxtz-repro-rc6a-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    saveWorkstationState(statePath, {
      config: {
        cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api",
        cloudAdminToken: "jwt_local_50080",
        prodEndpointLocked: false,
        autopilotEnabled: false,
      },
    });

    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
    });

    await withWorkstationServer(
      { statePath, queuePath: null, transport: makeTransport(), cloudClient: cloud },
      async ({ ws, req }) => {
        ws.taskQueue.pause("paused_manual");
        ws.taskQueue.enqueue({
          kind: "dispatch",
          idempotencyKey: "dispatch:local_drill_01",
          payload: { mode: "full_auto" },
        });

        const res = await req("/api/workstation/config", {
          body: { cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL },
        });

        assert.equal(
          res.status,
          409,
          "/config 不应允许在绕开 switch-env 门禁（待跑队列/WAL/运行时槽位隔离）的情况下直接跨阶段切换云端环境",
        );
      },
    );
  });
});
