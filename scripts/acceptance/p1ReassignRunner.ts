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
  P1_TEST_CARDS,
  runP1ReassignFulfillAndSettle,
  type P1BranchRuntime,
} from "./p1ReassignFulfillSteps.ts";
import { recordRunFromDirectory } from "./receipt.ts";
import { redactText, sha256Hex, writeRedactedJson } from "./redaction.ts";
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
import { assertUnifiedOfferCountdown } from "./validators.ts";

const TWIN_DAEMON_SCRIPT = path.join(REPO_ROOT, ".agents/skills/verify-wxtz-bizflow/scripts/twin-daemon.ts");
const ADMIN_PASSCODE = "wxtz-p101-passcode-2026";
const OPERATOR_ID = "usr_admin_p101";

export interface P1ReassignRunOptions {
  runId: string;
  outDir: string;
  recordReceipt: boolean;
  commitReceipt: boolean;
}

function makeDistinctOrderIds(count: number): string[] {
  const base = Date.now();
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const tsTail = String(base + i * 17 + 3).slice(-10);
    const prefix = "69261232";
    const sum = [...(prefix + tsTail)].reduce((acc, ch) => acc + Number(ch), 0);
    const check = (sum % 9) + 1;
    const id = `${prefix}${tsTail}${check}`;
    assert(/^\d{19}$/.test(id) && !id.endsWith("0000"), `Invalid generated orderId: ${id}`);
    ids.push(id);
  }
  assert.equal(new Set(ids).size, count, "Generated orderIds must be unique");
  return ids;
}

