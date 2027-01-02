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
import {
  SIM_STYLES,
  makeSimWeavers,
  makeTwinAddress,
  makeTwinOrder,
  makeTwinProduct,
  type SimWeaverSpec,
} from "../sim/_lib/twinFixtures.ts";
import { closeDedicatedEgoSpace, runEgoBrowserScript, type ChaosState } from "../sim/_lib/twinStack.ts";
import { writeRedactedJson } from "./redaction.ts";
import {
  WEAVER_PROJ,
  createAdminEgoRunner,
  createMpDriver,
  createReconcileWaveHelper,
  getFreePort,
  startMockAlertWebhookServer,
  writeClockPreload,
  writeDynamicOffsetAtomic,
  type MpDriver,
  type VerifiedReconcileWaveResult,
} from "./runtimeAndDrivers.ts";
import { computeWatchedTreeState } from "./treeHash.ts";
import type { StepRecord, WatchedTreeState } from "./types.ts";

const TWIN_DAEMON_SCRIPT = path.join(REPO_ROOT, ".agents/skills/verify-wxtz-bizflow/scripts/twin-daemon.ts");
const ADMIN_PASSCODE = "wxtz-p102-passcode-2026";
const OPERATOR_ID = "usr_admin_p102";

export interface P1ReworkRunOptions {
  runId: string;
  outDir: string;
  recordReceipt: boolean;
  commitReceipt: boolean;
}

export interface P1ReworkHarness {
  runId: string;
  outDir: string;
  t0: number;
  liveTree: WatchedTreeState;
  startClockMs: number;
  twinOrigin: string;
  cloudOrigin: string;
  adminUrl: string;
  adminEgoSpace: string;
  extControlId: string;
  extReworkId: string;
  extDupId: string;
  allowedOrderIds: string[];
  bankCryptoSecret: string;
  twinLogChunks: string[];
  cloudLogChunks: string[];
  wsLogChunks: string[];
  screenshots: string[];
  stepRecords: StepRecord[];
  mpConsoleRawCaptures: unknown[];
  requiredConsoleMarkers: string[];
  mp: MpDriver;
  runAdminEgo: <T = Record<string, unknown>>(body: string, timeoutMs?: number) => Promise<T>;
  runVerifiedAdminReconcileWave: (label: string, screenshotName?: string) => Promise<VerifiedReconcileWaveResult>;
  getCloud: () => IsolatedServerHandle | null;
  getAlertWebhook: () => Awaited<ReturnType<typeof startMockAlertWebhookServer>> | null;
  setStep: (label: string) => void;
  getCurrentStepLabel: () => string;
  getLastPassedStep: () => string;
  markPassed: (rec: StepRecord) => void;
  waitMpCacheExpiry: () => Promise<void>;
  touchMpFetch: () => void;
  stagePngInMp: (fileName: string, buf: Buffer) => string;
  makeOrderAt: (extId: string, nowSec: number) => ReturnType<typeof makeTwinOrder>;
  cloudInvokeRaw: <T = Record<string, unknown>>(
    action: string,
    payload?: Record<string, unknown>,
    o?: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; skipAdminToken?: boolean; nowUtcMs?: number },
  ) => Promise<{ ok: boolean; status: number; json: { ok: boolean; data?: T; code?: string; message?: string }; rawText: string }>;
  cloudInvoke: <T = Record<string, unknown>>(
    action: string,
    payload?: Record<string, unknown>,
    o?: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; skipAdminToken?: boolean },
  ) => Promise<T>;
  cloudDevCron: (action: string) => Promise<Record<string, unknown>>;
  chaosPost: (subpath: string, body?: unknown) => Promise<unknown>;
  chaosState: () => Promise<ChaosState>;
  getCloudNowMs: () => Promise<number>;
  advanceUnifiedClock: (advanceMs: number, label: string) => Promise<{ nowUtcMs: number; offsetMs: number; crons: Record<string, unknown> }>;
  bootstrap: () => Promise<{
    cloud: IsolatedServerHandle;
    alertWebhook: Awaited<ReturnType<typeof startMockAlertWebhookServer>>;
    weavers: [SimWeaverSpec, SimWeaverSpec, SimWeaverSpec];
  }>;
  cleanup: () => Promise<void>;
}

