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
  waitForCondition,
  waitForHealth,
  type IsolatedServerHandle,
} from "../sim/_lib/cloudSim.ts";
import { SIM_STYLES, makeSimWeavers, makeTwinAddress, makeTwinOrder, makeTwinProduct, type SimWeaverSpec } from "../sim/_lib/twinFixtures.ts";
import { closeDedicatedEgoSpace, runEgoBrowserScript, type ChaosState } from "../sim/_lib/twinStack.ts";
import {
  P102_TEST_CARDS,
  runP1ReworkPostQcAndSettle,
  type P1ReworkBranchRuntime,
} from "./p1ReworkPostQcSteps.ts";
import { recordRunFromDirectory } from "./receipt.ts";
import { makeSolidPng, redactText, sha256Hex, writeRedactedJson } from "./redaction.ts";
import {
  WEAVER_PROJ,
  createAdminEgoRunner,
  createMpDriver,
  createReconcileWaveHelper,
  getFreePort,
  startMockAlertWebhookServer,
  writeClockPreload,
  writeDynamicOffsetAtomic,
} from "./runtimeAndDrivers.ts";
import { computeWatchedTreeState } from "./treeHash.ts";
import { isRecord, type StepRecord } from "./types.ts";
import {
  assertDeepBlindQcRedacted,
  assertRealModalSpy,
  assertRealPreviewSpyAndShots,
  assertUnifiedOfferCountdown,
} from "./validators.ts";

const TWIN_DAEMON_SCRIPT = path.join(REPO_ROOT, ".agents/skills/verify-wxtz-bizflow/scripts/twin-daemon.ts");
const ADMIN_PASSCODE = "wxtz-p102-passcode-2026";
const OPERATOR_ID = "usr_admin_p102";

export interface P1ReworkRunOptions {
  runId: string;
  outDir: string;
  recordReceipt: boolean;
  commitReceipt: boolean;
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

export async function runP1ReworkAcceptance(opts: P1ReworkRunOptions): Promise<void> {
  const { runId, outDir, recordReceipt, commitReceipt } = opts;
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

    const makeOrderAt = (extId: string, nowSec: number) => {
      const o = makeTwinOrder({ orderId: extId, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件", paidFen: 5800, qty: 1 });
      o.create_time = nowSec - 600;
      o.pay_time = nowSec - 590;
      o.update_time = nowSec - 540;
      o.exp_ship_time = nowSec + 48 * 3600;
      o.order_status_info.dead_line_time = nowSec + 48 * 3600;
      return o;
    };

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
      allowedOrderIds,
      ports: { twinPort, cloudPort, workstationPort, webhookPort: alertWebhook.port },
      startClockCst: formatCstDateTime(startClockMs),
    }, allowedOrderIds);
    lastPassedStep = "0　环境预检";

    currentStepLabel = "1　三单同步冷却派单与织女接单";
    const runAdminSyncAll = async (shotName: string) => {
      await runAdminEgo<{ syncToast: string }>(`
        const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
        const page = task.page("p1");
        const preCount = await page.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.includes("/api/workstation/sync-orders")).length);
        await openManualMenu(page);
        await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
        await page.click('#manualMenuPopover button[data-wave="sync_all"]');
        await page.waitForFunction((pre) => {
          const entries = performance.getEntriesByType("resource").filter((e) => e.name.includes("/api/workstation/sync-orders"));
          return entries.length > pre && Boolean(document.querySelector("#toast.show")) && (document.querySelector("#toastText")?.textContent || "").includes("同步完成");
        }, preCount, { timeout: 45000 });
        const syncToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
        await page.waitForTimeout(300);
        await page.screenshot({ path: ${JSON.stringify(path.join(outDir, shotName))} });
        fs.writeFileSync(OUT_FILE, JSON.stringify({ syncToast }), "utf8");
      `, 90_000);
      screenshots.push(shotName);
    };

    const lookupOrder = (extId: string, label: string) =>
      waitForCondition(async () => {
        const c = await cloudInvoke<{ found: boolean; packageId?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: extId });
        if (!c.found || !c.packageId) return null;
        const ord = (readDbSnapshot(cloud!.dbFile).collections.orders ?? []).find((o) => o.externalOrderId === extId);
        return typeof ord?._id === "string" ? { orderId: ord._id, packageId: c.packageId } : null;
      }, { timeoutMs: 15_000, pollMs: 300, label });

    const dispatchSingleOrderToWeaver = async (pkgId: string, weaver: SimWeaverSpec, label: string) => {
      await cloudInvoke("admin.manageWeaverStatus", { userId: weaver.userId, acceptingOrders: true });
      const dt = await cloudDevCron("cron.dispatchTick");
      assert.equal(Number(dt.dispatchedCount), 1, `${label}: expected dispatchedCount=1, got ${String(dt.dispatchedCount)}`);
      const pkg = (readDbSnapshot(cloud!.dbFile).collections.orderPackages ?? []).find((p) => p._id === pkgId);
      assert.equal(pkg?.assignedWeaverId, weaver.userId, `${label}: expected assignedWeaverId=${weaver.userId}, got ${String(pkg?.assignedWeaverId)}`);
      await cloudInvoke("admin.manageWeaverStatus", { userId: weaver.userId, acceptingOrders: false });
    };

    await runAdminSyncAll("02b-step01-synced-control.png");
    const controlIds = await lookupOrder(extControlId, "control order pulled");
    await advanceUnifiedClock(16 * 60_000, "cool control order (-32m)");
    await dispatchSingleOrderToWeaver(controlIds.packageId, wControl, "control");