export async function runP1ReassignAcceptance(opts: P1ReassignRunOptions): Promise<void> {
  const { runId, outDir, recordReceipt, commitReceipt } = opts;
  fs.mkdirSync(outDir, { recursive: true });

  const t0 = performance.now();
  const liveTree = computeWatchedTreeState(REPO_ROOT);
  const realStartMs = Date.now();
  const baseOffsetMs = -109 * 60_000;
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
  const doudianEgoSpace = `wxtz-p101-doudian-${runId}`;
  const adminEgoSpace = `wxtz-p101-admin-${runId}`;
  const [extControlId, extRejectId, extTimeoutId] = makeDistinctOrderIds(3);
  assert(extControlId && extRejectId && extTimeoutId);
  const allowedOrderIds = [extControlId, extRejectId, extTimeoutId];
  const bankCryptoSecret = `wxtz-${runId}-bank-key-2026-min32chars`;

  const twinLogChunks: string[] = [];
  const cloudLogChunks: string[] = [];
  const wsLogChunks: string[] = [];
  const screenshots: string[] = [];
  const stepRecords: StepRecord[] = [];
  const mpConsoleRawCaptures: unknown[] = [];
  const requiredConsoleMarkers: string[] = [];

  const egoEnv = buildIsolatedEnv(process.env, { WXTZ_WORKSTATION_TOKEN: wsToken }, `p101-admin-${runId}`);
  const runAdminEgo = createAdminEgoRunner(egoEnv);
  const mp = createMpDriver({ outDir, cuaSession: `wxtz-p101-${runId.slice(-10)}`, screenshots });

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
    console.log(`[P1-01 ${rec.step}] ${rec.verdict}: ${rec.actual}`);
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
        console.warn(`[p101:seed] hold ${seedOfferId} ignored:`, err instanceof Error ? err.message : String(err));
      });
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
        console.warn(`[p101:seed] disable ${seedUid} ignored:`, err instanceof Error ? err.message : String(err));
      });
    }

    const weavers = makeSimWeavers({ idPrefix: "p101", noBase: 26500, phonePrefix: "1381500", addrPrefix: "addr_p101", streetBase: 500 });
    const [wControl, wReject, wTakeoverA, wTimeout, wTakeoverB] = weavers;
    assert(wControl && wReject && wTakeoverA && wTimeout && wTakeoverB);

    const weaverSpecs: Array<[SimWeaverSpec, number]> = [
      [wControl, 100],
      [wReject, 100],
      [wTakeoverA, 120],
      [wTimeout, 100],
      [wTakeoverB, 120],
    ];
    for (const [w, score] of weaverSpecs) {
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
        dailyCapacityMin: 480,
        creditScore: score,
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
      orders: [makeOrderAt(extTimeoutId, cloudNowSec0)],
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

    writeRedactedJson(path.join(outDir, "00-doctor.json"), {
      runId,
      gitHead: doctorRes.json.gitHead,
      strictAuth: doctorRes.json.strictAuth,
      allowedOrderIds,
      ports: { twinPort, cloudPort, workstationPort, webhookPort: alertWebhook.port },
      startClockCst: formatCstDateTime(startClockMs),
    }, allowedOrderIds);
    lastPassedStep = "0　环境预检";

    currentStepLabel = "1　超时分支60m超时与改派";
    await runAdminSyncAll("02b-step01-timeout-synced.png");
    const timeoutIds = await lookupOrder(extTimeoutId, "timeout order pulled");
    await cloudDevCron("cron.dispatchTick");
    assert.equal((readDbSnapshot(cloud.dbFile).collections.orderPackages ?? []).find((p) => p._id === timeoutIds.packageId)?.status, "confirming");

    await advanceUnifiedClock(16 * 60_000, "pass 15m cooling-off for timeout order (-93m)");
    await cloudInvoke("admin.manageWeaverStatus", { userId: wTimeout.userId, acceptingOrders: true });
    const dtTo1 = await cloudDevCron("cron.dispatchTick");
    const dtTo2 = await cloudDevCron("cron.dispatchTick");
    assert.equal(Number(dtTo1.dispatchedCount), 1);
    assert.equal(Number(dtTo2.dispatchedCount), 0);

    const toOffer1 = (readDbSnapshot(cloud.dbFile).collections.dispatchOffers ?? []).find((o) => o.packageId === timeoutIds.packageId && o.attemptNo === 1);
    assert(toOffer1 && toOffer1.weaverId === wTimeout.userId && Number(toOffer1.expireAt) - Number(toOffer1.offeredAt) === 3_600_000);

    await advanceUnifiedClock(59 * 60_000, "advance to +59m boundary (-34m)");
    const wdAt59 = await cloudDevCron("cron.fiveMinuteWatchdog");
    const at59mTimedOutOffers = Number((isRecord(wdAt59.offers) ? wdAt59.offers.timedOutOffers : 0) ?? 0);
    assert.equal(at59mTimedOutOffers, 0, "59m boundary must not time out offer");
    assert.equal((readDbSnapshot(cloud.dbFile).collections.orderPackages ?? []).find((p) => p._id === timeoutIds.packageId)?.status, "offered");

    const expiredAcceptRes = await cloudInvokeRaw(
      "weaver.respondOffer",
      { packageId: timeoutIds.packageId, decision: "accept" },
      { app: "mp-weaver", openid: wTimeout.openid, nowUtcMs: Number(toOffer1.expireAt) + 5_000 },
    );
    assert(!expiredAcceptRes.json.ok && expiredAcceptRes.json.code === "CAS_CONFLICT", `Expected CAS_CONFLICT on expired accept, got ${expiredAcceptRes.rawText}`);

    await advanceUnifiedClock(2 * 60_000, "cross 60m offer timeout (-32m)");
    const wdAfter61 = await cloudDevCron("cron.fiveMinuteWatchdog");
    assert.equal(Number((isRecord(wdAfter61.offers) ? wdAfter61.offers.timedOutOffers : 0) ?? 0), 0);

    const snapTimedOut = readDbSnapshot(cloud.dbFile);
    assert.equal((snapTimedOut.collections.dispatchOffers ?? []).find((o) => o._id === toOffer1._id)?.status, "timeout");
    assert.equal((snapTimedOut.collections.users ?? []).find((u) => u._id === wTimeout.userId)?.consecutiveTimeouts, 1);

    const dtExcluded = await cloudDevCron("cron.dispatchTick");
    assert.equal(Number(dtExcluded.dispatchedCount), 0);
    await cloudInvoke("admin.holdPackage", { packageId: timeoutIds.packageId, reason: "60 分钟邀约超时后无人接单，人工介入改派" });
    assert.equal((readDbSnapshot(cloud.dbFile).collections.orderPackages ?? []).find((p) => p._id === timeoutIds.packageId)?.status, "manual_hold");

    await cloudInvoke("admin.manageWeaverStatus", { userId: wTimeout.userId, acceptingOrders: false });
    await chaosPost("/__chaos/seed", { mode: "merge", orders: [makeOrderAt(extRejectId, Math.floor((await getCloudNowMs()) / 1000))] });
    await runAdminSyncAll("02c-step01-reject-synced.png");
    const rejectIds = await lookupOrder(extRejectId, "reject order pulled");

    await advanceUnifiedClock(16 * 60_000, "pass 15m cooling-off for reject order (-16m)");
    await cloudInvoke("admin.manageWeaverStatus", { userId: wReject.userId, acceptingOrders: true });
    const dtRej1 = await cloudDevCron("cron.dispatchTick");
    assert.equal(Number(dtRej1.dispatchedCount), 1);
    assert.equal((readDbSnapshot(cloud.dbFile).collections.orderPackages ?? []).find((p) => p._id === rejectIds.packageId)?.assignedWeaverId, wReject.userId);
    await cloudInvoke("admin.manageWeaverStatus", { userId: wReject.userId, acceptingOrders: false });

    await chaosPost("/__chaos/seed", { mode: "merge", orders: [makeOrderAt(extControlId, Math.floor((await getCloudNowMs()) / 1000))] });
    await runAdminSyncAll("02d-step01-control-synced.png");
    const controlIds = await lookupOrder(extControlId, "control order pulled");

    const zeroAdv = await advanceUnifiedClock(16 * 60_000, "reach 0ms wall-clock offset");
    const clockSamplingDeltaMs = Math.abs(zeroAdv.nowUtcMs - mp.readMpRealNowMs());
    assert(clockSamplingDeltaMs < 5_000, `Clock parity delta >= 5000ms: ${clockSamplingDeltaMs}ms`);

    const acceptOfferInMp = async (weaver: SimWeaverSpec, pkgId: string, shotPrefix: string): Promise<number> => {
      mp.wireWeaver(weaver.openid, cloudOrigin, true);
      mp.nav("reLaunch", "/pages/workbench/index", ["--wait", "1"]);
      const wbData = await mp.waitForData<Record<string, unknown>>(
        "",
        (d) =>
          isRecord(d) &&
          ((isRecord(d.primaryOffer) && d.primaryOffer._id === pkgId) ||
            (Array.isArray(d.otherOffers) && d.otherOffers.some((o) => isRecord(o) && o._id === pkgId))),
        { timeoutMs: 12_000, label: `${weaver.weaverNo} workbench contains ${pkgId}` },
      );
      const isPrimary = isRecord(wbData.primaryOffer) && wbData.primaryOffer._id === pkgId;
      const otherOffers = Array.isArray(wbData.otherOffers) ? (wbData.otherOffers as Array<Record<string, unknown>>) : [];
      const subIdx = isPrimary ? -1 : otherOffers.findIndex((o) => isRecord(o) && o._id === pkgId);
      if (isPrimary) await mp.tapSlotted(".offer-hero-card .detail-link", 0, `${weaver.weaverNo} primary offer`);
      else await mp.tapSlotted(".offer-sub-hit", subIdx, `${weaver.weaverNo} sub offer`);
      await mp.waitForRoute("pages/offer-detail/index", 10_000);
      const detail = await mp.waitForData<Record<string, unknown>>("", (v) => isRecord(v) && isRecord(v.pkg) && v.pkg._id === pkgId, { label: `${weaver.weaverNo} offer-detail` });
      const rem = assertUnifiedOfferCountdown(detail.remainMin);
      mp.shotMp(`${shotPrefix}-offer.jpg`);
      mp.tapRaw('button.v10-cta[data-decision="accept"]');
      await mp.waitForRoute("pages/work/index", 10_000);
      await mp.waitForData("headWork", (v) => isRecord(v) && v._id === pkgId && v.status === "making", { timeoutMs: 10_000, label: `${weaver.weaverNo} headWork making` });
      touchMpFetch();
      return rem;
    };

    await cloudInvoke("admin.manageWeaverStatus", { userId: wTakeoverB.userId, acceptingOrders: true });
    const reassignRes = await cloudInvoke<{ package: { status: string; reviewMode: string; assignedWeaverId: string } }>(
      "admin.reassignManualHold",
      { packageId: timeoutIds.packageId, targetWeaverId: wTakeoverB.userId },
    );
    assert.equal(reassignRes.package.status, "offered");
    assert.equal(reassignRes.package.assignedWeaverId, wTakeoverB.userId);
    assert.equal(reassignRes.package.reviewMode, "required");

    const postReassignStale = await cloudInvokeRaw(
      "weaver.respondOffer",
      { packageId: timeoutIds.packageId, decision: "accept" },
      { app: "mp-weaver", openid: wTimeout.openid },
    );
    assert(!postReassignStale.json.ok && postReassignStale.json.code === "FORBIDDEN");

    const timeoutRemainMin = await acceptOfferInMp(wTakeoverB, timeoutIds.packageId, "03-timeout-takeover");
    await cloudInvoke("admin.manageWeaverStatus", { userId: wTakeoverB.userId, acceptingOrders: false });

    markPassed({
      externalOrderId: extTimeoutId,
      step: "1　超时分支60m超时与改派",
      entryAction: "模拟60m邀约超时（+59m负向边界、过期接单CAS_CONFLICT、+61m回收、暂挂后改派120分新织女并在小程序接单）",
      expected: "59m不超时；61m原邀约timeout且consecutiveTimeouts=1；改派120分新织女保持reviewMode=required；原织女接单FORBIDDEN",
      actual: `59m超时0单，61m回收并改派 ${wTakeoverB.weaverNo}(reviewMode=required)，倒计时 ${timeoutRemainMin}m，跨端时差 ${clockSamplingDeltaMs}ms`,
      relatedIds: `pkg=${timeoutIds.packageId}, orig=${wTimeout.userId}, takeover=${wTakeoverB.userId}`,
      evidence: "02b-step01-timeout-synced.png, 03-timeout-takeover-offer.jpg",
      verdict: "通过",
    });

    currentStepLabel = "2　正常对照单单次派单接单";
    await cloudInvoke("admin.manageWeaverStatus", { userId: wControl.userId, acceptingOrders: true });
    const dtCtrl1 = await cloudDevCron("cron.dispatchTick");
    const dtCtrl2 = await cloudDevCron("cron.dispatchTick");
    assert.equal(Number(dtCtrl1.dispatchedCount), 1);
    assert.equal(Number(dtCtrl2.dispatchedCount), 0);
    assert.equal((readDbSnapshot(cloud.dbFile).collections.orderPackages ?? []).find((p) => p._id === controlIds.packageId)?.assignedWeaverId, wControl.userId);
    const controlRemainMin = await acceptOfferInMp(wControl, controlIds.packageId, "04-control");
    await cloudInvoke("admin.manageWeaverStatus", { userId: wControl.userId, acceptingOrders: false });

    markPassed({
      externalOrderId: extControlId,
      step: "2　正常对照单单次派单接单",
      entryAction: "正常对照单冷却后派单给对照织女并在小程序接单",
      expected: "attemptCount=1，唯一邀约接受，reviewMode=required，复跑派单0重复",
      actual: `对照单单次派单至 ${wControl.weaverNo}，倒计时 ${controlRemainMin}m，接单进入 making`,
      relatedIds: `pkg=${controlIds.packageId}, weaver=${wControl.userId}`,
      evidence: "02d-step01-control-synced.png, 04-control-offer.jpg",
      verdict: "通过",
    });

    currentStepLabel = "3　拒单分支小程序拒单与自动改派";
    await cloudInvoke("admin.manageWeaverStatus", { userId: wReject.userId, acceptingOrders: true });
    mp.wireWeaver(wReject.openid, cloudOrigin, true);
    mp.nav("reLaunch", "/pages/workbench/index", ["--wait", "1"]);
    await mp.waitForData(
      "",
      (d) => isRecord(d) && isRecord(d.primaryOffer) && d.primaryOffer._id === rejectIds.packageId,
      { timeoutMs: 12_000, label: "wReject workbench shows reject offer" },
    );
    await mp.tapSlotted(".offer-hero-card .detail-link", 0, "wReject open offer detail");
    await mp.waitForRoute("pages/offer-detail/index", 10_000);
    await mp.waitForData("", (v) => isRecord(v) && isRecord(v.pkg) && v.pkg._id === rejectIds.packageId, { label: "wReject offer-detail loaded" });
    mp.shotMp("05a-reject-offer-detail.jpg");
    mp.tapRaw('button.v10-ghost[data-decision="reject"]');
    await mp.waitForRoute("pages/workbench/index", 10_000);

    const snapPostReject = readDbSnapshot(cloud.dbFile);
    assert.equal((snapPostReject.collections.dispatchOffers ?? []).find((o) => o.packageId === rejectIds.packageId && o.attemptNo === 1)?.status, "rejected");
    assert.equal((snapPostReject.collections.orderPackages ?? []).find((p) => p._id === rejectIds.packageId)?.status, "waiting_dispatch");

    const rejectLateAccept = await cloudInvokeRaw(
      "weaver.respondOffer",
      { packageId: rejectIds.packageId, decision: "accept" },
      { app: "mp-weaver", openid: wReject.openid },
    );
    assert(!rejectLateAccept.json.ok && rejectLateAccept.json.code === "FORBIDDEN");

    await cloudInvoke("admin.manageWeaverStatus", { userId: wTakeoverA.userId, acceptingOrders: true });
    const dtReassignA1 = await cloudDevCron("cron.dispatchTick");
    const dtReassignA2 = await cloudDevCron("cron.dispatchTick");
    assert.equal(Number(dtReassignA1.dispatchedCount), 1, "Expected rejectPkg auto-reassigned while wReject remains acceptingOrders=true");
    assert.equal(Number(dtReassignA2.dispatchedCount), 0, "Second dispatchTick after reject reassign must be idempotent");
    const rejPkgAfter2 = (readDbSnapshot(cloud.dbFile).collections.orderPackages ?? []).find((p) => p._id === rejectIds.packageId);
    assert.equal(rejPkgAfter2?.assignedWeaverId, wTakeoverA.userId);
    assert.equal(rejPkgAfter2?.reviewMode, "required");

    const rejectTakeoverRemainMin = await acceptOfferInMp(wTakeoverA, rejectIds.packageId, "05b-reject-takeover");
    await cloudInvoke("admin.manageWeaverStatus", { userId: wReject.userId, acceptingOrders: false });
    await cloudInvoke("admin.manageWeaverStatus", { userId: wTakeoverA.userId, acceptingOrders: false });

    markPassed({
      externalOrderId: extRejectId,
      step: "3　拒单分支小程序拒单与自动改派",
      entryAction: "织女在小程序详情页点「先不接」，验证原邀约失效，在原织女仍开启接单下自动改派给接手织女并在小程序接单",
      expected: "原邀约rejected且迟到接单FORBIDDEN；原织女被自动排除；自动改派唯一接手织女且复跑幂等0重复",
      actual: `${wReject.weaverNo} 拒单后迟到接单 FORBIDDEN，自动改派 ${wTakeoverA.weaverNo}(reviewMode=required，倒计时 ${rejectTakeoverRemainMin}m) 且复跑0重复`,
      relatedIds: `pkg=${rejectIds.packageId}, orig=${wReject.userId}, takeover=${wTakeoverA.userId}`,
      evidence: "05a-reject-offer-detail.jpg, 05b-reject-takeover-offer.jpg",
      verdict: "通过",
    });

    const branches: P1BranchRuntime[] = [
      {
        key: "control",
        externalOrderId: extControlId,
        orderId: controlIds.orderId,
        packageId: controlIds.packageId,
        fulfillWeaver: wControl,
        cardNo: P1_TEST_CARDS[0],
        reviewId: "",
        bagCode: wControl.bagCodes[0]!,
        trackingNo: "",
        deliverySec: 0,
        photoSizes: { front: 0, side: 0, seal: 0 },
      },
      {
        key: "rejectBranch",
        externalOrderId: extRejectId,
        orderId: rejectIds.orderId,
        packageId: rejectIds.packageId,
        fulfillWeaver: wTakeoverA,
        originalWeaverId: wReject.userId,
        cardNo: P1_TEST_CARDS[1],
        reviewId: "",
        bagCode: wTakeoverA.bagCodes[0]!,
        trackingNo: "",
        deliverySec: 0,
        photoSizes: { front: 0, side: 0, seal: 0 },
      },
      {
        key: "timeoutBranch",
        externalOrderId: extTimeoutId,
        orderId: timeoutIds.orderId,
        packageId: timeoutIds.packageId,
        fulfillWeaver: wTakeoverB,
        originalWeaverId: wTimeout.userId,
        cardNo: P1_TEST_CARDS[2],
        reviewId: "",
        bagCode: wTakeoverB.bagCodes[0]!,
        trackingNo: "",
        deliverySec: 0,
        photoSizes: { front: 0, side: 0, seal: 0 },
      },
    ];

    const fulfillRes = await runP1ReassignFulfillAndSettle({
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
      weavers,
      wControl,
      wReject,
      wTakeoverA,
      wTimeout,
      wTakeoverB,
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
    const toBranchSummary = (br: P1BranchRuntime) => ({
      externalOrderId: br.externalOrderId,
      orderId: br.orderId,
      packageId: br.packageId,
      fulfillWeaverId: br.fulfillWeaver.userId,
      ...(br.originalWeaverId ? { originalWeaverId: br.originalWeaverId } : {}),
      reviewId: br.reviewId,
      bagCode: br.bagCode,
      trackingNo: br.trackingNo,
    });

    writeRedactedJson(path.join(outDir, "summary.json"), {
      ok: true,
      verdict: "P1-01 拒单与60分钟超时改派全程通过",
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
        settlementBatchId: fulfillRes.batchId,
        returnedPayeeWeaverId: "usr_w_live_01",
        returnedPayeeRetainedFen: fulfillRes.seedReturnedFen,
      },
      branches: {
        control: toBranchSummary(branches[0]!),
        rejectBranch: toBranchSummary(branches[1]!),
        timeoutBranch: toBranchSummary(branches[2]!),
      },
      staleOfferChecks: {
        rejectWeaverLateAcceptCode: rejectLateAccept.json.code ?? "",
        timeoutWeaverExpiredAcceptCode: expiredAcceptRes.json.code ?? "",
        timeoutWeaverPostReassignAcceptCode: postReassignStale.json.code ?? "",
      },
      idempotencyChecks: {
        rejectRedispatchSecondTickDispatched: Number(dtReassignA2.dispatchedCount ?? -1),
      },
      timeoutBoundaryChecks: {
        at59mTimedOutOffers,
      },
      clockChecks: {
        clockSamplingDeltaMs,
        externalSignMs: fulfillRes.externalSignMs,
        reconcileNowMs: fulfillRes.reconcileNowMs,
      },
      previewAudit: fulfillRes.previewAudit,
      modalAudit: fulfillRes.modalAudit,
      dailyReconcile: fulfillRes.finalReconcile,
      consoleProbesVerified: requiredConsoleMarkers,
      screenshots,
      evidenceHashes,
      steps: stepRecords,
    }, allowedOrderIds);

    if (recordReceipt) {
      await recordRunFromDirectory({
        repoRoot: REPO_ROOT,
        scenarioId: "P1-01-reassign",
        runDir: outDir,
        commitMilestone: commitReceipt,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isEnvBlock = msg.startsWith("ENV_BLOCKED_") || currentStepLabel.startsWith("0");
    console.error(`[P1-01 FAIL at ${currentStepLabel}] ${msg}`);
    if (cloud) {
      try { writeRedactedJson(path.join(outDir, "db-snapshot-failure.json"), readDbSnapshot(cloud.dbFile), allowedOrderIds); } catch (e) { console.warn("[p101:fail] db snapshot failed:", e instanceof Error ? e.message : String(e)); }
    }
    try { mp.shotMp("99-failure-mp.jpg"); } catch (e) { console.warn("[p101:fail] mp shot failed:", e instanceof Error ? e.message : String(e)); }
    fs.writeFileSync(path.join(outDir, "twin.log"), redactText(twinLogChunks.join(""), allowedOrderIds), "utf8");
    fs.writeFileSync(path.join(outDir, "cloud.log"), redactText(cloudLogChunks.join(""), allowedOrderIds), "utf8");
    fs.writeFileSync(path.join(outDir, "workstation.log"), redactText(wsLogChunks.join(""), allowedOrderIds), "utf8");
    stepRecords.push({
      externalOrderId: extControlId,
      step: currentStepLabel,
      entryAction: "执行 P1-01 当前步骤",
      expected: "满足 16 号计划 P1-01-reassign 通过条件",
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
        scenarioId: "P1-01-reassign",
        runDir: outDir,
        commitMilestone: false,
      }).catch((recErr: unknown) => {
        console.warn("[p101:fail-receipt] failed:", recErr instanceof Error ? recErr.message : String(recErr));
      });
    }
    process.exitCode = 1;
  } finally {
    try { mp.disconnectMpTeardown(); } catch (mpErr) { console.warn("[p101:cleanup] mp disconnect ignored:", mpErr instanceof Error ? mpErr.message : String(mpErr)); }
    if (adminSpaceCreated) {
      await runEgoBrowserScript(
        `const fs = await import("node:fs"); try { const t = await useTaskSpace(${JSON.stringify(adminEgoSpace)}); await t.finish({ keep: [] }); } catch (err) { console.warn("[p101:cleanup] finish admin space:", err?.message || err); } fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");`,
        { childEnv: egoEnv, timeoutMs: 15_000 },
      ).catch((closeErr: unknown) => { console.warn("[p101:cleanup] finish admin space ignored:", closeErr instanceof Error ? closeErr.message : String(closeErr)); });
      await closeDedicatedEgoSpace(adminEgoSpace, undefined, egoEnv).catch((closeErr: unknown) => { console.warn("[p101:cleanup] close admin space ignored:", closeErr instanceof Error ? closeErr.message : String(closeErr)); });
    }
    await closeDedicatedEgoSpace(doudianEgoSpace, doudianEgoSpace, egoEnv).catch((closeErr: unknown) => { console.warn("[p101:cleanup] close doudian space ignored:", closeErr instanceof Error ? closeErr.message : String(closeErr)); });
    await terminateProcess(wsProc, `workstation :${workstationPort}`);
    if (cloud) await cloud.stop();
    await terminateProcess(twinProc, `digital twin :${twinPort}`);
    if (alertWebhook) await alertWebhook.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (rmErr) { console.warn("[p101:cleanup] rmSync ignored:", rmErr instanceof Error ? rmErr.message : String(rmErr)); }
  }
}
