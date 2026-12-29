import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { RiskForensicsStore } from "../ego/riskForensics.ts";
import { createEgoCliTransport, isBrowserNetworkHangError } from "../egoDriver.ts";
import { DEFAULT_PROD_CLOUD_ENDPOINT_URL, loadWorkstationState, saveWorkstationState } from "../stateStore.ts";
import { createFakeEgoBin, makeDeltaProbe, makeMockAdapter, makeMockCloud, makeTransport, withTempDir, withTestBrowserLock, withWorkstationServer } from "./_helpers.ts";

test("Sleep-wake resilience: read-only delta probe retries once after OS sleep jump; write stock update never retries", async () => {
  await withTempDir("wxtz-sleep-resilience-", async (tmpDir) => {
    const readCountFile = path.join(tmpDir, "read-attempts.txt");
    const fakeReadBin = createFakeEgoBin(tmpDir, "ego-read", `
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => {
  const countFile = ${JSON.stringify(readCountFile)};
  const n = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0) + 1;
  fs.writeFileSync(countFile, String(n), "utf8");
  const out = (s.match(/[^"'\\s]*wxtz-ego-res-[^"'\\s]*\\.json/) || [])[0];
  if (n === 1) {
    setTimeout(() => { process.stderr.write("script timeout after wake\\n"); process.exit(1); }, 90);
    return;
  }
  if (out) {
    fs.writeFileSync(out, JSON.stringify({
      ok: true, checkedAt: Date.now(), durationMs: 25, authRedirected: false, captchaDetected: false,
      bodies: {
        tabCnt: { ok: true, body: { data: { stock_up: 0 } } },
        afCnt: { ok: true, body: { data: { wait_audit_cnt: 0 } } },
        fastTag: { ok: true, body: { data: { total: 0 } } },
        excAggr: { ok: true, body: { data: [] } },
        afPeek: { ok: true, body: { data: { total: 0, items: [] } } },
      },
    }), "utf8");
  }
});
`);

    let clockMs = 1_796_956_000_000;
    let jumped = false;
    const transport = createEgoCliTransport({
      egoBinPath: fakeReadBin,
      persistentSession: false,
      clock: {
        now: () => {
          if (!jumped && fs.existsSync(readCountFile)) {
            jumped = true;
            clockMs += 400_000;
          } else {
            clockMs += 20;
          }
          return clockMs;
        },
        tickMs: 20,
        sleepJumpThresholdMs: 10_000,
        postWakeGraceMs: 5000,
        wakeRetryDelayMs: 10,
      },
    });

    const probe = await transport.runDeltaProbe!();
    assert.equal(probe.ok, true, "read-only delta probe should recover via single post-wake retry");
    assert.equal(Number(fs.readFileSync(readCountFile, "utf8")), 2, "expected exactly 1 retry after sleep interrupt");

    const hangCountFile = path.join(tmpDir, "hang-attempts.txt");
    const fakeHangBin = createFakeEgoBin(tmpDir, "ego-hang", `
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => {
  const countFile = ${JSON.stringify(hangCountFile)};
  const n = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0) + 1;
  fs.writeFileSync(countFile, String(n), "utf8");
  const out = (s.match(/[^"'\\s]*wxtz-ego-res-[^"'\\s]*\\.json/) || [])[0];
  if (n === 1) {
    setInterval(() => {}, 10_000);
    return;
  }
  if (out) {
    fs.writeFileSync(out, JSON.stringify({
      pageUrl: "https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping",
      finalUrl: "https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping",
      authRedirected: false, captchaDetected: false, captureMethod: "direct_fetch",
      responses: [{ url: "https://fxg.jinritemai.com/api/sc/onlinedeliver/settlement/QuerySettlementList", status: 200, body: { code: 0, data: { list: [] } } }],
      pagesCaptured: 1, truncated: false, stopReason: "completed",
    }), "utf8");
  }
});
`);

    let hangClock = 1_796_957_000_000;
    let hangJumped = false;
    const hangTransport = createEgoCliTransport({
      egoBinPath: fakeHangBin,
      persistentSession: false,
      clock: {
        now: () => {
          if (!hangJumped && fs.existsSync(hangCountFile)) {
            hangJumped = true;
            hangClock += 1_500_000;
          } else {
            hangClock += 40;
          }
          return hangClock;
        },
        tickMs: 25,
        sleepJumpThresholdMs: 10_000,
        postWakeGraceMs: 100,
        wakeRetryDelayMs: 10,
      },
    });

    const t0 = Date.now();
    const cap = await hangTransport.capturePassiveJson({
      pageUrl: "https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping",
      urlPatterns: ["/api/sc/onlinedeliver/settlement/QuerySettlementList"],
      maxPages: 60,
      noAutoRecover: true,
    });
    assert.equal(cap.responses.length, 1, "post-wake frozen child should be recycled within grace window and succeed on retry");
    const maxWakeRecycleMs = process.env.CI ? 15_000 : 5_000;
    assert.ok(Date.now() - t0 < maxWakeRecycleMs, "must not wait 300s after wake");
    assert.equal(Number(fs.readFileSync(hangCountFile, "utf8")), 2);

    const writeCountFile = path.join(tmpDir, "write-attempts.txt");
    const fakeWriteBin = createFakeEgoBin(tmpDir, "ego-write", `
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => {
  const countFile = ${JSON.stringify(writeCountFile)};
  const n = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0) + 1;
  fs.writeFileSync(countFile, String(n), "utf8");
  setTimeout(() => { process.stderr.write("write killed after wake\\n"); process.exit(1); }, 90);
});
`);

    let writeClock = 1_796_958_000_000;
    let writeJumped = false;
    const writeTransport = createEgoCliTransport({
      egoBinPath: fakeWriteBin,
      persistentSession: false,
      getCloudEndpointUrl: () => "https://wxtz-prod-001.ap-shanghai.app.tcloudbase.com/wxtz-api",
      clock: {
        now: () => {
          if (!writeJumped && fs.existsSync(writeCountFile)) {
            writeJumped = true;
            writeClock += 400_000;
          } else {
            writeClock += 20;
          }
          return writeClock;
        },
        tickMs: 20,
        sleepJumpThresholdMs: 10_000,
        postWakeGraceMs: 5000,
        wakeRetryDelayMs: 10,
      },
    });

    let writeErr: unknown;
    try {
      await withTestBrowserLock((lockToken) => writeTransport.executeDirectStockUpdate!({
        productId: "3858030749064233873",
        skuId: "1001",
        skuCode: "TZ-SASA-01",
        specDetailIds: "1",
        stepStockNum: 1,
        currentStock: 5,
        targetStock: 4,
        reqToken: "tok_1",
        lockToken,
      }));
    } catch (err) {
      writeErr = err;
    }
    assert.ok(writeErr instanceof Error, "sleep-interrupted write must reject");
    assert.equal(Number(fs.readFileSync(writeCountFile, "utf8")), 1, "write operation must NEVER auto-retry after OS sleep");
    assert.match(writeErr.message, /SYSTEM_SLEEP_INTERRUPTED|休眠/);
    assert.equal(isBrowserNetworkHangError(writeErr), false, "sleep interrupt must not trigger browser network pkill");
  });
});

