import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  REPO_ROOT,
  buildIsolatedEnv,
  fetchJson,
  formatCstDateTime,
  readDbSnapshot,
  sleep,
  startIsolatedServer,
  terminateProcess,
  waitForHealth,
  type IsolatedServerHandle,
} from "../sim/_lib/cloudSim.ts";
import { SIM_STYLES, makeSimWeavers, makeTwinAddress, makeTwinOrder, makeTwinProduct } from "../sim/_lib/twinFixtures.ts";
import { closeDedicatedEgoSpace, runEgoBrowserScript, type ChaosState } from "../sim/_lib/twinStack.ts";
import { loadRunDirAcceptanceFixture, runAllCounterexampleProbes } from "./counterexamples.ts";
import { recordRunFromDirectory } from "./receipt.ts";
import { redactText, sha256Hex, writeRedactedJson } from "./redaction.ts";
import {
  WEAVER_PROJ,
  computeUnifiedStartAnchor,
  createAdminEgoRunner,
  createMpDriver,
  createReconcileWaveHelper,
  getFreePort,
  makeFreshOrderId,
  startMockAlertWebhookServer,
  writeClockPreload,
  writeDynamicOffsetAtomic,
  type RunnerContext,
} from "./runtimeAndDrivers.ts";
import { runSteps01To09 } from "./stepsFulfillment.ts";
import { runSteps10To12 } from "./stepsSettlement.ts";
import { computeWatchedTreeState } from "./treeHash.ts";
import type { StepRecord } from "./types.ts";

const TWIN_DAEMON_SCRIPT = path.join(REPO_ROOT, ".agents/skills/verify-wxtz-bizflow/scripts/twin-daemon.ts");
const QC_REQUIRED_CREDIT_SCORE = 100;
const ADMIN_PASSCODE = "wxtz-so-v2-passcode-2026";
const OPERATOR_ID = "usr_admin_so_v2";

const ALL_STEP_LABELS = [
  "1　进单", "2　派单", "3　接单制作", "4　交图", "5　审核", "6　封袋",
  "7　在线寄件", "8　核对面单", "9　揽收", "10　签收", "11　计提", "12　核销",
] as const;

export interface SingleOrderRunOptions {
  runId: string;
  outDir: string;
  skipCounterexamples: boolean;
  recordReceipt: boolean;
  commitReceipt: boolean;
}

