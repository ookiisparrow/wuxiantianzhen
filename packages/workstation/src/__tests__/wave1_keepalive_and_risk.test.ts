import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_OUTBOX_RETRY_BACKOFF_MS,
  formatAlertDeliveryRecord,
  isManualOnlyRiskPause,
} from "../index.ts";
import {
  makeMockCloud,
  makeTransport,
  withEngine,
  withWorkstationServer,
} from "./_helpers.ts";

test("Wave 1 [M7-01]: isManualOnlyRiskPause flags online-post mutating rpc/dom captcha as manualOnly=true and keeps readonly self_check_address / 403 auto-recoverable", () => {
  assert.equal(
    isManualOnlyRiskPause({
      kind: "captcha",
      triggerSource: "executeOnlinePostGroup:rpcPhase3",
      reason: "vc_is_render detected",
    }),
    true,
    "Mutating online post rpcPhase3 with vc_is_render must require manual intervention",
  );
  assert.equal(
    isManualOnlyRiskPause({
      kind: "captcha",
      triggerSource: "executeOnlinePostGroup:domPhase3",
      reason: "http_429 rate limited",
    }),
    true,
    "Mutating online post domPhase3 must require manual intervention",
  );
  assert.equal(
    isManualOnlyRiskPause({
      kind: "captcha",
      triggerSource: "self_check_address_probe",
      reason: "http_403 temporarily blocked",
    }),
    false,
    "Readonly self_check_address_probe with HTTP 403 must NOT permanently lock as manualOnly",
  );
  assert.equal(
    isManualOnlyRiskPause({
      kind: "captcha",
      triggerSource: "capturePassiveJson:orders",
      reason: "http_403 request blocked",
    }),
    false,
    "Readonly order capture with HTTP 403 must stay auto-recoverable",
  );
});

test("Wave 1 [M7-04]: formatAlertDeliveryRecord reports no_url / disabled as failed delivery and outbox retry horizon exceeds 1 hour", () => {
  const noUrl = formatAlertDeliveryRecord("making_refund", { sent: false, skippedReason: "no_url" }, 1_765_000_000_000);
  assert.equal(noUrl.action, "failed", "Missing local webhook URL must surface as alertDeliveryFailed rather than silent ignore");

  const disabled = formatAlertDeliveryRecord("cloud_cron_stale", { sent: false, skippedReason: "disabled" }, 1_765_000_000_000);
  assert.equal(disabled.action, "failed", "Disabled local webhook must surface as alertDeliveryFailed");

  const totalBackoffMs = DEFAULT_OUTBOX_RETRY_BACKOFF_MS.reduce((sum, ms) => sum + ms, 0);
  assert.ok(totalBackoffMs >= 60 * 60_000, `Outbox retry horizon should cover >= 1h outage, got ${totalBackoffMs}ms`);
});

test("Wave 1 [M8-10]: prodEndpointLocked blocks empty cloudAdminToken wipe via /api/workstation/config", async () => {
  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
    "admin.workstationHeartbeat": () => ({ ok: true }),
  });
  await withWorkstationServer(
    {
      cloudClient: cloud,
      transport: makeTransport(),
      initialConfig: {
        cloudEndpointUrl: "https://prod.example.com/wxtz-api",
        cloudAdminToken: "prod-jwt-token-keep",
        deviceId: "dev_prod_01",
        deviceRefreshToken: "ref_prod_01",
        prodEndpointLocked: true,
        autopilotEnabled: false,
      },
    },
    async ({ req, ws }) => {
      const res = await req("/api/workstation/config", {
        headers: { Origin: "http://127.0.0.1:3880" },
        body: { cloudAdminToken: "" },
      });
      assert.equal(res.status, 409, "Wiping prod cloudAdminToken while prodEndpointLocked=true must be rejected with 409");
      assert.equal(ws.engine.getConfig().cloudAdminToken, "prod-jwt-token-keep");
    },
  );
});

test("Wave 1 [M7-02 / M7-05 / M6-02]: browser recovery resets consecutiveBrowserFailures; standby keeps heartbeatTimer alive; midnight & healthy uptime auto-clear stale daily_slot_exhausted and restart_storm cards", async () => {
  let nowMs = Date.parse("2026-12-16T10:00:00+08:00");
  let recoverCalls = 0;
  let deltaFail = true;
  const cloud = makeMockCloud({
    "admin.workstationHeartbeat": () => ({ ok: true }),
  });

  await withEngine(
    {
      cloud,
      nowFn: () => nowMs,
      transport: makeTransport({
        async drainFrontierEvents() {
          if (deltaFail) throw new Error("ego-browser 脚本执行超时 (15000ms)");
          return { installed: true, wsReadyState: 1, events: [] };
        },
        async recoverBrowserNetwork() {
          recoverCalls++;
          return { recovered: true, stage: "app_restart", detail: "restarted" };
        },
      }),
      initialConfig: {
        cloudEndpointUrl: "https://prod.example.com/wxtz-api",
        cloudAdminToken: "tok_prod_alive",
        autopilotEnabled: false,
      },
    },
    async ({ engine }) => {
      // M7-05: Even when autopilotEnabled=false, heartbeatTimer stays scheduled when cloud credentials exist.
      const intern = engine as unknown as {
        st: {
          heartbeatTimer?: unknown;
          consecutiveBrowserFailures: number;
          exceptions: Array<{ kind: string; severity: string; title: string; detail: string; createdAt: number }>;
        };
      };
      assert.ok(intern.st.heartbeatTimer, "Standby workstation with cloud credentials must keep heartbeatTimer alive");

      // M7-02: 3 consecutive browser failures trigger recovery; successful recovery must reset consecutiveBrowserFailures to 0.
      engine.updateConfig({ autopilotEnabled: true });
      for (let i = 0; i < 3; i++) {
        await engine.pollFrontierPush();
      }
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(recoverCalls, 1);
      assert.equal(intern.st.consecutiveBrowserFailures, 0, "Successful browser recovery must reset consecutiveBrowserFailures to 0");

      // M6-02: Stale daily_slot_exhausted from previous CST day and old restart_storm auto-clear on heartbeat/midnight.
      engine.recordStartupWarning("工作站短时重启风暴告警", "10 分钟内重启 5 次", {
        kind: "restart_storm",
        severity: "critical",
        entityKey: "restart_storm",
      });
      intern.st.exceptions.push({
        kind: "daily_slot_exhausted",
        severity: "critical",
        title: "2026-12-15 定时发件连续失败 3 次，当日已停跑",
        detail: "今日 定时发件（dispatch）已连续失败 3 次并达到上限",
        createdAt: Date.parse("2026-12-15T16:00:00+08:00"),
      });
      nowMs += 20 * 60_000;
      deltaFail = false;
      await engine.sendCloudHeartbeat();
      assert.equal(
        engine.getSnapshot().exceptions.some((e) => e.kind === "daily_slot_exhausted"),
        false,
        "Previous day daily_slot_exhausted must auto-clear after CST midnight",
      );
      assert.equal(
        engine.getSnapshot().exceptions.some((e) => e.kind === "restart_storm"),
        false,
        "restart_storm card must auto-clear after healthy stability window",
      );
    },
  );
});