test("Autopilot clears stale same-phase system_error cards when that phase later succeeds, without clearing other phases", async () => {
  let failReconcile = true;
  let failOrders = true;
  const adapter = makeMockAdapter({
    async reconcileParcelsAndBills() {
      if (failReconcile) throw new Error("ego-browser 脚本执行超时 (300000ms)");
      return { driver: "ego_cdp", newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 1, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 };
    },
    async pullOrdersAndAftersales() {
      if (failOrders) throw new Error("ego-browser 脚本执行超时 (25000ms)");
      return { driver: "ego_cdp", ordersCount: 0, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [] };
    },
  });
  const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport() });
  const engine = new WorkstationAutopilotEngine({
    adapter: adapter as never,
    egoDriver,
    initialConfig: { autopilotEnabled: false, enableAutoStockCruise: false },
  });
  try {
    await assert.rejects(() => engine.reconcileParcelsAndBills());
    await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true }));
    assert.equal(engine.getSnapshot().exceptions.length, 2);

    failReconcile = false;
    await engine.reconcileParcelsAndBills();
    const afterReconcile = engine.getSnapshot().exceptions;
    assert.equal(afterReconcile.length, 1, "reconciling system_error should auto-clear on success");
    assert.match(afterReconcile[0]!.title, /抓单/, "sync_orders system_error must remain until sync_orders succeeds");

    failOrders = false;
    await engine.runOrdersAndStockCruise({ pullOnly: true });
    assert.equal(engine.getSnapshot().exceptions.length, 0, "sync_orders system_error should auto-clear on success");
  } finally {
    engine.dispose();
  }
});