function makeDistinctOrderIds(count: number): string[] {
  const base = Date.now();
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const tsTail = String(base + i * 23 + 7).slice(-10);
    const prefix = "69261233";
    const sum = [...(prefix + tsTail)].reduce((acc, ch) => acc + Number(ch), 0);
    const check = (sum % 9) + 1;
    const id = `${prefix}${tsTail}${check}`;
    assert(/^\d{19}$/.test(id) && !id.endsWith("0000"), `Invalid generated orderId: ${id}`);
    ids.push(id);
  }
  assert.equal(new Set(ids).size, count, "Generated orderIds must be unique");
  return ids;
}

export async function createP1ReworkHarness(opts: P1ReworkRunOptions): Promise<P1ReworkHarness> {
  const { runId, outDir } = opts;
  fs.mkdirSync(outDir, { recursive: true });

  const t0 = performance.now();
  const liveTree = computeWatchedTreeState(REPO_ROOT);
  const realStartMs = Date.now();
  const baseOffsetMs = -48 * 60_000;
  const startClockMs = realStartMs + baseOffsetMs;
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
  const adminUrl = `${cloudOrigin}/?wsPort=${workstationPort}`;
  const doudianEgoSpace = `wxtz-p102-doudian-${runId}`;
  const adminEgoSpace = `wxtz-p102-admin-${runId}`;
  const [extControlId, extReworkId, extDupId] = makeDistinctOrderIds(3);
  assert(extControlId && extReworkId && extDupId);
  const allowedOrderIds = [extControlId, extReworkId, extDupId];
  const bankCryptoSecret = `wxtz-${runId}-bank-key-2026-min32chars`;

  const twinLogChunks: string[] = [];
  const cloudLogChunks: string[] = [];
  const wsLogChunks: string[] = [];
  const screenshots: string[] = [];
  const stepRecords: StepRecord[] = [];
  const mpConsoleRawCaptures: unknown[] = [];
  const requiredConsoleMarkers: string[] = [];

  const egoEnv = buildIsolatedEnv(process.env, { WXTZ_WORKSTATION_TOKEN: wsToken }, `p102-admin-${runId}`);
  const runAdminEgo = createAdminEgoRunner(egoEnv);
  const mp = createMpDriver({ outDir, cuaSession: `wxtz-p102-${runId.slice(-10)}`, screenshots });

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

  const markPassed = (rec: StepRecord) => {
    stepRecords.push(rec);
    lastPassedStep = rec.step;
    console.log(`[P1-02 ${rec.step}] ${rec.verdict}: ${rec.actual}`);
  };
  const waitMpCacheExpiry = async () => {
    const rem = 10_500 - (Date.now() - lastMpFetchAt);
    if (rem > 0) await sleep(rem);
  };
  const touchMpFetch = () => { lastMpFetchAt = Date.now(); };

  const stagePngInMp = (fileName: string, buf: Buffer): string => {
    const fp = String(
      mp.evalFn(`function() {
        var fsm = wx.getFileSystemManager();
        var filePath = wx.env.USER_DATA_PATH + "/" + ${JSON.stringify(fileName)};
        fsm.writeFileSync(filePath, ${JSON.stringify(buf.toString("base64"))}, "base64");
        return filePath;
      }`) ?? "",
    );
    assert(fp.endsWith(`/${fileName}`), `Failed to stage ${fileName} in MP: ${fp}`);
    return fp;
  };

  const makeOrderAt = (extId: string, nowSec: number) => {
    const o = makeTwinOrder({ orderId: extId, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件", paidFen: 5800, qty: 1 });
    o.create_time = nowSec - 600;
    o.pay_time = nowSec - 590;
    o.update_time = nowSec - 540;
    o.exp_ship_time = nowSec + 48 * 3600;
    o.order_status_info.dead_line_time = nowSec + 48 * 3600;
    return o;
  };

  const cloudInvokeRaw = async <T = Record<string, unknown>>(
    action: string,
    payload: Record<string, unknown> = {},
    o: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; skipAdminToken?: boolean; nowUtcMs?: number } = {},
  ) => {
    const useAdmin = !o.openid && !o.reviewerToken && !o.skipAdminToken;
    const body: Record<string, unknown> = {
      action,
      payload,
      ...(o.app ? { app: o.app } : {}),
      ...(o.openid ? { openid: o.openid } : {}),
      ...(o.reviewerToken ? { reviewerToken: o.reviewerToken } : {}),
      ...(useAdmin && adminToken ? { adminToken } : {}),
      ...(o.nowUtcMs !== undefined ? { nowUtcMs: o.nowUtcMs } : {}),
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

  const cloudInvoke = async <T = Record<string, unknown>>(
    action: string,
    payload: Record<string, unknown> = {},
    o: { app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; skipAdminToken?: boolean } = {},
  ): Promise<T> => {
    const r = await cloudInvokeRaw<T>(action, payload, o);
    if (!r.ok || !r.json.ok) {
      throw new Error(`cloud ${action} failed (HTTP ${r.status} ${r.json.code ?? ""}): ${r.json.message ?? r.rawText}`);
    }
    return r.json.data as T;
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

  const wsApi = <T = Record<string, unknown>>(method: "GET" | "POST", routePath: string, body?: Record<string, unknown>) =>
    fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(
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

  const advanceUnifiedClock = async (advanceMs: number, label: string) => {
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

  const bootstrap = async () => {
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
        WXTZ_BANK_CRYPTO_KEY: bankCryptoSecret,
        WXTZ_INTERNAL_KEY: `wxtz-${runId}-internal-key-2026`,
        WXTZ_OVERRIDE_PATH: wsOverridePath,
        WXTZ_WORKSTATION_TOKEN: wsToken,
        WXTZ_ALERT_WEBHOOK_URL: alertWebhook.url,
      },
    });
    cloud.child.stdout?.on("data", (b: Buffer) => cloudLogChunks.push(b.toString("utf8")));
    cloud.child.stderr?.on("data", (b: Buffer) => cloudLogChunks.push(`[stderr] ${b.toString("utf8")}`));
    if (cloud.logs.length) cloudLogChunks.push(`${cloud.logs.join("\n")}\n`);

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
      dispatch: { dispatchStart: "00:00", dispatchEnd: "23:59" },
      doudian: { driver: "ego_cdp", shipPolicy: "dual", presaleCoolMin: 60, spotCoolMin: 15 },
    });
    await cloudInvoke("admin.commitDouyinCsv", {
      orderRows: [],
      refundRows: [{ externalOrderId: "DY_SEED_READY_01", refundStatus: "refunded", stage: "confirmed", reason: `${runId} baseline cleanup` }],
      confirmZeroRefundsToday: false,
      doudianShopId: "D1",
    });
    for (const seedOfferId of ["pkg_offer_demo_01", "pkg_offer_demo_02"]) {
      await cloudInvoke("admin.holdPackage", { packageId: seedOfferId, reason: `${runId} baseline cleanup` }).catch((err: unknown) => {
        console.warn(`[p102:seed] hold ${seedOfferId} ignored:`, err instanceof Error ? err.message : String(err));
      });
    }
    for (const seedRev of (readDbSnapshot(cloud.dbFile).collections.photoReviews ?? [])) {
      if (seedRev.status === "pending" || seedRev.status === "needs_admin") {
        await cloudInvoke("admin.arbitratePhotoReview", {
          reviewId: String(seedRev._id),
          approve: false,
          rejectReason: `${runId} baseline cleanup`,
        });
      }
    }
    await chaosPost("/__chaos/reset");
    await chaosPost("/__chaos/config", {
      carrierQuotes: { yunda: { name: "韵达快递", costFen: 350 }, zhongtong: { name: "中通快递", costFen: 380 } },
    });

    const doctorRes = await fetchJson<{ ok: boolean; gitHead?: string; strictAuth?: boolean }>(`${cloudOrigin}/__doctor`);
    assert(doctorRes.ok && doctorRes.json.ok && doctorRes.json.strictAuth === true);
    assert.equal(doctorRes.json.gitHead, liveTree.shortCommit);

    await cloudInvoke("admin.upsertPattern", { _id: "pat_momo_01", skuCode: "TZ-MOMO-01", version: 1, status: "approved", parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "奶白 环起 6X", stitchCount: 6 }] }] });
    await cloudInvoke("admin.upsertStyle", { _id: "TZ-MOMO-01", name: "无限天真·momo 钥匙扣", standardMin: 75, patternId: "pat_momo_01", yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 15 }], yarnPoolAccrualFen: 350, craftFeeFen: 2400, weaverShipShareFen: 300, status: "active" });
    await cloudInvoke("admin.upsertProduct", { _id: "prod_momo_mto", skuCode: "TZ-MOMO-01", saleType: "made_to_order", title: "无限天真·momo 钥匙扣", priceFen: 4900, isOnSale: true });
    for (const st of SIM_STYLES) {
      await cloudInvoke("admin.bindStyleDoudianProduct", { skuCode: st.skuCode, doudianProductId: st.productId, autoSyncDoudianStock: true });
    }
    for (const seedUid of ["usr_w_live_01", "usr_e2e_weaver_zj01", "usr_w_mp_02"]) {
      await cloudInvoke("admin.manageWeaverStatus", { userId: seedUid, acceptingOrders: false }).catch((err: unknown) => {
        console.warn(`[p102:seed] disable ${seedUid} ignored:`, err instanceof Error ? err.message : String(err));
      });
    }

    const weavers = makeSimWeavers({ idPrefix: "p102", noBase: 26600, phonePrefix: "1381600", addrPrefix: "addr_p102", streetBase: 600 }).slice(0, 3);
    const [wControl, wRework, wDup] = weavers;
    assert(wControl && wRework && wDup);

    for (const w of weavers) {
      await cloudInvoke("admin.upsertWeaverProfile", {
        userId: w.userId,
        phone: w.phone,
        realName: w.realName,
        nickname: w.realName,
        weaverNo: w.weaverNo,
        regionCode: "jzh",
        pool: "live",
        shippingMode: "auto_pickup",
        doudianShopId: "D1",
        doudianAddrSyncState: "synced",
        acceptingOrders: false,
        dailyCapacityMin: 100,
        creditScore: 100,
        sendAddress: { province: w.province, city: w.city, district: w.district, detail: w.detail, contactName: w.realName, contactPhone: w.phone },
      });
      await cloudInvoke("auth.login", { phoneCode: `wx_phone_${w.phone}`, nickname: w.realName }, { app: "mp-weaver", openid: w.openid });
      const stickers = await cloudInvoke<{ codes: string[] }>("admin.generateBagStickers", { weaverId: w.userId, qty: 4 });
      w.bagCodes.push(...(stickers.codes ?? []));
    }

    const cloudNowSec0 = Math.floor((await getCloudNowMs()) / 1000);
    const baseProducts = SIM_STYLES.map((st) => makeTwinProduct({ productId: st.productId, skuId: st.skuId, skuCode: st.skuCode, title: st.name, priceFen: st.priceFen, stockNum: 30 }));
    await chaosPost("/__chaos/seed", {
      products: baseProducts,
      addresses: weavers.map((w, idx) => makeTwinAddress(w, idx === 0)),
      orders: [makeOrderAt(extControlId, cloudNowSec0)],
      aftersales: [],
      parcels: [],
      shippingBills: [],
    });

    mp.ideObj("open_project_window", ["--project", WEAVER_PROJ]);
    mp.ideObj("simulator_refresh", ["--project", WEAVER_PROJ]);
    await sleep(1500);
    await mp.waitForAppReady();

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
      allowedOrderIds,
      ports: { twinPort, cloudPort, workstationPort, webhookPort: alertWebhook.port },
      startClockCst: formatCstDateTime(startClockMs),
    }, allowedOrderIds);
    lastPassedStep = "0　环境预检";

    return { cloud, alertWebhook, weavers: [wControl, wRework, wDup] as [SimWeaverSpec, SimWeaverSpec, SimWeaverSpec] };
  };

  const cleanup = async () => {
    try { mp.disconnectMpTeardown(); } catch (mpErr) { console.warn("[p102:cleanup] mp disconnect ignored:", mpErr instanceof Error ? mpErr.message : String(mpErr)); }
    if (adminSpaceCreated) {
      await runEgoBrowserScript(
        `const fs = await import("node:fs"); try { const t = await useTaskSpace(${JSON.stringify(adminEgoSpace)}); await t.finish({ keep: [] }); } catch (err) { console.warn("[p102:cleanup] finish admin space:", err?.message || err); } fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");`,
        { childEnv: egoEnv, timeoutMs: 15_000 },
      ).catch((closeErr: unknown) => { console.warn("[p102:cleanup] finish admin space ignored:", closeErr instanceof Error ? closeErr.message : String(closeErr)); });
      await closeDedicatedEgoSpace(adminEgoSpace, undefined, egoEnv).catch((closeErr: unknown) => { console.warn("[p102:cleanup] close admin space ignored:", closeErr instanceof Error ? closeErr.message : String(closeErr)); });
    }
    await closeDedicatedEgoSpace(doudianEgoSpace, doudianEgoSpace, egoEnv).catch((closeErr: unknown) => { console.warn("[p102:cleanup] close doudian space ignored:", closeErr instanceof Error ? closeErr.message : String(closeErr)); });
    await terminateProcess(wsProc, `workstation :${workstationPort}`);
    if (cloud) await cloud.stop();
    await terminateProcess(twinProc, `digital twin :${twinPort}`);
    if (alertWebhook) await alertWebhook.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (rmErr) { console.warn("[p102:cleanup] rmSync ignored:", rmErr instanceof Error ? rmErr.message : String(rmErr)); }
  };

  return {
    runId,
    outDir,
    t0,
    liveTree,
    startClockMs,
    twinOrigin,
    cloudOrigin,
    adminUrl,
    adminEgoSpace,
    extControlId,
    extReworkId,
    extDupId,
    allowedOrderIds,
    bankCryptoSecret,
    twinLogChunks,
    cloudLogChunks,
    wsLogChunks,
    screenshots,
    stepRecords,
    mpConsoleRawCaptures,
    requiredConsoleMarkers,
    mp,
    runAdminEgo,
    runVerifiedAdminReconcileWave,
    getCloud: () => cloud,
    getAlertWebhook: () => alertWebhook,
    setStep: (label) => { currentStepLabel = label; },
    getCurrentStepLabel: () => currentStepLabel,
    getLastPassedStep: () => lastPassedStep,
    markPassed,
    waitMpCacheExpiry,
    touchMpFetch,
    stagePngInMp,
    makeOrderAt,
    cloudInvokeRaw,
    cloudInvoke,
    cloudDevCron,
    chaosPost,
    chaosState,
    getCloudNowMs,
    advanceUnifiedClock,
    bootstrap,
    cleanup,
  };
}