export async function runSingleOrderAcceptance(opts: SingleOrderRunOptions): Promise<void> {
  const { runId, outDir, skipCounterexamples, recordReceipt, commitReceipt } = opts;
  fs.mkdirSync(outDir, { recursive: true });

  const t0 = performance.now();
  const liveTree = computeWatchedTreeState(REPO_ROOT);
  const realStartMs = Date.now();
  const { startClockMs, baseOffsetMs, dispatchStart, dispatchEnd } = computeUnifiedStartAnchor(realStartMs);
  const [twinPort, cloudPort, workstationPort] = await Promise.all([getFreePort(), getFreePort(), getFreePort()]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-${runId}-`));
  const cloudDataDir = path.join(tmpDir, "cloud-data");
  const hotFolderDir = path.join(tmpDir, "hot-folder");
  fs.mkdirSync(cloudDataDir, { recursive: true });
  fs.mkdirSync(hotFolderDir, { recursive: true });

  const { preloadPath, dynOffsetFile } = writeClockPreload(tmpDir);
  const baseNodeOptions = [process.env.NODE_OPTIONS, `--require ${preloadPath}`].filter(Boolean).join(" ");
  const wsToken = `${runId}_tok_${crypto.randomBytes(12).toString("hex")}`;
  const twinOrigin = `http://127.0.0.1:${twinPort}`;
  const cloudOrigin = `http://127.0.0.1:${cloudPort}`;
  const wsOrigin = `http://127.0.0.1:${workstationPort}`;
  const doudianEgoSpace = `wxtz-so-v2-doudian-${runId}`;
  const adminEgoSpace = `wxtz-so-v2-admin-${runId}`;
  const extOrderId = makeFreshOrderId();

  const twinLogChunks: string[] = [];
  const cloudLogChunks: string[] = [];
  const wsLogChunks: string[] = [];
  const screenshots: string[] = [];
  const stepRecords: StepRecord[] = [];
  const mpConsoleRawCaptures: unknown[] = [];
  const requiredConsoleMarkers: string[] = [];

  const egoEnv = buildIsolatedEnv(process.env, { WXTZ_WORKSTATION_TOKEN: wsToken }, `so-v2-admin-${runId}`);
  const runAdminEgo = createAdminEgoRunner(egoEnv);
  const mp = createMpDriver({ outDir, cuaSession: `wxtz-v2-${runId.slice(-12)}`, screenshots });

  let alertWebhook: Awaited<ReturnType<typeof startMockAlertWebhookServer>> | null = null;
  let twinProc: ChildProcess | null = null;
  let cloud: IsolatedServerHandle | null = null;
  let wsProc: ChildProcess | null = null;
  let adminToken = "";
  let currentDevOffsetMs = 0;
  let adminSpaceCreated = false;
  let currentStepLabel = "0　环境预检";
  let lastPassedStep = "none";
  let lastMpFetchAt = 0;
  let ctxRef: RunnerContext | null = null;

  const cloudInvokeRaw = async <T = Record<string, unknown>>(
    action: string,
    payload: Record<string, unknown> = {},
    o: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; skipAdminToken?: boolean } = {},
  ) => {
    const useAdmin = !o.openid && !o.reviewerToken && !o.skipAdminToken;
    const body: Record<string, unknown> = {
      action,
      payload,
      ...(o.app ? { app: o.app } : {}),
      ...(o.openid ? { openid: o.openid } : {}),
      ...(o.reviewerToken ? { reviewerToken: o.reviewerToken } : {}),
      ...(useAdmin && adminToken ? { adminToken } : {}),
    };
    return fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(
      `${cloudOrigin}/wxtz-api`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(useAdmin && adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        },
        body: JSON.stringify(body),
      },
      60_000,
    );
  };

  const cloudInvoke: RunnerContext["cloudInvoke"] = async (action, payload = {}, o = {}) => {
    const r = await cloudInvokeRaw(action, payload, o);
    if (!r.ok || !r.json.ok) {
      throw new Error(`cloud ${action} failed (HTTP ${r.status} ${r.json.code ?? ""}): ${r.json.message ?? r.rawText}`);
    }
    return r.json.data as never;
  };

  const cloudDevCron = async (action: string): Promise<Record<string, unknown>> => {
    const r = await fetchJson<{ ok: boolean; data?: Record<string, unknown>; message?: string }>(
      `${cloudOrigin}/__dev/cron`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) },
      60_000,
    );
    if (!r.ok || !r.json.ok) throw new Error(`dev cron ${action} failed: ${r.json.message ?? r.rawText}`);
    return r.json.data ?? {};
  };

  const wsApi: RunnerContext["wsApi"] = (method, routePath, body) =>
    fetchJson(
      `${wsOrigin}${routePath}`,
      {
        method,
        headers: {
          "X-Workstation-Token": wsToken,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      120_000,
    );

  const chaosPost = async (subpath: string, body?: unknown) => {
    const r = await fetchJson(`${twinOrigin}${subpath}`, {
      method: "POST",
      ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    assert(r.ok, `POST ${subpath} failed: ${r.rawText}`);
    return r.json;
  };

  const chaosState = async (): Promise<ChaosState> => {
    const r = await fetchJson<ChaosState>(`${twinOrigin}/__chaos/state`);
    assert(r.ok, `GET /__chaos/state failed: ${r.rawText}`);
    return r.json;
  };

  const getCloudNowMs = async (): Promise<number> => {
    const r = await fetchJson<{ ok: boolean; nowUtcMs: number; offsetMs: number }>(`${cloudOrigin}/__dev/time`);
    assert(r.ok && r.json.ok && typeof r.json.nowUtcMs === "number");
    return r.json.nowUtcMs;
  };

  const advanceUnifiedClock: RunnerContext["advanceUnifiedClock"] = async (advanceMs, label) => {
    const r = await fetchJson<{ ok: boolean; nowUtcMs: number; offsetMs: number; adminToken?: string; crons?: Record<string, unknown> }>(
      `${cloudOrigin}/__dev/time`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ advanceMs }) },
    );
    assert(r.ok && r.json.ok, `POST /__dev/time (${label}) failed: ${r.rawText}`);
    currentDevOffsetMs = r.json.offsetMs;
    writeDynamicOffsetAtomic(dynOffsetFile, currentDevOffsetMs);
    if (r.json.adminToken) {
      adminToken = r.json.adminToken;
      await wsApi("POST", "/api/workstation/config", { cloudAdminToken: adminToken });
    }
    return { nowUtcMs: r.json.nowUtcMs, offsetMs: r.json.offsetMs, crons: r.json.crons ?? {} };
  };

  const runVerifiedAdminReconcileWave = createReconcileWaveHelper({
    outDir,
    adminEgoSpace,
    screenshots,
    getCloud: () => {
      assert(cloud, "cloud server not running");
      return cloud;
    },
    chaosState,
    wsApi,
    runAdminEgo,
  });

  try {
    alertWebhook = await startMockAlertWebhookServer();
    twinProc = spawn(process.execPath, [TWIN_DAEMON_SCRIPT, "--host", "127.0.0.1", "--port", String(twinPort)], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildIsolatedEnv(process.env, {
        NODE_OPTIONS: baseNodeOptions,
        WXTZ_SIM_BASE_OFFSET_MS: String(baseOffsetMs),
        WXTZ_SIM_DYNAMIC_OFFSET_FILE: dynOffsetFile,
      }, `${runId}-twin`),
    });
    twinProc.stdout?.on("data", (b: Buffer) => twinLogChunks.push(b.toString("utf8")));
    twinProc.stderr?.on("data", (b: Buffer) => twinLogChunks.push(`[stderr] ${b.toString("utf8")}`));
    await waitForHealth(`${twinOrigin}/__chaos/state`, `digital twin :${twinPort}`, 25_000);

    const wsOverridePath = path.join(tmpDir, "locators.override.json");
    cloud = await startIsolatedServer({
      host: "127.0.0.1",
      port: cloudPort,
      dataDir: cloudDataDir,
      runId,
      passcode: ADMIN_PASSCODE,
      extraArgs: ["--strict-auth"],
      envOverrides: {
        NODE_OPTIONS: baseNodeOptions,
        WXTZ_SIM_BASE_OFFSET_MS: String(baseOffsetMs),
        WXTZ_ADMIN_JWT_SECRET: `wxtz-${runId}-jwt-secret-2026-min32chars`,
        WXTZ_BANK_CRYPTO_KEY: `wxtz-${runId}-bank-key-2026-min32chars`,
        WXTZ_INTERNAL_KEY: `wxtz-${runId}-internal-key-2026`,
        WXTZ_OVERRIDE_PATH: wsOverridePath,
        WXTZ_WORKSTATION_TOKEN: wsToken,
        WXTZ_ALERT_WEBHOOK_URL: alertWebhook.url,
      },
    });
    cloud.child.stdout?.on("data", (b: Buffer) => cloudLogChunks.push(b.toString("utf8")));
    cloud.child.stderr?.on("data", (b: Buffer) => cloudLogChunks.push(`[stderr] ${b.toString("utf8")}`));
    if (cloud.logs.length) cloudLogChunks.push(`${cloud.logs.join("\n")}\n`);

    const wrongAdminRes = await cloudInvokeRaw("admin.login", { passcode: "wrong-passcode", operatorId: OPERATOR_ID, persistDevice: false }, { skipAdminToken: true });
    assert(!wrongAdminRes.json.ok);
    const loginRes = await cloudInvokeRaw<{ token?: string }>("admin.login", { passcode: ADMIN_PASSCODE, operatorId: OPERATOR_ID, persistDevice: false }, { skipAdminToken: true });
    assert(loginRes.ok && loginRes.json.ok && loginRes.json.data?.token);
    adminToken = loginRes.json.data.token;

    wsProc = spawn(process.execPath, [path.join(REPO_ROOT, "packages/workstation/src/server.ts")], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildIsolatedEnv(process.env, {
        NODE_OPTIONS: baseNodeOptions,
        WXTZ_SIM_BASE_OFFSET_MS: String(baseOffsetMs),
        WXTZ_SIM_DYNAMIC_OFFSET_FILE: dynOffsetFile,
        WXTZ_WORKSTATION_PORT: String(workstationPort),
        WXTZ_WORKSTATION_HOST: "127.0.0.1",
        WXTZ_STATE_PATH: path.join(tmpDir, "workstation-state.json"),
        WXTZ_QUEUE_PATH: path.join(tmpDir, "workstation-queue.json"),
        WXTZ_DISPATCH_WAL_PATH: path.join(tmpDir, "dispatch-wal.json"),
        WXTZ_OVERRIDE_PATH: wsOverridePath,
        WXTZ_HOT_FOLDER_DIR: hotFolderDir,
        WXTZ_EGO_SPACE_NAME: doudianEgoSpace,
        WXTZ_DOUDIAN_ORIGIN: twinOrigin,
        WXTZ_CLOUD_API_URL: `${cloudOrigin}/wxtz-api`,
        WXTZ_WORKSTATION_TOKEN: wsToken,
        WXTZ_ADMIN_TOKEN: adminToken,
        WXTZ_ALERT_WEBHOOK_URL: alertWebhook.url,
      }, `${runId}-ws`),
    });
    wsProc.stdout?.on("data", (b: Buffer) => wsLogChunks.push(b.toString("utf8")));
    wsProc.stderr?.on("data", (b: Buffer) => wsLogChunks.push(`[stderr] ${b.toString("utf8")}`));
    await waitForHealth(`${wsOrigin}/health`, `workstation :${workstationPort}`, 25_000);
    const wsCfgRes = await wsApi("POST", "/api/workstation/config", {
      channelDriver: "ego_cdp",
      autopilotEnabled: false,
      autopilotMode: "full_auto",
      enableAutoStockCruise: false,
      enableFrontierPush: true,
      onlinePostDirectRpc: true,
      doudianShopId: "D1",
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      cloudEndpointUrl: `${cloudOrigin}/wxtz-api`,
      cloudAdminToken: adminToken,
      csvHotFolderDir: hotFolderDir,
      alertWebhookUrl: alertWebhook.url,
    });
    assert(wsCfgRes.ok && wsCfgRes.json.ok);

    await cloudInvoke("admin.updateSettings", {
      dispatch: { dispatchStart, dispatchEnd },
      doudian: { driver: "ego_cdp", shipPolicy: "dual", presaleCoolMin: 60, spotCoolMin: 15 },
    });
    await cloudInvoke("admin.commitDouyinCsv", {
      orderRows: [],
      refundRows: [{ externalOrderId: "DY_SEED_READY_01", refundStatus: "refunded", stage: "confirmed", reason: `${runId} baseline cleanup` }],
      confirmZeroRefundsToday: false,
      doudianShopId: "D1",
    });
    await chaosPost("/__chaos/reset");
    await chaosPost("/__chaos/config", {
      carrierQuotes: { yunda: { name: "韵达快递", costFen: 350 }, zhongtong: { name: "中通快递", costFen: 380 } },
    });

    const [doctorRes, cloudHealth, wsHealth, sysHealth] = await Promise.all([
      fetchJson<{ ok: boolean; gitHead?: string; strictAuth?: boolean }>(`${cloudOrigin}/__doctor`),
      fetchJson(`${cloudOrigin}/health`),
      fetchJson(`${wsOrigin}/health`),
      cloudInvoke("system.health"),
    ]);
    assert(doctorRes.ok && doctorRes.json.ok);
    assert.equal(doctorRes.json.gitHead, liveTree.shortCommit, `Expected doctor.gitHead=${liveTree.shortCommit}, got ${String(doctorRes.json.gitHead)}`);
    assert.equal(doctorRes.json.strictAuth, true);
    assert(cloudHealth.ok && wsHealth.ok);

    await cloudInvoke("admin.upsertPattern", { _id: "pat_momo_01", skuCode: "TZ-MOMO-01", version: 1, status: "approved", parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "奶白 环起 6X", stitchCount: 6 }] }] });
    await cloudInvoke("admin.upsertStyle", { _id: "TZ-MOMO-01", name: "无限天真·momo 钥匙扣", standardMin: 75, patternId: "pat_momo_01", yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 15 }], yarnPoolAccrualFen: 350, craftFeeFen: 2400, weaverShipShareFen: 300, status: "active" });
    await cloudInvoke("admin.upsertProduct", { _id: "prod_momo_mto", skuCode: "TZ-MOMO-01", saleType: "made_to_order", title: "无限天真·momo 钥匙扣", priceFen: 4900, isOnSale: true });
    for (const st of SIM_STYLES) {
      await cloudInvoke("admin.bindStyleDoudianProduct", { skuCode: st.skuCode, doudianProductId: st.productId, autoSyncDoudianStock: true });
    }

    const [w1] = makeSimWeavers({ idPrefix: "so", noBase: 26200, phonePrefix: "1381200", addrPrefix: "addr_so", streetBase: 200 });
    assert(w1);
    await cloudInvoke("admin.upsertWeaverProfile", {
      userId: w1.userId,
      phone: w1.phone,
      realName: w1.realName,
      nickname: w1.realName,
      weaverNo: w1.weaverNo,
      regionCode: "jzh",
      pool: "live",
      shippingMode: "auto_pickup",
      doudianShopId: "D1",
      doudianAddrSyncState: "synced",
      acceptingOrders: true,
      dailyCapacityMin: 480,
      creditScore: QC_REQUIRED_CREDIT_SCORE,
      sendAddress: { province: w1.province, city: w1.city, district: w1.district, detail: w1.detail, contactName: w1.realName, contactPhone: w1.phone },
    });
    const plaintextLoginRes = await cloudInvokeRaw("auth.login", { phone: w1.phone, nickname: w1.realName }, { app: "mp-weaver", openid: w1.openid });
    assert(!plaintextLoginRes.json.ok);
    await cloudInvoke("auth.login", { phoneCode: `wx_phone_${w1.phone}`, nickname: w1.realName }, { app: "mp-weaver", openid: w1.openid });

    const stickers = await cloudInvoke<{ codes: string[] }>("admin.generateBagStickers", { weaverId: w1.userId, qty: 4 });
    w1.bagCodes.push(...(stickers.codes ?? []));
    await cloudInvoke("admin.manageWeaverStatus", { userId: w1.userId, creditScore: QC_REQUIRED_CREDIT_SCORE, acceptingOrders: true });
    for (const seedUid of ["usr_w_live_01", "usr_e2e_weaver_zj01", "usr_w_mp_02"]) {
      await cloudInvoke("admin.manageWeaverStatus", { userId: seedUid, acceptingOrders: false }).catch((err: unknown) => {
        console.warn(`[seed] disable ${seedUid} ignored:`, err instanceof Error ? err.message : String(err));
      });
    }
    const bagCode = w1.bagCodes[0];
    assert(bagCode);

    const cloudNowSec0 = Math.floor((await getCloudNowMs()) / 1000);
    const baseProducts = SIM_STYLES.map((st) => makeTwinProduct({ productId: st.productId, skuId: st.skuId, skuCode: st.skuCode, title: st.name, priceFen: st.priceFen, stockNum: 30 }));
    const twinOrder = makeTwinOrder({ orderId: extOrderId, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件", paidFen: 5800, qty: 1 });
    twinOrder.create_time = cloudNowSec0 - 600;
    twinOrder.pay_time = cloudNowSec0 - 590;
    twinOrder.update_time = cloudNowSec0 - 540;
    twinOrder.exp_ship_time = cloudNowSec0 + 48 * 3600;
    twinOrder.order_status_info.dead_line_time = cloudNowSec0 + 48 * 3600;
    await chaosPost("/__chaos/seed", { products: baseProducts, addresses: [makeTwinAddress(w1, true)], orders: [twinOrder], aftersales: [], parcels: [], shippingBills: [] });

    mp.ideObj("open_project_window", ["--project", WEAVER_PROJ]);
    mp.ideObj("simulator_refresh", ["--project", WEAVER_PROJ]);
    await sleep(1500);
    await mp.waitForAppReady();

    const adminUrl = `${cloudOrigin}/?wsPort=${workstationPort}`;
    const preflightUi = await runAdminEgo<{ helperOffline: boolean }>(`
      const task = await createTaskSpace(${JSON.stringify(adminEgoSpace)});
      const page = task.page("p1");
      await page.goto(${JSON.stringify(`${twinOrigin}/ffa/morder/order/list`)});
      await page.waitForFunction(() => (document.body?.textContent || "").includes("仿真孪生"), undefined, { timeout: 15000 });
      await page.waitForTimeout(300);
      await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "01-doudian-order.png"))} });
      await page.goto(${JSON.stringify(adminUrl)});
      await page.evaluate(() => { localStorage.setItem("wxtz_admin_db_mode_v1", "local"); });
      await page.goto(${JSON.stringify(adminUrl)});
      await page.waitForFunction(() => {
        const b = document.querySelector("#btnOpenAuth");
        return Boolean(b && b.textContent && b.textContent.includes("账号") && !document.body.classList.contains("helper-offline"));
      }, undefined, { timeout: 25000 });
      await page.waitForTimeout(300);
      const helperOffline = await page.evaluate(() => document.body.classList.contains("helper-offline"));
      await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "02a-admin-online.png"))} });
      fs.writeFileSync(OUT_FILE, JSON.stringify({ helperOffline }), "utf8");
    `, 90_000);
    adminSpaceCreated = true;
    screenshots.push("01-doudian-order.png", "02a-admin-online.png");
    assert(!preflightUi.helperOffline, "ENV_BLOCKED_WS_OFFLINE: Admin console reports workstation offline");

    writeRedactedJson(path.join(outDir, "00-doctor.json"), {
      runId,
      gitHead: doctorRes.json.gitHead,
      strictAuth: doctorRes.json.strictAuth,
      externalOrderId: extOrderId,
      ports: { twinPort, cloudPort, workstationPort, webhookPort: alertWebhook.port },
      startClockCst: formatCstDateTime(startClockMs),
      sysHealth,
    }, extOrderId);
    lastPassedStep = "0　环境预检";

    const ctx: RunnerContext = {
      runId,
      outDir,
      extOrderId,
      startClockMs,
      adminUrl,
      twinOrigin,
      cloudOrigin,
      adminEgoSpace,
      cloudDataDir,
      cloud,
      w1,
      bagCode,
      mp,
      screenshots,
      stepRecords,
      mpConsoleRawCaptures,
      requiredConsoleMarkers,
      alertWebhook,
      twinProc,
      wsProc,
      setStep: (label) => { currentStepLabel = label; },
      markPassed: (rec) => {
        stepRecords.push(rec);
        lastPassedStep = rec.step;
        console.log(`[STEP ${rec.step}] ${rec.verdict}: ${rec.actual}`);
      },
      cloudInvoke,
      cloudDevCron,
      wsApi,
      chaosPost,
      chaosState,
      getCloudNowMs,
      advanceUnifiedClock,
      runAdminEgo,
      runVerifiedAdminReconcileWave,
      waitMpCacheExpiry: async () => {
        const rem = 10_500 - (Date.now() - lastMpFetchAt);
        if (rem > 0) await sleep(rem);
      },
      touchMpFetch: () => { lastMpFetchAt = Date.now(); },
      targetOrderId: "",
      pkgId: "",
      reviewId: "",
      bookedTrackingNo: "",
      bookedDeliverySec: 0,
      bookedCloudUpdatedAtMs: 0,
      sealedCloudUpdatedAtMs: 0,
      labelVerifiedAtMs: 0,
      collectSec: 0,
      signSec: 0,
      batchId: "",
      clockSamplingDeltaMs: 0,
      step9AuditLen: 0,
      coreFulfillmentPassed: false,
      checkedRemainMin: 0,
      step6EtaText: "",
      step8EtaText: "",
      threePhotoAudit: null,
      previewAudit: null,
      modalAudit: null,
      freightAudit: null,
      step10Summary: null,
      bankReceiptSummary: null,
      clockSummary: {},
      finalLedgerAudit: null,
      finalDailyReconcile: null,
      workstationAlertDeliveryFailed: false,
      seedReturnedFen: 0,
      bankTxnNo: "",
    };
    ctxRef = ctx;

    await runSteps01To09(ctx);
    await runSteps10To12(ctx);

    fs.writeFileSync(path.join(outDir, "twin.log"), redactText(twinLogChunks.join(""), extOrderId), "utf8");
    fs.writeFileSync(path.join(outDir, "cloud.log"), redactText(cloudLogChunks.join(""), extOrderId), "utf8");
    fs.writeFileSync(path.join(outDir, "workstation.log"), redactText(wsLogChunks.join(""), extOrderId), "utf8");

    const evidenceFiles = fs.readdirSync(outDir).filter((f) => f !== "summary.json").sort();
    const evidenceHashes = Object.fromEntries(evidenceFiles.map((f) => [f, sha256Hex(fs.readFileSync(path.join(outDir, f)))]));

    const summaryPath = path.join(outDir, "summary.json");
    const summaryPayload = {
      ok: true,
      verdict: "单笔正常订单全程通过",
      gitHead: liveTree.gitHead,
      shortCommit: liveTree.shortCommit,
      watchedTreeHash: liveTree.watchedTreeHash,
      watchedWorktreeClean: liveTree.watchedWorktreeClean,
      packageTreeHashes: liveTree.packageTreeHashes,
      runId,
      elapsedMs: Math.round(performance.now() - t0),
      externalOrderId: extOrderId,
      chain: {
        orderId: ctx.targetOrderId,
        packageId: ctx.pkgId,
        weaverId: w1.userId,
        weaverNo: w1.weaverNo,
        reviewId: ctx.reviewId,
        bagCode,
        trackingNo: ctx.bookedTrackingNo,
        settlementBatchId: ctx.batchId,
        bankTxnNo: ctx.bankTxnNo,
        returnedPayeeWeaverId: "usr_w_live_01",
        returnedPayeeRetainedFen: ctx.seedReturnedFen,
        ledgerIds: [`accrue_yarn:${ctx.pkgId}`, `ship_fee:${ctx.pkgId}`, `accrue:${ctx.pkgId}`, `payout:${ctx.batchId}:${w1.userId}`],
      },
      clockChecks: ctx.clockSummary,
      photoAudit: ctx.threePhotoAudit,
      previewAudit: ctx.previewAudit,
      modalAudit: ctx.modalAudit,
      step10ZeroSignControl: ctx.step10Summary,
      freightAudit: ctx.freightAudit,
      bankReceiptAudit: ctx.bankReceiptSummary,
      ledgerAudit: ctx.finalLedgerAudit,
      dailyReconcile: ctx.finalDailyReconcile,
      workstationAlertDeliveryFailed: ctx.workstationAlertDeliveryFailed,
      consoleProbesVerified: requiredConsoleMarkers,
      screenshots,
      evidenceHashes,
      steps: stepRecords,
    };
    writeRedactedJson(summaryPath, summaryPayload, extOrderId);

    if (!skipCounterexamples) {
      const probePath = path.join(outDir, "v2-counterexample-checks.json");
      const probeReport = runAllCounterexampleProbes(loadRunDirAcceptanceFixture(outDir));
      writeRedactedJson(probePath, probeReport, extOrderId);
      summaryPayload.evidenceHashes["v2-counterexample-checks.json"] = sha256Hex(fs.readFileSync(probePath));
      writeRedactedJson(summaryPath, summaryPayload, extOrderId);
    }
    if (recordReceipt) {
      await recordRunFromDirectory({
        repoRoot: REPO_ROOT,
        scenarioId: "P0-single-order",
        runDir: outDir,
        commitMilestone: commitReceipt,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isEnvBlock = msg.startsWith("ENV_BLOCKED_") || currentStepLabel.startsWith("0");
    const verdict = isEnvBlock ? "环境阻断" : ctxRef?.coreFulfillmentPassed ? "核心履约通过（结算或收尾失败）" : "失败";
    console.error(`[FAIL at ${currentStepLabel}] ${msg}`);

    if (cloud) {
      try {
        writeRedactedJson(path.join(outDir, "db-snapshot-failure.json"), readDbSnapshot(cloud.dbFile), extOrderId);
      } catch (snapErr) {
        console.warn("[failure-artifact] db snapshot failed:", snapErr instanceof Error ? snapErr.message : String(snapErr));
      }
    }
    try {
      mp.shotMp("99-failure-mp.jpg");
    } catch (shotErr) {
      console.warn("[failure-artifact] mp shot failed:", shotErr instanceof Error ? shotErr.message : String(shotErr));
    }
    if (adminSpaceCreated) {
      await runAdminEgo(`
        const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
        const page = task.page("p1");
        await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "99-failure-admin.png"))} });
        fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");
      `, 20_000).catch((admErr: unknown) => {
        console.warn("[failure-artifact] admin shot failed:", admErr instanceof Error ? admErr.message : String(admErr));
      });
    }
    fs.writeFileSync(path.join(outDir, "twin.log"), redactText(twinLogChunks.join(""), extOrderId), "utf8");
    fs.writeFileSync(path.join(outDir, "cloud.log"), redactText(cloudLogChunks.join(""), extOrderId), "utf8");
    fs.writeFileSync(path.join(outDir, "workstation.log"), redactText(wsLogChunks.join(""), extOrderId), "utf8");

    stepRecords.push({
      externalOrderId: extOrderId,
      step: currentStepLabel,
      entryAction: "执行当前步骤",
      expected: "满足 16 号计划该步通过条件",
      actual: redactText(msg, extOrderId),
      relatedIds: `order=${ctxRef?.targetOrderId || "-"}, pkg=${ctxRef?.pkgId || "-"}`,
      evidence: "db-snapshot-failure.json, 99-failure-mp.jpg, 99-failure-admin.png",
      verdict: isEnvBlock ? "环境阻断" : "失败",
    });
    const seen = new Set(stepRecords.map((r) => r.step));
    for (const s of ALL_STEP_LABELS) {
      if (!seen.has(s)) {
        stepRecords.push({
          externalOrderId: extOrderId,
          step: s,
          entryAction: "-",
          expected: "-",
          actual: "前置步骤已停止",
          relatedIds: "-",
          evidence: "-",
          verdict: "未验证",
        });
      }
    }

    writeRedactedJson(path.join(outDir, "summary.json"), {
      ok: false,
      verdict,
      gitHead: liveTree.gitHead,
      shortCommit: liveTree.shortCommit,
      watchedTreeHash: liveTree.watchedTreeHash,
      watchedWorktreeClean: liveTree.watchedWorktreeClean,
      packageTreeHashes: liveTree.packageTreeHashes,
      runId,
      externalOrderId: extOrderId,
      failureDetail: { failedStep: currentStepLabel, lastPassedStep, error: redactText(msg, extOrderId) },
      screenshots,
      steps: stepRecords,
    }, extOrderId);

    if (recordReceipt) {
      await recordRunFromDirectory({
        repoRoot: REPO_ROOT,
        scenarioId: "P0-single-order",
        runDir: outDir,
        commitMilestone: false,
      }).catch((recErr: unknown) => {
        console.warn("[failure-receipt] recordRunFromDirectory failed:", recErr instanceof Error ? recErr.message : String(recErr));
      });
    }
    process.exitCode = 1;
  } finally {
    try {
      mp.disconnectMpTeardown();
    } catch (mpErr) {
      console.warn("[cleanup] mp disconnect ignored:", mpErr instanceof Error ? mpErr.message : String(mpErr));
    }
    if (adminSpaceCreated) {
      await runEgoBrowserScript(
        `const fs = await import("node:fs");
try { const t = await useTaskSpace(${JSON.stringify(adminEgoSpace)}); await t.finish({ keep: [] }); } catch (err) { console.warn("[cleanup] taskSpace finish failed:", err?.message || err); }
fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");`,
        { childEnv: egoEnv, timeoutMs: 15_000 },
      ).catch((closeErr: unknown) => {
        console.warn("[cleanup] finish admin space ignored:", closeErr instanceof Error ? closeErr.message : String(closeErr));
      });
      await closeDedicatedEgoSpace(adminEgoSpace, undefined, egoEnv).catch((closeErr: unknown) => {
        console.warn("[cleanup] close admin space ignored:", closeErr instanceof Error ? closeErr.message : String(closeErr));
      });
    }
    await closeDedicatedEgoSpace(doudianEgoSpace, doudianEgoSpace, egoEnv).catch((closeErr: unknown) => {
      console.warn("[cleanup] close doudian space ignored:", closeErr instanceof Error ? closeErr.message : String(closeErr));
    });
    await terminateProcess(wsProc, `workstation :${workstationPort}`);
    if (cloud) await cloud.stop();
    await terminateProcess(twinProc, `digital twin :${twinPort}`);
    if (alertWebhook) await alertWebhook.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (rmErr) {
      console.warn("[cleanup] rmSync tmpDir ignored:", rmErr instanceof Error ? rmErr.message : String(rmErr));
    }
  }
}