test("Cloud FORBIDDEN auth expiry isolates from Doudian risk forensics, refuses Doudian-only probe clear, and clears on cloud token refresh or cloud probe pass", async () => {
  await withTempDir("wxtz-cloud-auth-pause-", async (tmpDir) => {
    const incidentsDir = path.join(tmpDir, "incidents");
    const statePath = path.join(tmpDir, "workstation-state.json");
    const forensics = new RiskForensicsStore({ incidentsDir });
    let cloudExpired = true;
    let deltaProbeCalls = 0;

    const cloud = {
      async invoke(action: string) {
        if (cloudExpired) throw new Error("[FORBIDDEN] 运营后台登录已过期，请重新登录");
        if (action === "admin.getSettingsSnapshot") return { doudian: { driver: "ego_cdp" } };
        return {};
      },
    };
    const egoDriver = new DoudianEgoCdpDriver({
      transport: makeTransport({
        async runDeltaProbe() {
          deltaProbeCalls++;
          return makeDeltaProbe({ ok: true });
        },
      }),
    });
    const adapter = makeMockAdapter({
      async reconcileParcelsAndBills() {
        await cloud.invoke("admin.importDouyinLogistics");
        return { driver: "ego_cdp", newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 };
      },
    });

    const engine = new WorkstationAutopilotEngine({
      adapter: adapter as never,
      egoDriver,
      cloud: cloud as never,
      forensics,
      initialConfig: { autopilotEnabled: true, cloudAdminToken: "expired_tok", enableAutoStockCruise: false },
      onRiskPausedPersist: (rp) => saveWorkstationState(statePath, { riskPaused: rp }),
    });

    try {
      await assert.rejects(() => engine.reconcileParcelsAndBills(), /运营后台登录已过期/);
      const paused = engine.getSnapshot().riskPaused;
      assert.ok(paused, "cloud auth expiry should pause autopilot");
      assert.equal(paused.kind, "auth_expired");
      assert.equal(paused.source, "cloud", "cloud auth expiry must be tagged source='cloud'");
      assert.equal(forensics.listRecentIncidents(10).length, 0, "cloud JWT expiry must not record a Doudian risk-forensics incident");
      assert.equal(loadWorkstationState(statePath).riskPaused?.source, "cloud", "persisted state must preserve source='cloud'");

      const probeWhileExpired = await engine.probeRiskRecovery();
      assert.equal(probeWhileExpired.recovered, false, "healthy Doudian delta probe must NEVER clear a cloud auth pause");
      assert.equal(probeWhileExpired.reason, "cloud_auth_expired");
      assert.equal(deltaProbeCalls, 0, "cloud auth recovery probe should check cloud, not Doudian");
      assert.ok(engine.getSnapshot().riskPaused, "riskPaused must remain active while cloud token is expired");

      cloudExpired = false;
      const probeAfterCloudBack = await engine.probeRiskRecovery();
      assert.equal(probeAfterCloudBack.recovered, true, "cloud probe succeeding should recover cloud auth pause");
      assert.equal(engine.getSnapshot().riskPaused, undefined);

      cloudExpired = true;
      await assert.rejects(() => engine.reconcileParcelsAndBills(), /运营后台登录已过期/);
      assert.equal(engine.getSnapshot().riskPaused?.source, "cloud");

      engine.updateConfig({ cloudAdminToken: "fresh_jwt_token_value" });
      assert.equal(engine.getSnapshot().riskPaused, undefined, "updating cloudAdminToken should immediately clear cloud auth pause");

      const refreshCloud = {
        async invoke(action: string) {
          if (action === "admin.getSettingsSnapshot") {
            engineRefresh.updateConfig({ cloudAdminToken: "refreshed_tok" });
            return { doudian: { driver: "ego_cdp" } };
          }
          throw Object.assign(new Error("[FORBIDDEN] 缺少运营后台登录凭证"), { authScope: "cloud" });
        },
      };
      const engineRefresh = new WorkstationAutopilotEngine({
        adapter: makeMockAdapter({
          async reconcileParcelsAndBills() {
            await refreshCloud.invoke("admin.importDouyinLogistics");
            return { driver: "ego_cdp", newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 };
          },
        }) as never,
        egoDriver,
        cloud: refreshCloud as never,
        forensics,
        initialConfig: { autopilotEnabled: true, cloudAdminToken: "", deviceRefreshToken: "ref_tok_ok", enableAutoStockCruise: false },
      });
      try {
        await assert.rejects(() => engineRefresh.reconcileParcelsAndBills());
        assert.equal(engineRefresh.getSnapshot().riskPaused?.source, "cloud");
        const rec = await engineRefresh.probeRiskRecovery();
        assert.equal(rec.recovered, true, "probeRiskRecovery must attempt refresh when deviceRefreshToken is present even if cloudAdminToken is empty");
        assert.equal(engineRefresh.getSnapshot().riskPaused, undefined);
        const manualClearLogs = engineRefresh.getSnapshot().recentLogs.filter((l) => l.text.includes("人工已确认解除风控熔断"));
        assert.equal(manualClearLogs.length, 0, "auto refresh during probeRiskRecovery must not double-clear as manual_resume");
      } finally {
        engineRefresh.dispose();
      }
    } finally {
      engine.dispose();
    }
  });
});