    await chaosPost("/__chaos/seed", { mode: "merge", orders: [makeOrderAt(extReworkId, Math.floor((await getCloudNowMs()) / 1000))] });
    await runAdminSyncAll("02c-step01-synced-rework.png");
    const reworkIds = await lookupOrder(extReworkId, "rework order pulled");
    await advanceUnifiedClock(16 * 60_000, "cool rework order (-16m)");
    await dispatchSingleOrderToWeaver(reworkIds.packageId, wRework, "rejectReworkBranch");

    await chaosPost("/__chaos/seed", { mode: "merge", orders: [makeOrderAt(extDupId, Math.floor((await getCloudNowMs()) / 1000))] });
    await runAdminSyncAll("02d-step01-synced-dup.png");
    const dupIds = await lookupOrder(extDupId, "dup order pulled");
    const zeroAdv = await advanceUnifiedClock(16 * 60_000, "cool dup order and reach 0ms offset");
    const clockSamplingDeltaMs = Math.abs(zeroAdv.nowUtcMs - mp.readMpRealNowMs());
    assert(clockSamplingDeltaMs < 5_000, `Clock parity delta >= 5000ms: ${clockSamplingDeltaMs}ms`);
    await dispatchSingleOrderToWeaver(dupIds.packageId, wDup, "duplicatePhotoBranch");

    const branches: P1ReworkBranchRuntime[] = [
      { key: "control", externalOrderId: extControlId, orderId: controlIds.orderId, packageId: controlIds.packageId, fulfillWeaver: wControl, cardNo: P102_TEST_CARDS[0], initialReviewId: "", bagCode: wControl.bagCodes[0]!, trackingNo: "", deliverySec: 0 },
      { key: "rejectReworkBranch", externalOrderId: extReworkId, orderId: reworkIds.orderId, packageId: reworkIds.packageId, fulfillWeaver: wRework, cardNo: P102_TEST_CARDS[1], initialReviewId: "", bagCode: wRework.bagCodes[0]!, trackingNo: "", deliverySec: 0 },
      { key: "duplicatePhotoBranch", externalOrderId: extDupId, orderId: dupIds.orderId, packageId: dupIds.packageId, fulfillWeaver: wDup, cardNo: P102_TEST_CARDS[2], initialReviewId: "", bagCode: wDup.bagCodes[0]!, trackingNo: "", deliverySec: 0 },
    ];

    for (const br of branches) {
      await cloudInvoke("admin.manageWeaverStatus", { userId: br.fulfillWeaver.userId, acceptingOrders: true });
      mp.wireWeaver(br.fulfillWeaver.openid, cloudOrigin, true);
      mp.nav("reLaunch", "/pages/workbench/index", ["--wait", "1"]);
      await mp.waitForData("", (d) => isRecord(d) && isRecord(d.primaryOffer) && d.primaryOffer._id === br.packageId, { timeoutMs: 12_000, label: `${br.key} offer visible` });
      await mp.tapSlotted(".offer-hero-card .detail-link", 0, `${br.key} open offer detail`);
      await mp.waitForRoute("pages/offer-detail/index", 10_000);
      const detail = await mp.waitForData<Record<string, unknown>>("", (v) => isRecord(v) && isRecord(v.pkg) && v.pkg._id === br.packageId, { label: `${br.key} offer-detail` });
      if (br.key === "duplicatePhotoBranch") {
        assertUnifiedOfferCountdown(detail.remainMin);
      } else {
        assert(typeof detail.remainMin === "number" && detail.remainMin >= 20 && detail.remainMin <= 60, `${br.key}: unexpected remainMin=${String(detail.remainMin)}`);
      }
      mp.tapRaw('button.v10-cta[data-decision="accept"]');
      await mp.waitForRoute("pages/work/index", 10_000);
      await mp.waitForData("headWork", (v) => isRecord(v) && v._id === br.packageId && v.status === "making", { timeoutMs: 10_000, label: `${br.key} making` });
      touchMpFetch();
      await cloudInvoke("admin.manageWeaverStatus", { userId: br.fulfillWeaver.userId, acceptingOrders: false });
    }
    mp.shotMp("03-step01-accepted.jpg");

    markPassed({
      externalOrderId: extControlId,
      step: "1　三单同步冷却派单与织女接单",
      entryAction: "抖店孪生造3笔独立订单并同步、过15分钟冷静期分别派给3位新手织女并全部接单",
      expected: "3单各归1位不同织女，reviewMode=required，跨端时钟偏差<5s，均进入 making",
      actual: `3单已分别接单进入 making，跨端时差 ${clockSamplingDeltaMs}ms`,
      relatedIds: branches.map((b) => `${b.key}:${b.packageId}/${b.fulfillWeaver.weaverNo}`).join(", "),
      evidence: "02b-step01-synced-control.png, 02c-step01-synced-rework.png, 02d-step01-synced-dup.png, 03-step01-accepted.jpg",
      verdict: "通过",
    });

    currentStepLabel = "2　三单首次交图（含跨单重复图转人工核对）";
    const frontCtrlBuf = makeSolidPng(20, 20, [210, 60, 60]);
    const sideCtrlBuf = makeSolidPng(22, 22, [60, 170, 90]);
    const frontRew1Buf = makeSolidPng(24, 24, [50, 90, 210]);
    const sideRew1Buf = makeSolidPng(26, 26, [220, 150, 40]);
    const sideDup1Buf = makeSolidPng(28, 28, [160, 60, 190]);

