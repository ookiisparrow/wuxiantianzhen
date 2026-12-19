import assert from "node:assert/strict";
import http from "node:http";
import type net from "node:net";
import test from "node:test";
import {
  DEFAULT_ALERT_WEBHOOK_COOLDOWN_MS,
  RiskForensicsStore,
  WorkstationAlertNotifier,
} from "../index.ts";
import {
  makeDeltaProbe,
  makeMockCloud,
  makeTransport,
  withEngine,
  withTempDir,
  withWorkstationServer,
} from "./_helpers.ts";

interface CapturedWebhookHit {
  url: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

async function withLoopbackWebhookServer<T>(
  fn: (ctx: {
    baseUrl: string;
    hits: CapturedWebhookHit[];
    setResponseStatus: (status: number) => void;
    waitForHits: (count: number, timeoutMs?: number) => Promise<void>;
  }) => Promise<T>,
): Promise<T> {
  const hits: CapturedWebhookHit[] = [];
  let responseStatus = 200;
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {}
      hits.push({
        url: req.url ?? "/",
        method: req.method ?? "POST",
        headers: req.headers,
        body,
      });
      res.writeHead(responseStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: responseStatus >= 200 && responseStatus < 300 }));
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as net.AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const waitForHits = async (count: number, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (hits.length < count && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(hits.length >= count, `Expected at least ${count} webhook hits, got ${hits.length}`);
  };
  try {
    return await fn({
      baseUrl,
      hits,
      setResponseStatus: (s) => {
        responseStatus = s;
      },
      waitForHits,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("WorkstationAlertNotifier: real loopback delivery for Feishu/WeCom/DingTalk/Bark/custom, redaction, cooldown, concurrent dedup, SIM block, and error safety", async () => {
  await withLoopbackWebhookServer(async ({ baseUrl, hits, setResponseStatus }) => {
    let nowMs = 1_765_000_000_000;

    const directNotifier = new WorkstationAlertNotifier({
      nowFn: () => nowMs,
      isSimOnly: () => false,
    });

    const customRes = await directNotifier.send({
      webhookUrl: `${baseUrl}/hook/custom-secret`,
      kind: "risk_captcha",
      severity: "critical",
      title: "抖店触发验证 13812345678",
      message: "检测到令牌 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.sig123456 与手机 13987654321",
      shopId: "D1",
    });
    assert.equal(customRes.sent, true);
    assert.equal(customRes.provider, "custom");
    assert.equal(customRes.status, 200);
    assert.equal(hits.length, 1);
    const customPayload = JSON.stringify(hits[0]!.body);
    assert.doesNotMatch(customPayload, /13812345678|13987654321|eyJhbGci/);
    assert.match(customPayload, /138\*\*\*\*5678/);
    assert.match(customPayload, /139\*\*\*\*4321/);
    assert.match(customPayload, /\[REDACTED_JWT\]/);
    assert.equal(hits[0]!.body.event, "risk_captcha");
    assert.equal(hits[0]!.body.severity, "critical");
    assert.equal(hits[0]!.body.shopId, "D1");

    nowMs += DEFAULT_ALERT_WEBHOOK_COOLDOWN_MS - 1_000;
    const cooled = await directNotifier.send({
      webhookUrl: `${baseUrl}/hook/custom-secret`,
      kind: "risk_captcha",
      severity: "critical",
      title: "repeat",
      message: "should be deduplicated",
    });
    assert.deepEqual(cooled, { sent: false, skippedReason: "cooldown" });
    assert.equal(hits.length, 1);

    const barkRes = await directNotifier.send({
      webhookUrl: `${baseUrl}/bark/push`,
      kind: "making_refund",
      severity: "critical",
      title: "制作中退单",
      message: "订单 6948001 申请退单",
    });
    assert.equal(barkRes.sent, true);
    assert.equal(barkRes.provider, "bark");
    assert.equal(hits.length, 2);
    assert.equal(hits[1]!.body.group, "wxtz-workstation");
    assert.equal(hits[1]!.body.level, "timeSensitive");
    assert.equal(hits[1]!.body.title, "[紧急] 制作中退单");

    nowMs += 2_000;
    const afterCooldown = await directNotifier.send({
      webhookUrl: `${baseUrl}/hook/custom-secret`,
      kind: "risk_captcha",
      severity: "critical",
      title: "after cooldown",
      message: "sent again",
    });
    assert.equal(afterCooldown.sent, true);
    assert.equal(hits.length, 3);

    const bypassed = await directNotifier.send({
      webhookUrl: `${baseUrl}/hook/custom-secret`,
      enabled: false,
      kind: "risk_captcha",
      severity: "info",
      title: "test bypass",
      message: "bypassed",
      bypassCooldown: true,
    });
    assert.equal(bypassed.sent, true);
    assert.equal(hits.length, 4);

    const hitsBeforeBurst = hits.length;
    const burstResults = await Promise.all(
      [0, 1, 2].map(() =>
        directNotifier.send({
          webhookUrl: `${baseUrl}/hook/concurrent`,
          kind: "concurrent_burst",
          severity: "critical",
          title: "burst",
          message: "concurrent same kind",
        }),
      ),
    );
    assert.equal(hits.length, hitsBeforeBurst + 1);
    assert.deepEqual(
      burstResults.map((r) => r.sent),
      [true, false, false],
    );
    assert.deepEqual(burstResults[1], { sent: false, skippedReason: "cooldown" });
    assert.deepEqual(burstResults[2], { sent: false, skippedReason: "cooldown" });

    const routedUrls: string[] = [];
    const routedNotifier = new WorkstationAlertNotifier({
      nowFn: () => nowMs,
      isSimOnly: () => false,
      fetchImpl: (input, init) => {
        const target = String(input);
        routedUrls.push(target);
        return globalThis.fetch(`${baseUrl}/proxy?orig=${encodeURIComponent(target)}`, init);
      },
    });

    const feishu = await routedNotifier.send({
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/secret-feishu-key",
      kind: "k_feishu",
      severity: "warn",
      title: "飞书告警",
      message: "内容",
    });
    assert.equal(feishu.sent, true);
    assert.equal(feishu.provider, "feishu");
    assert.equal(hits[hits.length - 1]!.body.msg_type, "text");

    const wecom = await routedNotifier.send({
      webhookUrl: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=secret-wecom-key",
      kind: "k_wecom",
      severity: "warn",
      title: "企微告警",
      message: "内容",
    });
    assert.equal(wecom.sent, true);
    assert.equal(wecom.provider, "wecom");
    assert.equal(hits[hits.length - 1]!.body.msgtype, "text");

    const dingtalk = await routedNotifier.send({
      webhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=secret-ding-key",
      kind: "k_ding",
      severity: "info",
      title: "钉钉日报",
      message: "内容",
    });
    assert.equal(dingtalk.sent, true);
    assert.equal(dingtalk.provider, "dingtalk");
    assert.equal(hits[hits.length - 1]!.body.msgtype, "text");
    assert.equal(routedUrls.length, 3);

    assert.deepEqual(
      await directNotifier.send({ webhookUrl: `${baseUrl}/hook`, enabled: false, kind: "k_dis", severity: "info", title: "t", message: "m" }),
      { sent: false, skippedReason: "disabled" },
    );
    assert.deepEqual(
      await directNotifier.send({ webhookUrl: "   ", kind: "k_empty", severity: "info", title: "t", message: "m" }),
      { sent: false, skippedReason: "no_url" },
    );
    const inv = await directNotifier.send({ webhookUrl: "http://evil.example.com/hook", kind: "k_inv", severity: "info", title: "t", message: "m" });
    assert.equal(inv.sent, false);
    assert.equal(inv.skippedReason, "invalid_url");

    const simNotifier = new WorkstationAlertNotifier({
      nowFn: () => nowMs,
      isSimOnly: () => true,
    });
    const simBlocked = await simNotifier.send({
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/secret-feishu-key",
      kind: "k_sim_ext",
      severity: "critical",
      title: "blocked",
      message: "blocked",
    });
    assert.deepEqual(simBlocked, { sent: false, skippedReason: "sim_blocked" });

    const simLoopback = await simNotifier.send({
      webhookUrl: `${baseUrl}/sim-local`,
      kind: "k_sim_local",
      severity: "info",
      title: "allowed",
      message: "loopback allowed in sim mode",
    });
    assert.equal(simLoopback.sent, true);

    nowMs += 61_000;
    setResponseStatus(502);
    const errHttp = await directNotifier.send({
      webhookUrl: `${baseUrl}/hook-502`,
      kind: "k_502",
      severity: "warn",
      title: "http fail",
      message: "fail",
    });
    assert.equal(errHttp.sent, false);
    assert.equal(errHttp.status, 502);
    assert.match(errHttp.error ?? "", /502/);

    const throwingNotifier = new WorkstationAlertNotifier({
      isSimOnly: () => false,
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED 13800001111");
      },
    });
    const errNet = await throwingNotifier.send({
      webhookUrl: `${baseUrl}/hook-throw`,
      kind: "k_throw",
      severity: "warn",
      title: "net fail",
      message: "fail",
    });
    assert.equal(errNet.sent, false);
    assert.match(errNet.error ?? "", /138\*\*\*\*1111/);
    assert.doesNotMatch(errNet.error ?? "", /13800001111/);
  });
});

test("Server HTTP API: alertWebhookUrl config validation, snapshot masking, forensic scrubbing, and POST /api/workstation/alert/test", async () => {
  await withLoopbackWebhookServer(async ({ baseUrl, hits }) => {
    await withTempDir("wxtz-alert-srv-", async (dir) => {
      const incidentsDir = `${dir}/incidents`;
      const prevSim = process.env.WXTZ_SIM_ONLY;
      delete process.env.WXTZ_SIM_ONLY;
      try {
        await withWorkstationServer(
          {
            transport: makeTransport({
              async runDeltaProbe() {
                return makeDeltaProbe({ ok: false, captchaDetected: true });
              },
            }),
            incidentsDir,
            initialConfig: {
              alertWebhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/super-secret-token-999",
            },
          },
          async ({ req, ws }) => {
            const statusRes = await req("/api/workstation/status");
            assert.equal(statusRes.status, 200);
            const statusJson = (await statusRes.json()) as { ok: boolean; data: { config: Record<string, unknown> } };
            assert.equal(statusJson.data.config.hasAlertWebhook, true);
            assert.equal(statusJson.data.config.alertWebhookUrl, undefined);
            assert.equal(typeof statusJson.data.config.alertWebhookMasked, "string");
            assert.doesNotMatch(String(statusJson.data.config.alertWebhookMasked), /super-secret-token-999/);
            assert.match(String(statusJson.data.config.alertWebhookMasked), /^https:\/\/open\.feishu\.cn\//);

            await ws.engine.runDeltaProbe();
            const incidents = ws.forensics.listRecentIncidents(5);
            assert.ok(incidents.length >= 1);
            assert.equal(incidents[0]!.configSnapshot.alertWebhookUrl, undefined);
            assert.doesNotMatch(JSON.stringify(incidents[0]!.configSnapshot), /super-secret-token-999/);

            const badUrlRes = await req("/api/workstation/config", {
              body: { alertWebhookUrl: "http://evil.example.com/hook" },
            });
            assert.equal(badUrlRes.status, 400);

            const badBoolRes = await req("/api/workstation/config", {
              body: { alertWebhookEnabled: "yes" },
            });
            assert.equal(badBoolRes.status, 400);

            const loopbackHook = `${baseUrl}/hook/workstation-secret-xyz`;
            const okCfgRes = await req("/api/workstation/config", {
              body: { alertWebhookUrl: loopbackHook, alertWebhookEnabled: true },
            });
            assert.equal(okCfgRes.status, 200);
            const okCfgJson = (await okCfgRes.json()) as { data: { config: Record<string, unknown> } };
            assert.equal(okCfgJson.data.config.alertWebhookUrl, undefined);
            assert.equal(okCfgJson.data.config.hasAlertWebhook, true);
            assert.doesNotMatch(String(okCfgJson.data.config.alertWebhookMasked), /workstation-secret-xyz/);

            const badTestRes = await req("/api/workstation/alert/test", {
              body: { webhookUrl: "http://not-allowed.example.com/test" },
            });
            assert.equal(badTestRes.status, 400);

            const testRes = await req("/api/workstation/alert/test", { body: {} });
            assert.equal(testRes.status, 200);
            const testJson = (await testRes.json()) as { ok: boolean; data: { sent: boolean; provider: string; status: number } };
            assert.equal(testJson.ok, true);
            assert.equal(testJson.data.sent, true);
            assert.equal(testJson.data.provider, "custom");
            assert.equal(testJson.data.status, 200);
            assert.equal(hits.length, 1);
            assert.equal(hits[0]!.body.event, "test");
            assert.equal(hits[0]!.body.severity, "info");
            assert.match(String(hits[0]!.body.title), /手机推送测试/);

            const clearRes = await req("/api/workstation/config", { body: { alertWebhookUrl: "" } });
            assert.equal(clearRes.status, 200);
            const clearJson = (await clearRes.json()) as { data: { config: Record<string, unknown> } };
            assert.equal(clearJson.data.config.hasAlertWebhook, false);
            assert.equal(clearJson.data.config.alertWebhookMasked, "");
          },
        );
      } finally {
        if (prevSim !== undefined) process.env.WXTZ_SIM_ONLY = prevSim;
      }
    });
  });
});

test("AutopilotEngine alerts: risk_captcha, risk_auth_expired, making_refund, 3x browser_disconnected (with reset), dispatch_done, and reconcile_done", async () => {
  await withLoopbackWebhookServer(async ({ baseUrl, hits, waitForHits }) => {
    let nowMs = 1_765_100_000_000;
    const webhookUrl = `${baseUrl}/engine-alerts`;
    const notifier = new WorkstationAlertNotifier({
      nowFn: () => nowMs,
      isSimOnly: () => false,
    });

    let probeOutcome: "fail" | "ok" | "captcha" | "auth" = "fail";
    const forensics = new RiskForensicsStore({ incidentsDir: null });

    await withEngine(
      {
        forensics,
        alertNotifier: notifier,
        nowFn: () => nowMs,
        initialConfig: {
          alertWebhookUrl: webhookUrl,
          alertWebhookEnabled: true,
          doudianShopId: "D1",
        },
        transport: makeTransport({
          async runDeltaProbe() {
            if (probeOutcome === "ok") return makeDeltaProbe({ ok: true });
            if (probeOutcome === "captcha") return makeDeltaProbe({ ok: false, captchaDetected: true });
            if (probeOutcome === "auth") return makeDeltaProbe({ ok: false, authRedirected: true });
            return makeDeltaProbe({ ok: false });
          },
        }),
      },
      async ({ engine }) => {
        await engine.runDeltaProbe();
        await engine.runDeltaProbe();
        probeOutcome = "ok";
        await engine.runDeltaProbe();
        probeOutcome = "fail";
        await engine.runDeltaProbe();
        await engine.runDeltaProbe();
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(hits.length, 0);

        await engine.runDeltaProbe();
        await waitForHits(1);
        assert.equal(hits[0]!.body.event, "browser_disconnected");
        assert.equal(hits[0]!.body.severity, "critical");
        assert.match(String(hits[0]!.body.message), /连续 3 次/);

        probeOutcome = "captcha";
        await engine.runDeltaProbe();
        await waitForHits(2);
        assert.equal(hits[1]!.body.event, "risk_captcha");
        assert.equal(hits[1]!.body.severity, "critical");

        const incs = forensics.listRecentIncidents(5);
        assert.equal(incs[0]!.configSnapshot.alertWebhookUrl, undefined);

        engine.clearRiskPause();
        probeOutcome = "auth";
        await engine.runDeltaProbe();
        await waitForHits(3);
        assert.equal(hits[2]!.body.event, "risk_auth_expired");
        assert.equal(hits[2]!.body.severity, "critical");
      },
    );

    let failReadonly = false;
    let dispatchCount = 2;
    await withEngine(
      {
        alertNotifier: new WorkstationAlertNotifier({ nowFn: () => nowMs, isSimOnly: () => false }),
        nowFn: () => nowMs,
        initialConfig: {
          alertWebhookUrl: webhookUrl,
          alertWebhookEnabled: true,
          enableAutoStockCruise: false,
          autoCancelUnpickedRefunds: false,
        },
        transport: makeTransport({
          async capturePassiveJson() {
            if (failReadonly) throw new Error("无法启动 ego-browser: ECONNREFUSED");
            return { pageUrl: "https://fxg.jinritemai.com", finalUrl: "https://fxg.jinritemai.com", authRedirected: false, captchaDetected: false, responses: [] };
          },
        }),
        adapterOverrides: {
          async pullOrdersAndAftersales() {
            return {
              driver: "ego_cdp",
              ordersCount: 3,
              aftersalesCount: 1,
              skippedClosedAftersales: 0,
              highRiskMakingRefunds: ["694800001111"],
            };
          },
          async executeDispatchWave() {
            return {
              driver: "ego_cdp",
              dispatchedWeavers: dispatchCount,
              capturedWaybills: dispatchCount,
              blockedExceptions: 0,
              details: [],
            };
          },
          async reconcileParcelsAndBills() {
            return {
              driver: "ego_cdp",
              newlyPickedUp: 4,
              newlySigned: 2,
              pickupScheduledOnly: 1,
              anomaliesReported: 0,
              billsReconciled: 4,
              billsNotFound: 0,
            };
          },
        },
      },
      async ({ engine }) => {
        const before = hits.length;
        await engine.runOrdersAndStockCruise({ pullOnly: true });
        await waitForHits(before + 1);
        assert.equal(hits[before]!.body.event, "making_refund");
        assert.equal(hits[before]!.body.severity, "critical");

        await engine.executeDispatchWave({ dryRunReset: true });
        dispatchCount = 0;
        await engine.executeDispatchWave();
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(hits.length, before + 1);

        dispatchCount = 2;
        await engine.executeDispatchWave();
        await waitForHits(before + 2);
        assert.equal(hits[before + 1]!.body.event, "dispatch_done");
        assert.equal(hits[before + 1]!.body.severity, "info");
        assert.match(String(hits[before + 1]!.body.message), /成功发件 2 位织女/);

        await engine.reconcileParcelsAndBills();
        await waitForHits(before + 3);
        assert.equal(hits[before + 2]!.body.event, "reconcile_done");
        assert.equal(hits[before + 2]!.body.severity, "info");
        assert.match(String(hits[before + 2]!.body.message), /新实揽 4，签收 2，异常 0，回填运费 4/);

        nowMs += 61_000;
        failReadonly = true;
        for (let i = 0; i < 3; i++) {
          await assert.rejects(() => engine.runReadonlySixPageSweep(), /ECONNREFUSED/);
        }
        await waitForHits(before + 4);
        assert.equal(hits[before + 3]!.body.event, "browser_disconnected");
        assert.equal(hits[before + 3]!.body.severity, "critical");
      },
    );
  });
});

test("AutopilotEngine sendCloudHeartbeat: sends expected payload, standby on disable/stop, redacts/bounds riskReason, skips without token, and swallows NOT_FOUND", async () => {
  const calls: Array<{ action: string; payload: Record<string, unknown> }> = [];
  let failWithNotFound = false;

  const cloud = makeMockCloud(
    {
      "admin.workstationHeartbeat": (payload) => {
        if (failWithNotFound) throw new Error("[NOT_FOUND] Unknown cloud action: admin.workstationHeartbeat");
        return { ok: true, received: payload };
      },
    },
    (action, payload) => {
      calls.push({ action, payload });
    },
  );

  await withEngine(
    {
      cloud,
      transport: makeTransport({
        async runDeltaProbe() {
          return makeDeltaProbe({ ok: false, captchaDetected: true });
        },
      }),
      initialConfig: {
        doudianShopId: "D1",
        cloudAdminToken: "",
        autopilotEnabled: false,
        alertWebhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/abc123",
      },
    },
    async ({ engine }) => {
      assert.equal(await engine.sendCloudHeartbeat(), false);
      assert.equal(calls.length, 0);

      engine.updateConfig({ cloudAdminToken: "admin-jwt-token", autopilotEnabled: true });
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(calls.length >= 1);
      assert.equal(calls[0]!.action, "admin.workstationHeartbeat");
      assert.deepEqual(calls[0]!.payload, {
        shopId: "D1",
        autopilotEnabled: true,
        running: false,
        phase: "idle",
        riskPaused: false,
        hasAlertWebhook: true,
      });

      const beforeDisable = calls.length;
      engine.updateConfig({ autopilotEnabled: false });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(calls.length, beforeDisable + 1);
      assert.equal(calls[beforeDisable]!.payload.autopilotEnabled, false);

      engine.updateConfig({ autopilotEnabled: true });
      await new Promise((r) => setTimeout(r, 30));
      const beforeStop = calls.length;
      engine.stop();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(calls.length, beforeStop + 1);
      assert.equal(calls[beforeStop]!.payload.autopilotEnabled, false);

      await engine.runDeltaProbe();
      const before = calls.length;
      assert.equal(await engine.sendCloudHeartbeat(), true);
      assert.equal(calls.length, before + 1);
      const riskPayload: Record<string, unknown> = calls[before]!.payload;
      assert.equal(riskPayload.riskPaused, true);
      assert.equal(typeof riskPayload.riskReason, "string");
      assert.ok(String(riskPayload.riskReason).length > 0);

      failWithNotFound = true;
      assert.equal(await engine.sendCloudHeartbeat(), false);
    },
  );

  failWithNotFound = false;
  const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.sig123456";
  const rawLongReason = `滑块触发 手机 13812345678 令牌 ${fakeJwt} ${"详情".repeat(200)}`;
  assert.ok(rawLongReason.length > 400);

  await withEngine(
    {
      cloud,
      initialConfig: {
        doudianShopId: "D1",
        cloudAdminToken: "admin-jwt-token",
        autopilotEnabled: false,
      },
      initialRiskPaused: {
        kind: "captcha",
        reason: rawLongReason,
        pausedAt: 1_765_000_000_000,
      },
    },
    async ({ engine }) => {
      const before = calls.length;
      assert.equal(await engine.sendCloudHeartbeat(), true);
      assert.equal(calls.length, before + 1);
      const sentReason = String(calls[before]!.payload.riskReason ?? "");
      assert.ok(sentReason.length > 0 && sentReason.length <= 300);
      assert.doesNotMatch(sentReason, /13812345678|eyJhbGci/);
      assert.match(sentReason, /138\*\*\*\*5678/);
      assert.match(sentReason, /\[REDACTED_JWT\]/);
    },
  );
});