test("Digital Twin /stock/manage/edit honors per-item product_id, empty-base fallback, and Auto-WAF heavy budget", async () => {
  const { startDoudianDigitalTwin } = await import("../../../../scripts/sim/doudianDigitalTwin.ts");
  const twin = await startDoudianDigitalTwin({ port: 0, latencyProfile: "zero" });
  try {
    const cfgRes = await fetch(`${twin.origin}/__chaos/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoWaf: { enabled: true, maxReqPer10s: 20, maxReqPer60s: 60, maxHeavyGoodsPer60s: 2, crossEndpointContagionMs: 60_000 } }),
    });
    assert.equal(cfgRes.status, 200);
    const r1 = await fetch(`${twin.origin}/stock/manage/edit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        stock_list: [{ sku_id: "731000000000000101", product_id: "3858030749064233873", stock_base_num: "", stock_incr_num: 2 }],
        scene: "商品管理页-编辑库存",
        appid: 1,
      }),
    });
    const j1 = (await r1.json()) as { code?: number };
    assert.equal(j1.code, 0);
    const p1 = (await (await fetch(`${twin.origin}/product/tproduct/previewOnline?product_id=3858030749064233873`)).json()) as { data?: { spec_prices?: Array<{ stock_num?: number }> } };
    assert.equal(p1.data?.spec_prices?.[0]?.stock_num, 12, "empty stock_base_num must fall back to current stock (10 + 2 = 12)");
    const r2 = await fetch(`${twin.origin}/stock/manage/edit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        stock_list: [{ sku_id: "731000000000000101", product_id: "3858030749064233873", stock_base_num: 12, stock_incr_num: -1 }],
        scene: "商品管理页-编辑库存",
        appid: 1,
      }),
    });
    const j2 = (await r2.json()) as { code?: number };
    assert.ok(Boolean(r2.headers.get("bdturing-verify")) || j2.code === 400012, "third heavy call (/stock/manage/edit) within 60s must trip Digital Twin Auto-WAF heavy budget");
  } finally {
    await twin.close();
  }
});

test("PR-22b: dirty-checked .ext.json, single-generation switch-env writes, WS snapshot parity, and ENOSPC rollback/recovery", async () => {
  await withTempDir("wxtz-pr22b-", async (tmpDir) => {
    const statePath = path.join(tmpDir, "workstation-state.json");
    const extPath = `${statePath}.ext.json`;
    const prodUrl = DEFAULT_PROD_CLOUD_ENDPOINT_URL;
    const localUrl = "http://127.0.0.1:3880/wxtz-api";
    let failWithEnospc = false;
    const writes: Array<{ target: "state" | "ext"; endpoint?: string }> = [];
    const origOpenSync = fs.openSync;
    const origRenameSync = fs.renameSync;
    fs.openSync = ((filePath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
      if (failWithEnospc && String(filePath).includes("workstation-state.json")) {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return origOpenSync(filePath, flags, mode);
    }) as typeof fs.openSync;
    fs.renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
      const targetStr = String(newPath);
      origRenameSync(oldPath, newPath);
      if (targetStr === statePath) {
        const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as { config?: { cloudEndpointUrl?: string } };
        writes.push({ target: "state", endpoint: parsed.config?.cloudEndpointUrl });
      } else if (targetStr === extPath) {
        writes.push({ target: "ext" });
      }
    }) as typeof fs.renameSync;

    const readWsSnapshot = (baseUrl: string, token: string) =>
      new Promise<{ type: string; data: Record<string, unknown> }>((resolve, reject) => {
        const parsed = new URL(baseUrl);
        const key = crypto.randomBytes(16).toString("base64");
        const req = http.request({
          hostname: parsed.hostname,
          port: parsed.port,
          path: `/?token=${encodeURIComponent(token)}`,
          headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13" },
        });
        req.on("error", reject);
        req.on("upgrade", (_res, socket, head) => {
          let buf = head;
          const tryParse = () => {
            if (buf.length < 2) return;
            let len = buf[1]! & 0x7f;
            let off = 2;
            if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
            else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
            if (buf.length < off + len) return;
            const msg = JSON.parse(buf.subarray(off, off + len).toString("utf8")) as { type: string; data: Record<string, unknown> };
            socket.destroy();
            resolve(msg);
          };
          socket.on("data", (chunk: Buffer) => { buf = Buffer.concat([buf, chunk]); tryParse(); });
          tryParse();
        });
        req.end();
      });

    try {
      const cloud = makeMockCloud({
        "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" }, alertWebhook: { hasUrl: true } }),
        "admin.workstationHeartbeat": () => ({ ok: true }),
      });
      await withWorkstationServer(
        {
          statePath,
          queuePath: null,
          dispatchCheckpointPath: null,
          cloudClient: cloud,
          transport: makeTransport(),
          initialConfig: { cloudEndpointUrl: prodUrl, cloudAdminToken: "tok_prod", autopilotEnabled: false, enableFrontierPush: false, enableAutoStockCruise: false },
        },
        async ({ baseUrl, ws, req }) => {
          assert.equal(writes.filter((w) => w.target === "state").length, 1);
          assert.equal(writes.filter((w) => w.target === "ext").length, 1);

          // Non-ext config change writes state once and skips unchanged .ext.json
          writes.splice(0);
          const cfgRes = await req("/api/workstation/config", { method: "POST", body: { syncIntervalMin: 25 } });
          assert.equal(cfgRes.status, 200);
          assert.deepEqual(writes, [{ target: "state", endpoint: prodUrl }]);

          // No-op config POST performs zero writes
          writes.splice(0);
          const noopRes = await req("/api/workstation/config", { method: "POST", body: { syncIntervalMin: 25 } });
          assert.equal(noopRes.status, 200);
          assert.equal(writes.length, 0);

          // Seed env-scoped ext slot (learnedProductIdBySku) and verify dirty .ext.json write
          writes.splice(0);
          ws.egoDriver.setLearnedProductIds({ "TZ-PROD-22B": "39990022" });
          (ws.engine as unknown as { opts: { onDeltaProbePersist?: (s: unknown) => void } }).opts.onDeltaProbePersist?.(makeDeltaProbe({ ok: true }));
          assert.equal(writes.filter((w) => w.target === "state").length, 1);
          assert.equal(writes.filter((w) => w.target === "ext").length, 0, "delta probe must not rewrite unchanged .ext.json");

          // switch-env prod -> local writes state exactly once (no half-committed torn generation)
          writes.splice(0);
          const swLocal = await req("/api/workstation/switch-env", {
            method: "POST",
            body: { target: "local", cloudEndpointUrl: localUrl, cloudAdminToken: "tok_local", runSelfCheck: false },
          });
          assert.equal(swLocal.status, 200);
          assert.equal(writes.filter((w) => w.target === "state").length, 1, "switch-env(local) must emit exactly 1 atomic state generation");
          assert.equal(writes.find((w) => w.target === "state")?.endpoint, localUrl);
          assert.equal(writes.filter((w) => w.target === "ext").length, 1, "envExtSlots changed so .ext.json updates once");

          // WS initial snapshot format remains intact after 0-client ticks
          const wsMsg = await readWsSnapshot(baseUrl, ws.workstationToken);
          assert.equal(wsMsg.type, "workstation_state");
          assert.equal(wsMsg.data.cloudEnvStage, "local");
          assert.ok(wsMsg.data.prodSwitchStatus && wsMsg.data.envSlots && wsMsg.data.shopProfiles && wsMsg.data.shopBindings);

          // ENOSPC on switch-env leaves prior generation intact (including dirty .ext.json) and surfaces state_save failure
          ws.egoDriver.setLearnedProductIds({ "TZ-LOCAL-22B": "38880022" });
          const prevStateRaw = fs.readFileSync(statePath, "utf8");
          const prevExtRaw = fs.readFileSync(extPath, "utf8");
          writes.splice(0);
          failWithEnospc = true;
          const swProdEnospc = await req("/api/workstation/switch-env", {
            method: "POST",
            body: { target: "prod", cloudEndpointUrl: prodUrl, cloudAdminToken: "tok_prod", runSelfCheck: false },
          });
          assert.equal(swProdEnospc.status, 200);
          assert.equal(writes.length, 0, "ENOSPC must not commit state.json or advance .ext.json");
          assert.equal(fs.readFileSync(statePath, "utf8"), prevStateRaw);
          assert.equal(fs.readFileSync(extPath, "utf8"), prevExtRaw);
          assert.ok(
            ws.engine.getSnapshot().exceptions.some((e) => e.title.includes("持久化") || e.detail.includes("写入失败")),
            "ENOSPC must surface persistence failure card",
          );

          // Clearing ENOSPC allows subsequent persistence to recover cleanly and flush deferred .ext.json
          failWithEnospc = false;
          const recoverRes = await req("/api/workstation/config", { method: "POST", body: { syncIntervalMin: 30 } });
          assert.equal(recoverRes.status, 200);
          assert.equal(loadWorkstationState(statePath).config?.cloudEndpointUrl, prodUrl);
          assert.equal(loadWorkstationState(statePath).config?.syncIntervalMin, 30);
          assert.equal(writes.filter((w) => w.target === "ext").length, 1, "previously deferred ext write must flush on recovery");
          assert.match(fs.readFileSync(extPath, "utf8"), /TZ-LOCAL-22B/);
        },
      );
    } finally {
      fs.openSync = origOpenSync;
      fs.renameSync = origRenameSync;
    }
  });
});

test("BP14-C2 (#233): persistNow returns false on .ext.json failure, withDeferredPersist preserves cfgOverride and skips flush on throw", async () => {
  await withTempDir("wxtz-bp14-c2-", async (tmpDir) => {
    const statePath = path.join(tmpDir, "workstation-state.json");
    const extPath = `${statePath}.ext.json`;
    let failExtWrite = false;
    const writes: Array<{ target: "state" | "ext"; syncIntervalMin?: number }> = [];
    const origOpenSync = fs.openSync;
    const origRenameSync = fs.renameSync;
    fs.openSync = ((filePath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
      if (failExtWrite && String(filePath).includes(".ext.json")) {
        throw Object.assign(new Error("EACCES: permission denied on ext.json"), { code: "EACCES" });
      }
      return origOpenSync(filePath, flags, mode);
    }) as typeof fs.openSync;
    fs.renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
      const targetStr = String(newPath);
      origRenameSync(oldPath, newPath);
      if (targetStr === statePath) {
        const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as { config?: { syncIntervalMin?: number } };
        writes.push({ target: "state", syncIntervalMin: parsed.config?.syncIntervalMin });
      } else if (targetStr === extPath) {
        writes.push({ target: "ext" });
      }
    }) as typeof fs.renameSync;

    try {
      await withWorkstationServer(
        {
          statePath,
          queuePath: null,
          dispatchCheckpointPath: null,
          cloudClient: makeMockCloud({}),
          transport: makeTransport(),
          initialConfig: {
            cloudEndpointUrl: DEFAULT_PROD_CLOUD_ENDPOINT_URL,
            cloudAdminToken: "tok_prod",
            syncIntervalMin: 15,
            autopilotEnabled: false,
            enableFrontierPush: false,
            enableAutoStockCruise: false,
          },
        },
        async ({ ws, req }) => {
          // 1) .ext.json write failure must return false (not ok=true) and remain dirty for retry
          writes.splice(0);
          failExtWrite = true;
          ws.egoDriver.setLearnedProductIds({ "TZ-EXT-FAIL": "40001111" });
          const swRes = await req("/api/workstation/switch-env", {
            method: "POST",
            body: { target: "local", cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "tok_local", runSelfCheck: false },
          });
          assert.equal(swRes.status, 200);
          assert.equal(writes.filter((w) => w.target === "ext").length, 0);
          const extFailOk = ws.persistNow();
          assert.equal(extFailOk, false, "persistNow must return false when .ext.json write fails");
          assert.doesNotMatch(fs.readFileSync(extPath, "utf8"), /TZ-EXT-FAIL/);
          assert.ok(
            ws.engine.getSnapshot().exceptions.some((e) => e.detail.includes(".ext.json") && e.detail.includes("EACCES")),
            "ext.json failure must record persistence failure exception",
          );

          // Recovery retries dirty .ext.json and returns true; next call skips unchanged .ext.json
          writes.splice(0);
          failExtWrite = false;
          assert.equal(ws.persistNow(), true, "persistNow must return true once .ext.json write recovers");
          assert.equal(writes.filter((w) => w.target === "ext").length, 1);
          assert.match(fs.readFileSync(extPath, "utf8"), /TZ-EXT-FAIL/);
          writes.splice(0);
          assert.equal(ws.persistNow(), true);
          assert.equal(writes.filter((w) => w.target === "ext").length, 0, "clean .ext.json must not be rewritten");

          // 2) withDeferredPersist preserves cfgOverride even if a later bare persistNow() runs inside the block
          writes.splice(0);
          const baseCfg = ws.engine.getConfig();
          const overrideCfg = { ...baseCfg, syncIntervalMin: 42 };
          ws.withDeferredPersist(() => {
            assert.equal(ws.persistNow(overrideCfg), true);
            assert.equal(ws.persistNow(), true);
            assert.equal(writes.length, 0, "writes must remain deferred inside callback");
          });
          assert.equal(writes.filter((w) => w.target === "state").length, 1);
          assert.equal(loadWorkstationState(statePath).config?.syncIntervalMin, 42, "deferred cfgOverride must be flushed on exit");

          // Later cfgOverride within same deferred scope wins over earlier one
          writes.splice(0);
          ws.withDeferredPersist(() => {
            ws.persistNow({ ...baseCfg, syncIntervalMin: 43 });
            ws.persistNow({ ...baseCfg, syncIntervalMin: 44 });
          });
          assert.equal(writes.filter((w) => w.target === "state").length, 1);
          assert.equal(loadWorkstationState(statePath).config?.syncIntervalMin, 44);

          // 3) Throwing inside withDeferredPersist clears deferred flag/override and skips flush
          writes.splice(0);
          assert.throws(() => {
            ws.withDeferredPersist(() => {
              ws.persistNow({ ...baseCfg, syncIntervalMin: 77 });
              throw new Error("partial mutation failed");
            });
          }, /partial mutation failed/);
          assert.equal(writes.length, 0, "withDeferredPersist must not flush when fn() throws");
          assert.equal(loadWorkstationState(statePath).config?.syncIntervalMin, 44);

          // Subsequent clean deferred scope must not flush stale state from the thrown call
          ws.withDeferredPersist(() => undefined);
          assert.equal(writes.length, 0, "thrown deferred state must be cleared without leaking into next call");

          // 4) Nested withDeferredPersist: caught inner throw rolls back only inner deferred override
          writes.splice(0);
          ws.withDeferredPersist(() => {
            ws.persistNow({ ...baseCfg, syncIntervalMin: 55 });
            assert.throws(() => {
              ws.withDeferredPersist(() => {
                ws.persistNow({ ...baseCfg, syncIntervalMin: 88 });
                throw new Error("inner failed");
              });
            }, /inner failed/);
          });
          assert.equal(writes.filter((w) => w.target === "state").length, 1);
          assert.equal(
            loadWorkstationState(statePath).config?.syncIntervalMin,
            55,
            "outer deferred cfgOverride must survive a caught inner throw",
          );
        },
      );
    } finally {
      fs.openSync = origOpenSync;
      fs.renameSync = origRenameSync;
    }
  });
});