    const submitTwoPhotosViaMp = async (
      br: P1ReworkBranchRuntime,
      frontName: string,
      frontBuf: Buffer,
      sideName: string,
      sideBuf: Buffer,
      viaPattern: boolean,
    ) => {
      mp.wireWeaver(br.fulfillWeaver.openid, cloudOrigin, true);
      mp.nav("reLaunch", "/pages/work/index", ["--wait", "1"]);
      await mp.waitForData("headWork", (v) => isRecord(v) && v._id === br.packageId && v.status === "making", { timeoutMs: 12_000, label: `${br.key} headWork making` });
      if (viaPattern) {
        mp.tapRaw("button.v10-cta");
        await mp.waitForRoute("pages/pattern/index", 10_000);
        await mp.waitForData("", (d) => isRecord(d) && Boolean(d.currStep), { label: `${br.key} pattern loaded` });
        for (let stepIdx = 0; stepIdx < 20; stepIdx++) {
          if (mp.getData("isLastStep") === true) break;
          mp.tapRaw('button.next-round-btn[data-delta="1"]');
          await sleep(150);
        }
        assert.equal(mp.getData("isLastStep"), true);
        mp.tapRaw("button.done-btn");
      } else {
        await mp.tapSlotted(".work-step-dot", 1, `${br.key} jump to submit photos`);
      }
      await mp.waitForRoute("pages/submit/index", 10_000);
      await mp.waitForData("", (d) => isRecord(d) && d.step === "front" && d.packageId === br.packageId, { label: `${br.key} submit front` });

      const fPath = stagePngInMp(frontName, frontBuf);
      mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: fPath, size: frontBuf.length, fileType: "image" }] });
      await mp.tapSlotted(".upload-inner", 0, `${br.key} upload front`);
      await mp.waitForData("step", (v) => v === "side", { timeoutMs: 10_000, label: `${br.key} advance to side` });

      const sPath = stagePngInMp(sideName, sideBuf);
      mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: sPath, size: sideBuf.length, fileType: "image" }] });
      await mp.tapSlotted(".upload-inner", 0, `${br.key} upload side`);
      await mp.waitForData("sidePlumpness", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { timeoutMs: 10_000, label: `${br.key} side uploaded` });

      mp.tapRaw("button.v10-cta");
      await mp.waitForData("step", (v) => v === "photo_wait", { timeoutMs: 10_000, label: `${br.key} photo_wait` });
      touchMpFetch();
    };

    await submitTwoPhotosViaMp(branches[0]!, "p102-ctrl-f.png", frontCtrlBuf, "p102-ctrl-s.png", sideCtrlBuf, true);
    await submitTwoPhotosViaMp(branches[1]!, "p102-rew1-f.png", frontRew1Buf, "p102-rew1-s.png", sideRew1Buf, true);
    await submitTwoPhotosViaMp(branches[2]!, "p102-dup1-f.png", frontCtrlBuf, "p102-dup1-s.png", sideDup1Buf, true);

    const dupWaitData = await mp.waitForData<Record<string, unknown>>("", (d) => isRecord(d) && d.step === "photo_wait" && d.photoManualCheck === true, { timeoutMs: 8000, label: "dup photoManualCheck true on submit" });
    assert.equal(dupWaitData.photoManualCheck, true);
    mp.shotMp("04a-step02-dup-manual-check-submit.jpg");

    mp.nav("reLaunch", "/pages/work/index", ["--wait", "1"]);
    const dupWorkHead = await mp.waitForData<Record<string, unknown>>(
      "headWork",
      (v) => isRecord(v) && v._id === branches[2]!.packageId && v.status === "photo_review" && v.photoManualCheck === true,
      { timeoutMs: 10_000, label: "dup headWork photoManualCheck true" },
    );
    assert.equal(dupWorkHead.statusText, "人工核对中");
    mp.shotMp("04b-step02-dup-manual-check-work.jpg");
    const weaverManualCheckUiVerified = true;

    const snapStep2 = readDbSnapshot(cloud.dbFile);
    const findRev = (pkgId: string, status: string) =>
      (snapStep2.collections.photoReviews ?? []).find((r) => r.targetId === pkgId && r.status === status);
    const ctrlRev1 = findRev(branches[0]!.packageId, "pending");
    const rewRev1 = findRev(branches[1]!.packageId, "pending");
    const dupRev1 = findRev(branches[2]!.packageId, "needs_admin");
    assert(ctrlRev1 && rewRev1 && dupRev1, "Expected pending reviews for control/rework and needs_admin for duplicate");
    assert.equal(dupRev1.duplicateFlag, true);
    const dupAlertTkt = (snapStep2.collections.tickets ?? []).find((t) => t._id === `tkt_qc_dup_${String(dupRev1._id)}`);
    assert(dupAlertTkt && dupAlertTkt.status === "open", "Expected open tkt_qc_dup_<revId> after duplicate photo submission");
    branches[0]!.initialReviewId = String(ctrlRev1._id);
    branches[1]!.initialReviewId = String(rewRev1._id);
    branches[2]!.initialReviewId = String(dupRev1._id);

    markPassed({
      externalOrderId: extControlId,
      step: "2　三单首次交图（含跨单重复图转人工核对）",
      entryAction: "对照单与返工单上传互异双图进入待盲审；重图单复用对照单正面图触发跨单哈希命中转 needs_admin",
      expected: "前两单 pending，重图单 duplicateFlag=true/needs_admin 且建 open 告警工单；小程序中性展示「已转人工核对」与「人工核对中」",
      actual: `ctrl=${branches[0]!.initialReviewId}(pending), rew=${branches[1]!.initialReviewId}(pending), dup=${branches[2]!.initialReviewId}(needs_admin + tkt_qc_dup open + 织女端人工核对中)`,
      relatedIds: branches.map((b) => `${b.key}:${b.initialReviewId}`).join(", "),
      evidence: "04a-step02-dup-manual-check-submit.jpg, 04b-step02-dup-manual-check-work.jpg",
      verdict: "通过",
    });

    const enterReviewerSession = async () => {
      mp.nav("switchTab", "/pages/income/index", ["--wait", "1"]);
      await mp.waitForData("payableYuan", (v) => typeof v === "string", { label: "income loaded before reviewer" });
      await mp.tapSlotted(".mt-auto .brand-act", 2, "income about link");
      await mp.waitForRoute("pages/about/index", 8000);
      await sleep(250);
      await mp.enterHiddenReviewerLogin();
      mp.wireWeaver("oid_staff_rev_01", cloudOrigin);
      mp.inputFormField("username", "rev_01", "reviewer username");
      mp.inputFormField("password", "123456", "reviewer password");
      await sleep(200);
      mp.tapRaw("button.v10-cta");
      await mp.waitForRoute("pages/reviewer/index", 8000);
      const tok = String(mp.evalFn('function() { var a = getApp(); var s = (a && a.globalData && a.globalData.reviewerSession) || wx.getStorageSync("wxtz_reviewer_session"); return s && s.token ? s.token : ""; }') ?? "");
      assert(tok.length > 10, "Missing reviewer session token");
      return tok;
    };

    const openReviewCardInMp = async (reviewId: string) => {
      const curActive = mp.getData("activeCard");
      if (!isRecord(curActive) || curActive._id !== reviewId) {
        if (isRecord(curActive) && typeof curActive._id === "string" && curActive._id.length > 0) {
          const sr = mp.queryBoundingRects(".summary-strip")[0];
          assert(sr && sr.width > 0);
          mp.ideObj("automation_element_action", ["--project", WEAVER_PROJ, "--action", "tap", "--x", String(Math.round(sr.right - 36)), "--y", String(Math.round(sr.top + sr.height / 2))]);
          await mp.waitForData("activeCard", (v) => !isRecord(v) || !v._id, { timeoutMs: 6000, label: "back to reviewer queue" });
        }
        const pending = await mp.waitForData<Array<Record<string, unknown>>>(
          "pendingReviews",
          (arr) => Array.isArray(arr) && arr.some((r) => isRecord(r) && r._id === reviewId),
          { timeoutMs: 10_000, label: `pendingReviews has ${reviewId}` },
        );
        const idx = pending.findIndex((r) => r._id === reviewId);
        await mp.tapSlotted(".queue-foot", idx, `reviewer queue-card[${idx}] (${reviewId})`);
      }
      const card = await mp.waitForData<Record<string, unknown>>("activeCard", (v) => isRecord(v) && v._id === reviewId, { timeoutMs: 10_000, label: `activeCard ${reviewId}` });
      await sleep(2300);
      assert.equal(mp.getData("minDwellReady"), true);
      return card;
    };

    const exitReviewerViaRealModal = async (shotName: string) => {
      const activeAfter = mp.getData("activeCard");
      if (isRecord(activeAfter) && typeof activeAfter._id === "string" && activeAfter._id.length > 0) {
        const sr = mp.queryBoundingRects(".summary-strip")[0];
        assert(sr && sr.width > 0);
        mp.ideObj("automation_element_action", ["--project", WEAVER_PROJ, "--action", "tap", "--x", String(Math.round(sr.right - 36)), "--y", String(Math.round(sr.top + sr.height / 2))]);
        await mp.waitForData("activeCard", (v) => !isRecord(v) || !v._id, { timeoutMs: 6000, label: "back to queue before exit" });
      }
      await mp.tapSlotted(".rev-header .brand-act", 0, "exit reviewer");
      await sleep(500);
      mp.shotMp(shotName);
      await mp.clickMpNativeModalConfirmViaCua("确认退出");
      await mp.waitForRoute("pages/income/index", 8000);
    };

    const forbiddenTokens = [
      ...weavers.flatMap((w) => [w.userId, w.weaverNo, w.realName, w.phone, w.openid]),
      ...branches.flatMap((b) => [b.orderId, b.externalOrderId]),
    ];

    currentStepLabel = "3　首次盲审（对照单通过、返工单退回、重图单隔离）";
    const revToken1 = await enterReviewerSession();
    const step03Probe = `[P102_CONSOLE_PROBE_STEP03_${runId}]`;
    requiredConsoleMarkers.push(step03Probe);
    mp.evalFn(`function() { console.info(${JSON.stringify(step03Probe)}); return true; }`);
    await sleep(200);
    assert(mp.installRealPreviewSpy(), "Failed to install wx.previewImage spy");
    assert(mp.installRealModalSpy(), "Failed to install wx.showModal spy");

    const pendingList1 = await mp.waitForData<Array<Record<string, unknown>>>(
      "pendingReviews",
      (arr) => Array.isArray(arr) && arr.some((r) => isRecord(r) && r._id === branches[0]!.initialReviewId) && arr.some((r) => isRecord(r) && r._id === branches[1]!.initialReviewId),
      { timeoutMs: 10_000, label: "pendingReviews has control & rework" },
    );
    const blindQueueExcludedNeedsAdmin = !pendingList1.some((r) => isRecord(r) && r._id === branches[2]!.initialReviewId);
    assert.equal(blindQueueExcludedNeedsAdmin, true, "needs_admin duplicate review must NOT appear in blind reviewer queue");

    const ctrlCardApi = await cloudInvoke<Record<string, unknown>>("reviewer.getCard", { reviewId: branches[0]!.initialReviewId }, { app: "mp-weaver", openid: "oid_staff_rev_01", reviewerToken: revToken1 });
    const rewCardApi = await cloudInvoke<Record<string, unknown>>("reviewer.getCard", { reviewId: branches[1]!.initialReviewId }, { app: "mp-weaver", openid: "oid_staff_rev_01", reviewerToken: revToken1 });
    assertDeepBlindQcRedacted([pendingList1, ctrlCardApi, rewCardApi], forbiddenTokens);

    const ctrlActiveCard = await openReviewCardInMp(branches[0]!.initialReviewId);
    const activePhotos = Array.isArray(ctrlActiveCard.photos) ? (ctrlActiveCard.photos as Array<{ url: string }>) : [];
    assert(activePhotos.length >= 2 && activePhotos[0]?.url && activePhotos[1]?.url);
    const cardShotPath = mp.shotMp("08a-step03-reviewer-card.jpg");
    await mp.tapSlotted(".slot-img", 0, "reviewer preview front");
    await sleep(600);
    const frontPreviewShotPath = mp.shotMp("08b-step03-preview-front.jpg");
    await mp.dismissMpPreviewOverlayViaCua("1");
    await sleep(300);
    await mp.tapSlotted(".slot-img", 1, "reviewer preview side");
    await sleep(600);
    const sidePreviewShotPath = mp.shotMp("08c-step03-preview-side.jpg");
    await mp.dismissMpPreviewOverlayViaCua("2");
    await sleep(300);
    const afterCloseShotPath = mp.shotMp("08c2-step03-preview-closed.jpg");
    const previewSpySnap = mp.readPreviewSpy();
    const previewCheck = assertRealPreviewSpyAndShots({
      spy: previewSpySnap,
      expectedUrls: [activePhotos[0].url, activePhotos[1].url],
      cardShotBytes: fs.readFileSync(cardShotPath),
      frontPreviewShotBytes: fs.readFileSync(frontPreviewShotPath),
      sidePreviewShotBytes: fs.readFileSync(sidePreviewShotPath),
    });
    const previewAudit = { spy: previewSpySnap, shotHashes: previewCheck.shotHashes, closedShotHash: sha256Hex(fs.readFileSync(afterCloseShotPath)) };

    mp.tapRaw('button.v-exquisite[data-verdict="exquisite"]');
    await mp.waitForData("activeCard", (v) => !isRecord(v) || v._id !== branches[0]!.initialReviewId, { timeoutMs: 8000, label: "control review approved" });

    await openReviewCardInMp(branches[1]!.initialReviewId);
    mp.tapRaw("button.v-reject");
    await mp.waitForData("rejectPanelOpen", (v) => v === true, { timeoutMs: 6000, label: "reject panel opened" });
    await sleep(250);
    await mp.tapSlotted(".tag-grid >>> .part-chip", 1, "pick reject chip 1 (五官歪斜)");
    await sleep(200);
    await mp.tapSlotted(".tag-grid >>> .part-chip", 2, "pick reject chip 2 (瘪塌露棉)");
    await mp.waitForData("partTagOptions", (arr) => Array.isArray(arr) && arr.filter((it) => isRecord(it) && it.selected === true).length >= 2, { timeoutMs: 6000, label: "2 part tags selected" });
    mp.shotMp("08d-step03-reviewer-reject-tags.jpg");
    mp.tapRaw("button.v10-cta.danger-cta");
    await mp.waitForData("activeCard", (v) => !isRecord(v) || v._id !== branches[1]!.initialReviewId, { timeoutMs: 8000, label: "rework review rejected" });

    await exitReviewerViaRealModal("08e-step03-reviewer-exit-modal.jpg");

    const snapStep3 = readDbSnapshot(cloud.dbFile);
    assert.equal((snapStep3.collections.photoReviews ?? []).find((r) => r._id === branches[0]!.initialReviewId)?.status, "approved");
    assert.equal((snapStep3.collections.orderPackages ?? []).find((p) => p._id === branches[0]!.packageId)?.status, "awaiting_seal");
    assert.equal((snapStep3.collections.photoReviews ?? []).find((r) => r._id === branches[1]!.initialReviewId)?.status, "rejected");
    assert.equal((snapStep3.collections.orderPackages ?? []).find((p) => p._id === branches[1]!.packageId)?.status, "making");

    markPassed({
      externalOrderId: extControlId,
      step: "3　首次盲审（对照单通过、返工单退回、重图单隔离）",
      entryAction: "盲审员登录 rev_01，验证重图单不入队列、零身份泄露，真实未mock预览通过对照单并勾2部位退回返工单后弹窗退出",
      expected: "对照单 approved->awaiting_seal；返工单 rejected(带部位标签)->making；重图单隔离不在盲审队列",
      actual: "对照单通过，返工单带2部位标签退回 making，重图单未进入盲审队列，0身份泄露",
      relatedIds: `ctrl=${branches[0]!.initialReviewId}, rew=${branches[1]!.initialReviewId}`,
      evidence: "08a-step03-reviewer-card.jpg, 08b-step03-preview-front.jpg, 08c-step03-preview-side.jpg, 08d-step03-reviewer-reject-tags.jpg, 08e-step03-reviewer-exit-modal.jpg",
      verdict: "通过",
    });

    currentStepLabel = "4　运营人工核对重图退回与两单返工重提";
    const emptyRejectRes = await cloudInvokeRaw("admin.arbitratePhotoReview", {
      reviewId: branches[2]!.initialReviewId,
      approve: false,
      rejectReason: "   ",
      rejectPartTags: [],
    });
    const emptyRejectArbitrationCode = String(emptyRejectRes.json.code ?? "");
    assert(!emptyRejectRes.json.ok && emptyRejectArbitrationCode === "VALIDATION_ERROR", `Expected VALIDATION_ERROR on empty reject reason, got ${emptyRejectRes.rawText}`);

    const dupTaskTid = `rev:${branches[2]!.initialReviewId}`;
    const adminRetakeUi = await runAdminEgo<{ toastText: string }>(`
      const task = await useTaskSpace(${JSON.stringify(adminEgoSpace)});
      const page = task.page("p1");
      const retakeSel = ${JSON.stringify(`button[data-retake="${dupTaskTid}"]`)};
      await page.reload();
      await page.waitForFunction((sel) => !document.body.classList.contains("helper-offline") && Boolean(document.querySelector(sel)), retakeSel, { timeout: 20000 });
      await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "09a-step04-admin-dup-card.png"))} });
      const detIdx = await page.evaluate((sel) => {
        return Array.from(document.querySelectorAll("details.card-more-details")).findIndex((d) => Boolean(d.querySelector(sel)));
      }, retakeSel);
      if (detIdx < 0) throw new Error("Missing details.card-more-details parent for retake button");
      await page.evaluate((idx) => {
        const sum = document.querySelectorAll("details.card-more-details")[idx]?.querySelector("summary");
        if (!sum) throw new Error("Missing summary element");
        sum.click();
      }, detIdx);
      await page.waitForFunction((sel) => {
        const el = document.querySelector(sel);
        return Boolean(el && el.getClientRects().length > 0 && !el.closest("details:not([open])"));
      }, retakeSel, { timeout: 5000 });
      await page.evaluate(() => document.querySelector("#toast")?.classList.remove("show"));
      await page.click(retakeSel);
      await page.waitForFunction((sel) => {
        const t = document.querySelector("#toastText")?.textContent || "";
        return !document.querySelector(sel) && Boolean(document.querySelector("#toast.show")) && t.includes("已退回仅重拍照片");
      }, retakeSel, { timeout: 15000 });
      const toastText = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
      await page.waitForTimeout(300);
      await page.screenshot({ path: ${JSON.stringify(path.join(outDir, "09b-step04-admin-dup-retaken.png"))} });
      fs.writeFileSync(OUT_FILE, JSON.stringify({ toastText }), "utf8");
    `, 60_000);
    screenshots.push("09a-step04-admin-dup-card.png", "09b-step04-admin-dup-retaken.png");
    assert(adminRetakeUi.toastText.includes("已退回仅重拍照片"), `Unexpected admin retake toast: ${adminRetakeUi.toastText}`);
    const adminRetakeToastVerified = true;

    const snapAfterAdminRetake = readDbSnapshot(cloud.dbFile);
    assert.equal((snapAfterAdminRetake.collections.photoReviews ?? []).find((r) => r._id === branches[2]!.initialReviewId)?.status, "rejected");
    assert.equal((snapAfterAdminRetake.collections.tickets ?? []).find((t) => t._id === `tkt_qc_dup_${branches[2]!.initialReviewId}`)?.status, "resolved");
    assert.equal((snapAfterAdminRetake.collections.orderPackages ?? []).find((p) => p._id === branches[2]!.packageId)?.status, "making");

    let weaverWorkRejectBannerVerified = false;
    let weaverSubmitRejectStateVerified = false;
    const reworkFreshImgs: Array<[P1ReworkBranchRuntime, string, Buffer, string, Buffer, string]> = [
      [branches[1]!, "p102-rew2-f.png", makeSolidPng(38, 38, [180, 120, 40]), "p102-rew2-s.png", makeSolidPng(40, 40, [40, 140, 190]), "09c-step04-rework-banner.jpg"],
      [branches[2]!, "p102-dup2-f.png", makeSolidPng(42, 42, [130, 80, 170]), "p102-dup2-s.png", makeSolidPng(44, 44, [90, 180, 120]), "09d-step04-dup-rework-banner.jpg"],
    ];
    for (const [br, fName, fBuf, sName, sBuf, shotName] of reworkFreshImgs) {
      mp.wireWeaver(br.fulfillWeaver.openid, cloudOrigin, true);
      mp.nav("reLaunch", "/pages/work/index", ["--wait", "1"]);
      const hw = await mp.waitForData<Record<string, unknown>>(
        "headWork",
        (v) => isRecord(v) && v._id === br.packageId && v.status === "making" && v.hasRejectionHint === true,
        { timeoutMs: 12_000, label: `${br.key} work reject banner` },
      );
      assert(typeof hw.rejectReasonText === "string" && hw.rejectReasonText.trim().length > 0, `${br.key} missing rejectReasonText on work page`);
      mp.shotMp(shotName);
      if (br.key === "rejectReworkBranch") weaverWorkRejectBannerVerified = true;

      await mp.tapSlotted(".work-step-dot", 1, `${br.key} open submit for rework`);
      await mp.waitForRoute("pages/submit/index", 10_000);
      const subData = await mp.waitForData<Record<string, unknown>>(
        "",
        (d) => isRecord(d) && d.step === "front" && d.packageId === br.packageId && d.hasRejectHint === true,
        { timeoutMs: 10_000, label: `${br.key} submit reject hint` },
      );
      assert(typeof subData.rejectReasonText === "string" && subData.rejectReasonText.trim().length > 0, `${br.key} missing rejectReasonText on submit`);
      if (br.key === "rejectReworkBranch") weaverSubmitRejectStateVerified = true;

      const fPath = stagePngInMp(fName, fBuf);
      mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: fPath, size: fBuf.length, fileType: "image" }] });
      await mp.tapSlotted(".upload-inner", 0, `${br.key} rework front`);
      await mp.waitForData("step", (v) => v === "side", { timeoutMs: 10_000, label: `${br.key} rework side step` });

      const sPath = stagePngInMp(sName, sBuf);
      mp.mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: sPath, size: sBuf.length, fileType: "image" }] });
      await mp.tapSlotted(".upload-inner", 0, `${br.key} rework side`);
      await mp.waitForData("sidePlumpness", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { timeoutMs: 10_000, label: `${br.key} rework side uploaded` });

      mp.tapRaw("button.v10-cta");
      await mp.waitForData("step", (v) => v === "photo_wait" && mp.getData("photoManualCheck") === false, { timeoutMs: 10_000, label: `${br.key} rework submitted normal pending` });
      touchMpFetch();
    }

    const snapStep4 = readDbSnapshot(cloud.dbFile);
    const rewRev2 = (snapStep4.collections.photoReviews ?? []).find((r) => r.targetId === branches[1]!.packageId && r._id !== branches[1]!.initialReviewId && r.status === "pending");
    const dupRev2 = (snapStep4.collections.photoReviews ?? []).find((r) => r.targetId === branches[2]!.packageId && r._id !== branches[2]!.initialReviewId && r.status === "pending");
    assert(rewRev2 && dupRev2, "Expected fresh pending photoReviews for both rework and duplicate branches");
    assert.equal(rewRev2.duplicateFlag, false);
    assert.equal(dupRev2.duplicateFlag, false);
    branches[1]!.reworkReviewId = String(rewRev2._id);
    branches[2]!.reworkReviewId = String(dupRev2._id);

    markPassed({
      externalOrderId: extControlId,
      step: "4　运营人工核对重图退回与两单返工重提",
      entryAction: "校验空原因退回被拦(VALIDATION_ERROR)，运营台真实点开更多菜单退回重拍重图单，两单织女端确认退回提示并重传新双图",
      expected: "重图原告警工单自动 resolved；两单均见退回提示并上传全新不重复双图进入 pending",
      actual: `运营台退回成功(${adminRetakeUi.toastText})，告警工单 resolved，新审照单 rew2=${branches[1]!.reworkReviewId}, dup2=${branches[2]!.reworkReviewId}`,
      relatedIds: `rew2=${branches[1]!.reworkReviewId}, dup2=${branches[2]!.reworkReviewId}`,
      evidence: "09a-step04-admin-dup-card.png, 09b-step04-admin-dup-retaken.png, 09c-step04-rework-banner.jpg, 09d-step04-dup-rework-banner.jpg",
      verdict: "通过",
    });

    currentStepLabel = "5　二次盲审通过两单返工照与弹窗退出";
    const revToken2 = await enterReviewerSession();
    const pendingList2 = await mp.waitForData<Array<Record<string, unknown>>>(
      "pendingReviews",
      (arr) => Array.isArray(arr) && arr.some((r) => isRecord(r) && r._id === branches[1]!.reworkReviewId) && arr.some((r) => isRecord(r) && r._id === branches[2]!.reworkReviewId),
      { timeoutMs: 10_000, label: "pendingReviews has rew2 and dup2" },
    );
    const rew2CardApi = await cloudInvoke<Record<string, unknown>>("reviewer.getCard", { reviewId: branches[1]!.reworkReviewId }, { app: "mp-weaver", openid: "oid_staff_rev_01", reviewerToken: revToken2 });
    const dup2CardApi = await cloudInvoke<Record<string, unknown>>("reviewer.getCard", { reviewId: branches[2]!.reworkReviewId }, { app: "mp-weaver", openid: "oid_staff_rev_01", reviewerToken: revToken2 });
    assertDeepBlindQcRedacted([pendingList2, rew2CardApi, dup2CardApi], forbiddenTokens);

    await openReviewCardInMp(branches[1]!.reworkReviewId!);
    mp.tapRaw('button.v-pass[data-verdict="pass"]');
    await mp.waitForData("activeCard", (v) => !isRecord(v) || v._id !== branches[1]!.reworkReviewId, { timeoutMs: 8000, label: "rew2 approved" });

    await openReviewCardInMp(branches[2]!.reworkReviewId!);
    mp.tapRaw('button.v-exquisite[data-verdict="exquisite"]');
    await mp.waitForData("activeCard", (v) => !isRecord(v) || v._id !== branches[2]!.reworkReviewId, { timeoutMs: 8000, label: "dup2 approved" });

    await exitReviewerViaRealModal("10-step05-reviewer-reapprove-exit.jpg");
    const modalAudit = assertRealModalSpy(mp.readModalSpy(), 2);

    const snapStep5 = readDbSnapshot(cloud.dbFile);
    for (const br of branches) {
      const finalRevId = br.reworkReviewId ?? br.initialReviewId;
      assert.equal((snapStep5.collections.photoReviews ?? []).find((r) => r._id === finalRevId)?.status, "approved");
      assert.equal((snapStep5.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "awaiting_seal");
    }

    markPassed({
      externalOrderId: extControlId,
      step: "5　二次盲审通过两单返工照与弹窗退出",
      entryAction: "盲审员复登 rev_01，验证两单返工重传照零泄露并逐一通过，二次未mock原生弹窗确认退出",
      expected: "rew2 与 dup2 均 approved，三单全部处于 awaiting_seal，wx.showModal 真实调用 2 次",
      actual: "两单返工照均盲审通过，三单全部 awaiting_seal，wx.showModal 未mock真实调用2次",
      relatedIds: `rew2=${branches[1]!.reworkReviewId}, dup2=${branches[2]!.reworkReviewId}`,
      evidence: "10-step05-reviewer-reapprove-exit.jpg",
      verdict: "通过",
    });

    const postQcRes = await runP1ReworkPostQcAndSettle({
      runId,
      outDir,
      startClockMs,
      adminUrl,
      twinOrigin,
      cloudOrigin,
      adminEgoSpace,
      bankCryptoSecret,
      allowedOrderIds,
      cloud,
      branches,
      mp,
      screenshots,
      mpConsoleRawCaptures,
      requiredConsoleMarkers,
      alertWebhook,
      setStep: (label) => { currentStepLabel = label; },
      markPassed,
      waitMpCacheExpiry,
      touchMpFetch,
      stagePngInMp,
      cloudInvoke,
      cloudDevCron,
      chaosPost,
      chaosState,
      getCloudNowMs,
      advanceUnifiedClock,
      runAdminEgo,
      runVerifiedAdminReconcileWave,
    });

    fs.writeFileSync(path.join(outDir, "twin.log"), redactText(twinLogChunks.join(""), allowedOrderIds), "utf8");
    fs.writeFileSync(path.join(outDir, "cloud.log"), redactText(cloudLogChunks.join(""), allowedOrderIds), "utf8");
    fs.writeFileSync(path.join(outDir, "workstation.log"), redactText(wsLogChunks.join(""), allowedOrderIds), "utf8");

    const evidenceFiles = fs.readdirSync(outDir).filter((f) => f !== "summary.json").sort();
    const evidenceHashes = Object.fromEntries(evidenceFiles.map((f) => [f, sha256Hex(fs.readFileSync(path.join(outDir, f)))]));
    const toBranchSummary = (br: P1ReworkBranchRuntime) => ({
      externalOrderId: br.externalOrderId,
      orderId: br.orderId,
      packageId: br.packageId,
      fulfillWeaverId: br.fulfillWeaver.userId,
      initialReviewId: br.initialReviewId,
      ...(br.reworkReviewId ? { reworkReviewId: br.reworkReviewId } : {}),
      bagCode: br.bagCode,
      trackingNo: br.trackingNo,
    });

    writeRedactedJson(path.join(outDir, "summary.json"), {
      ok: true,
      verdict: "P1-02 盲审退回返工与重复图转人工全程通过",
      gitHead: liveTree.gitHead,
      shortCommit: liveTree.shortCommit,
      watchedTreeHash: liveTree.watchedTreeHash,
      watchedWorktreeClean: liveTree.watchedWorktreeClean,
      packageTreeHashes: liveTree.packageTreeHashes,
      runId,
      elapsedMs: Math.round(performance.now() - t0),
      externalOrderId: extControlId,
      allowedOrderIds,
      chain: {
        orderId: controlIds.orderId,
        packageId: controlIds.packageId,
        settlementBatchId: postQcRes.batchId,
        returnedPayeeWeaverId: "usr_w_live_01",
        returnedPayeeRetainedFen: postQcRes.seedReturnedFen,
      },
      branches: {
        control: toBranchSummary(branches[0]!),
        rejectReworkBranch: toBranchSummary(branches[1]!),
        duplicatePhotoBranch: toBranchSummary(branches[2]!),
      },
      reworkChecks: {
        weaverWorkRejectBannerVerified,
        weaverSubmitRejectStateVerified,
      },
      duplicateChecks: {
        blindQueueExcludedNeedsAdmin,
        weaverManualCheckUiVerified,
        emptyRejectArbitrationCode,
        adminRetakeToastVerified,
      },
      todoClearanceChecks: postQcRes.todoClearanceChecks,
      clockChecks: {
        clockSamplingDeltaMs,
        externalSignMs: postQcRes.externalSignMs,
        reconcileNowMs: postQcRes.reconcileNowMs,
      },
      previewAudit,
      modalAudit,
      dailyReconcile: postQcRes.finalReconcile,
      consoleProbesVerified: requiredConsoleMarkers,
      screenshots,
      evidenceHashes,
      steps: stepRecords,
    }, allowedOrderIds);

    if (recordReceipt) {
      await recordRunFromDirectory({
        repoRoot: REPO_ROOT,
        scenarioId: "P1-02-rework",
        runDir: outDir,
        commitMilestone: commitReceipt,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isEnvBlock = msg.startsWith("ENV_BLOCKED_") || currentStepLabel.startsWith("0");
    console.error(`[P1-02 FAIL at ${currentStepLabel}] ${msg}`);
    if (cloud) {
      try { writeRedactedJson(path.join(outDir, "db-snapshot-failure.json"), readDbSnapshot(cloud.dbFile), allowedOrderIds); } catch (e) { console.warn("[p102:fail] db snapshot failed:", e instanceof Error ? e.message : String(e)); }
    }
    try { mp.shotMp("99-failure-mp.jpg"); } catch (e) { console.warn("[p102:fail] mp shot failed:", e instanceof Error ? e.message : String(e)); }
    fs.writeFileSync(path.join(outDir, "twin.log"), redactText(twinLogChunks.join(""), allowedOrderIds), "utf8");
    fs.writeFileSync(path.join(outDir, "cloud.log"), redactText(cloudLogChunks.join(""), allowedOrderIds), "utf8");
    fs.writeFileSync(path.join(outDir, "workstation.log"), redactText(wsLogChunks.join(""), allowedOrderIds), "utf8");
    stepRecords.push({
      externalOrderId: extControlId,
      step: currentStepLabel,
      entryAction: "执行 P1-02 当前步骤",
      expected: "满足 16 号计划 P1-02-rework 通过条件",
      actual: redactText(msg, allowedOrderIds),
      relatedIds: allowedOrderIds.join(","),
      evidence: "db-snapshot-failure.json, 99-failure-mp.jpg",
      verdict: isEnvBlock ? "环境阻断" : "失败",
    });
    writeRedactedJson(path.join(outDir, "summary.json"), {
      ok: false,
      verdict: isEnvBlock ? "环境阻断" : "失败",
      gitHead: liveTree.gitHead,
      shortCommit: liveTree.shortCommit,
      watchedTreeHash: liveTree.watchedTreeHash,
      watchedWorktreeClean: liveTree.watchedWorktreeClean,
      packageTreeHashes: liveTree.packageTreeHashes,
      runId,
      externalOrderId: extControlId,
      allowedOrderIds,
      failureDetail: { failedStep: currentStepLabel, lastPassedStep, error: redactText(msg, allowedOrderIds) },
      screenshots,
      steps: stepRecords,
    }, allowedOrderIds);
    if (recordReceipt) {
      await recordRunFromDirectory({
        repoRoot: REPO_ROOT,
        scenarioId: "P1-02-rework",
        runDir: outDir,
        commitMilestone: false,
      }).catch((recErr: unknown) => {
        console.warn("[p102:fail-receipt] failed:", recErr instanceof Error ? recErr.message : String(recErr));
      });
    }
    process.exitCode = 1;
  } finally {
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
  }
}
