import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkstationTaskQueue } from "../../packages/workstation/src/taskQueue.ts";
import {
  REPO_ROOT,
  buildIsolatedEnv,
  fetchJson,
  formatCstDateTime,
  readDbSnapshot,
  startIsolatedServer,
  terminateProcess,
  waitForHealth,
  type IsolatedServerHandle,
} from "../sim/_lib/cloudSim.ts";
import { SIM_STYLES, makeSimWeavers, makeTwinAddress, makeTwinOrder, makeTwinProduct } from "../sim/_lib/twinFixtures.ts";
import { closeDedicatedEgoSpace, startCloudProxy, type ChaosState, type CloudProxyController } from "../sim/_lib/twinStack.ts";
import { assertFinalReconcileResponse } from "./financeValidators.ts";
import { redactText, writeRedactedJson } from "./redaction.ts";
import {
  getFreePort,
  startMockAlertWebhookServer,
  writeClockPreload,
  writeDynamicOffsetAtomic,
} from "./runtimeAndDrivers.ts";
import { ADDITIONAL_TEST_CARDS, TARGET_TEST_BANK_NAME, TARGET_TEST_CARD_NO, isRecord } from "./types.ts";

const TWIN_DAEMON_SCRIPT = path.join(REPO_ROOT, ".agents/skills/verify-wxtz-bizflow/scripts/twin-daemon.ts");
const ADMIN_PASSCODE = "wxtz-p2soak-passcode-2026";
const OPERATOR_ID = "usr_admin_p2soak";

export interface P2WalBranchSummary {
  externalOrderId: string;
  orderId: string;
  packageId: string;
  fulfillWeaverId: string;
  reviewId: string;
  bagCode: string;
  trackingNo: string;
}

export interface P2WalCrashStageResult {
  allowedOrderIds: string[];
  settlementBatchId: string;
  branches: {
    walCrashBranch: P2WalBranchSummary;
    dupCallbackBranch: P2WalBranchSummary;
    concurrentSettleBranch: P2WalBranchSummary;
  };
  finalDailyReconcile: Record<string, unknown>;
  walReport: Record<string, unknown>;
}

function makeDistinctOrderIds(count: number): string[] {
  const base = Date.now();
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const tsTail = String(base + i * 43 + 17).slice(-10);
    const prefix = "69262000";
    const sum = [...(prefix + tsTail)].reduce((acc, ch) => acc + Number(ch), 0);
    const check = (sum % 9) + 1;
    const id = `${prefix}${tsTail}${check}`;
    assert(/^\d{19}$/.test(id) && !id.endsWith("0000"), `Invalid generated orderId: ${id}`);
    ids.push(id);
  }
  assert.equal(new Set(ids).size, count, "Generated orderIds must be unique");
  return ids;
}

export async function runP2WalCrashAndConcurrencyStage(params: {
  runId: string;
  outDir: string;
  gitHead: string;
}): Promise<P2WalCrashStageResult> {
  const { runId, outDir, gitHead } = params;
  const [twinPort, cloudPort, workstationPort] = await Promise.all([getFreePort(), getFreePort(), getFreePort()]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-${runId}-`));
  const cloudDataDir = path.join(tmpDir, "cloud-data");
  const hotFolderDir = path.join(tmpDir, "hot-folder");
  const wsQueuePath = path.join(tmpDir, "workstation-queue.json");
  const wsWalPath = path.join(tmpDir, "dispatch-wal.json");
  fs.mkdirSync(cloudDataDir, { recursive: true });
  fs.mkdirSync(hotFolderDir, { recursive: true });

  const realStartMs = Date.now();
  const baseOffsetMs = -24 * 60_000;
  const startClockMs = realStartMs + baseOffsetMs;
  const { preloadPath, dynOffsetFile } = writeClockPreload(tmpDir);
  const baseNodeOptions = [process.env.NODE_OPTIONS, `--require ${preloadPath}`].filter(Boolean).join(" ");
  const wsToken = `${runId}_tok_${crypto.randomBytes(12).toString("hex")}`;
  const bankCryptoSecret = `wxtz-${runId}-bank-key-2026-min32chars`;
  const twinOrigin = `http://127.0.0.1:${twinPort}`;
  const cloudOrigin = `http://127.0.0.1:${cloudPort}`;
  const wsOrigin = `http://127.0.0.1:${workstationPort}`;
  const doudianEgoSpace = `wxtz-p2soak-doudian-${runId}`;

  const [extWal, extDup, extConc] = makeDistinctOrderIds(3);
  assert(extWal && extDup && extConc);
  const allowedOrderIds = [extWal, extDup, extConc];
  const twinLogChunks: string[] = [];
  const cloudLogChunks: string[] = [];
  const wsLogChunks: string[] = [];
  const egoEnv = buildIsolatedEnv(process.env, { WXTZ_WORKSTATION_TOKEN: wsToken }, `p2soak-${runId}`);

  let alertWebhook: Awaited<ReturnType<typeof startMockAlertWebhookServer>> | null = null;
  let twinProc: ChildProcess | null = null;
  let cloud: IsolatedServerHandle | null = null;
  let cloudProxy: CloudProxyController | null = null;
  let wsProc: ChildProcess | null = null;
  let adminToken = "";
  let currentDevOffsetMs = 0;

  const cloudInvokeRaw = async <T = Record<string, unknown>>(
    action: string,
    payload: Record<string, unknown> = {},
    o: { app?: "mp-weaver" | "mp-buyer"; openid?: string; skipAdminToken?: boolean } = {},
  ) => {
    const useAdmin = !o.openid && !o.skipAdminToken;
    return fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(
      `${cloudOrigin}/wxtz-api`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(useAdmin && adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        },
        body: JSON.stringify({
          action,
          payload,
          ...(o.app ? { app: o.app } : {}),
          ...(o.openid ? { openid: o.openid } : {}),
          ...(useAdmin && adminToken ? { adminToken } : {}),
        }),
      },
      60_000,
    );
  };

  const cloudInvoke = async <T = Record<string, unknown>>(
    action: string,
    payload: Record<string, unknown> = {},
    o: { app?: "mp-weaver" | "mp-buyer"; openid?: string; skipAdminToken?: boolean } = {},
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
    const r = await fetchJson<{ ok: boolean; nowUtcMs: number }>(`${cloudOrigin}/__dev/time`);
    assert(r.ok && r.json.ok && typeof r.json.nowUtcMs === "number", `GET /__dev/time failed: ${r.rawText}`);
    return r.json.nowUtcMs;
  };

  const advanceClock = async (advanceMs: number): Promise<number> => {
    const r = await fetchJson<{ ok: boolean; nowUtcMs: number; offsetMs: number; adminToken?: string }>(
      `${cloudOrigin}/__dev/time`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ advanceMs }) },
    );
    assert(r.ok && r.json.ok, `POST /__dev/time failed: ${r.rawText}`);
    currentDevOffsetMs = r.json.offsetMs;
    writeDynamicOffsetAtomic(dynOffsetFile, currentDevOffsetMs);
    if (r.json.adminToken) {
      adminToken = r.json.adminToken;
      if (wsProc && wsProc.exitCode === null) {
        await wsApi("POST", "/api/workstation/config", { cloudAdminToken: adminToken }).catch(() => {});
      }
    }
    return r.json.nowUtcMs;
  };

  const spawnWorkstation = async (wsOverridePath: string, cloudApiUrl: string) => {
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
        WXTZ_QUEUE_PATH: wsQueuePath,
        WXTZ_DISPATCH_WAL_PATH: wsWalPath,
        WXTZ_OVERRIDE_PATH: wsOverridePath,
        WXTZ_HOT_FOLDER_DIR: hotFolderDir,
        WXTZ_EGO_SPACE_NAME: doudianEgoSpace,
        WXTZ_DOUDIAN_ORIGIN: twinOrigin,
        WXTZ_CLOUD_API_URL: cloudApiUrl,
        WXTZ_WORKSTATION_TOKEN: wsToken,
        WXTZ_ADMIN_TOKEN: adminToken,
        WXTZ_ALERT_WEBHOOK_URL: alertWebhook!.url,
      }, `${runId}-ws`),
    });
    wsProc.stdout?.on("data", (b: Buffer) => wsLogChunks.push(b.toString("utf8")));
    wsProc.stderr?.on("data", (b: Buffer) => wsLogChunks.push(`[stderr] ${b.toString("utf8")}`));
    await waitForHealth(`${wsOrigin}/health`, `workstation :${workstationPort}`, 25_000);
    const cfg = await wsApi("POST", "/api/workstation/config", {
      channelDriver: "ego_cdp",
      autopilotEnabled: false,
      autopilotMode: "full_auto",
      enableAutoStockCruise: false,
      enableFrontierPush: false,
      onlinePostDirectRpc: true,
      syncIntervalMin: 5,
      doudianShopId: "D1",
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      cloudEndpointUrl: cloudApiUrl,
      cloudAdminToken: adminToken,
      csvHotFolderDir: hotFolderDir,
      alertWebhookUrl: alertWebhook!.url,
    });
    assert(cfg.ok && cfg.json.ok, "Failed to configure workstation");
  };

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

    const doctorRes = await fetchJson<{ ok: boolean; gitHead?: string; strictAuth?: boolean }>(`${cloudOrigin}/__doctor`);
    assert(doctorRes.ok && doctorRes.json.ok && doctorRes.json.strictAuth === true, "cloud doctor strictAuth must be true");
    assert(typeof doctorRes.json.gitHead === "string" && gitHead.startsWith(doctorRes.json.gitHead), "doctor.gitHead mismatch");

    writeRedactedJson(path.join(outDir, "00-doctor.json"), {
      runId,
      gitHead: doctorRes.json.gitHead,
      strictAuth: doctorRes.json.strictAuth,
      allowedOrderIds,
      ports: { twinPort, cloudPort, workstationPort, webhookPort: alertWebhook.port },
      startClockCst: formatCstDateTime(startClockMs),
    }, allowedOrderIds);

    const loginRes = await cloudInvokeRaw<{ token?: string }>("admin.login", { passcode: ADMIN_PASSCODE, operatorId: OPERATOR_ID, persistDevice: false }, { skipAdminToken: true });
    assert(loginRes.ok && loginRes.json.ok && loginRes.json.data?.token);
    adminToken = loginRes.json.data.token;

    cloudProxy = await startCloudProxy(cloudOrigin);
    await spawnWorkstation(wsOverridePath, cloudProxy.url);

    await cloudInvoke("admin.updateSettings", {
      dispatch: { dispatchStart: "00:00", dispatchEnd: "23:59" },
      doudian: { driver: "ego_cdp", shipPolicy: "dual", presaleCoolMin: 60, spotCoolMin: 15 },
    });
    await cloudInvoke("admin.commitDouyinCsv", {
      orderRows: [],
      refundRows: [{ externalOrderId: "DY_SEED_READY_01", refundStatus: "refunded", stage: "confirmed", reason: `${runId} seed cleanup` }],
      confirmZeroRefundsToday: false,
      doudianShopId: "D1",
    });
    for (const seedUid of ["usr_w_live_01", "usr_e2e_weaver_zj01", "usr_w_mp_02"]) {
      await cloudInvoke("admin.manageWeaverStatus", { userId: seedUid, acceptingOrders: false }).catch(() => {});
    }
    for (const st of SIM_STYLES) {
      if (st.skuCode === "TZ-MOMO-01") {
        await cloudInvoke("admin.upsertPattern", { _id: "pat_momo_01", skuCode: "TZ-MOMO-01", version: 1, status: "approved", parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "奶白 环起 6X", stitchCount: 6 }] }] });
        await cloudInvoke("admin.upsertStyle", { _id: "TZ-MOMO-01", name: "无限天真·momo 钥匙扣", standardMin: 75, patternId: "pat_momo_01", yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 15 }], yarnPoolAccrualFen: 350, craftFeeFen: 2400, weaverShipShareFen: 300, status: "active" });
        await cloudInvoke("admin.upsertProduct", { _id: "prod_momo_mto", skuCode: "TZ-MOMO-01", saleType: "made_to_order", title: "无限天真·momo 钥匙扣", priceFen: 4900, isOnSale: true });
      }
      await cloudInvoke("admin.bindStyleDoudianProduct", { skuCode: st.skuCode, doudianProductId: st.productId, autoSyncDoudianStock: true });
    }

    const weavers = makeSimWeavers({ idPrefix: "p2s", noBase: 28000, phonePrefix: "1382800", addrPrefix: "addr_p2s", streetBase: 800 }).slice(0, 3);
    const [wWal, wDup, wConc] = weavers;
    assert(wWal && wDup && wConc);
    const cards = [TARGET_TEST_CARD_NO, ADDITIONAL_TEST_CARDS[0], ADDITIONAL_TEST_CARDS[1]];
    for (let i = 0; i < 3; i++) {
      const w = weavers[i]!;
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
        dailyCapacityMin: 240,
        creditScore: 100,
        bankName: TARGET_TEST_BANK_NAME,
        bankCardNo: cards[i]!,
        sendAddress: { province: w.province, city: w.city, district: w.district, detail: w.detail, contactName: w.realName, contactPhone: w.phone },
      });
      await cloudInvoke("auth.login", { phoneCode: `wx_phone_${w.phone}`, nickname: w.realName }, { app: "mp-weaver", openid: w.openid });
      const stickers = await cloudInvoke<{ codes: string[] }>("admin.generateBagStickers", { weaverId: w.userId, qty: 2 });
      w.bagCodes.push(...(stickers.codes ?? []));
    }

    await chaosPost("/__chaos/reset");
    await chaosPost("/__chaos/config", { carrierQuotes: { yunda: { name: "韵达快递", costFen: 350 }, zhongtong: { name: "中通快递", costFen: 380 } } });
    const sasa = SIM_STYLES[0];
    const baseNowMs = await getCloudNowMs();
    const nowSec = Math.floor(baseNowMs / 1000);
    const mkTwinOrd = (oid: string, name: string) => {
      const o = makeTwinOrder({ orderId: oid, skuCode: sasa.skuCode, productId: sasa.productId, productName: sasa.name, paidFen: 5800, qty: 1, buyerName: name, city: "杭州市" });
      o.create_time = nowSec - 600;
      o.pay_time = nowSec - 590;
      o.update_time = nowSec - 540;
      return o;
    };
    await chaosPost("/__chaos/seed", {
      products: SIM_STYLES.map((st) => makeTwinProduct({ productId: st.productId, skuId: st.skuId, skuCode: st.skuCode, title: st.name, priceFen: st.priceFen, stockNum: 30 })),
      addresses: weavers.map((w, idx) => makeTwinAddress(w, idx === 0)),
      orders: [mkTwinOrd(extWal, "王崩塌"), mkTwinOrd(extDup, "李重放"), mkTwinOrd(extConc, "赵并发")],
      aftersales: [],
      parcels: [],
      shippingBills: [],
    });

    const mkReadyBranch = async (w: typeof wWal, extId: string): Promise<P2WalBranchSummary> => {
      await cloudInvoke("admin.manageWeaverStatus", { userId: w.userId, acceptingOrders: true });
      await cloudInvoke("admin.commitDouyinCsv", {
        orderRows: [{ externalOrderId: extId, skuCode: sasa.skuCode, qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "买*", maskedPhone: "139****1000" }],
        refundRows: [],
        confirmZeroRefundsToday: true,
        doudianShopId: "D1",
        dispatchableAtMs: baseNowMs - 120_000,
      });
      await cloudDevCron("cron.dispatchTick");
      const card = await cloudInvoke<{ found: boolean; packageId?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: extId });
      assert(card.found && card.packageId, `missing package for ${extId}`);
      const ord = (readDbSnapshot(cloud!.dbFile).collections.orders ?? []).find((o) => o.externalOrderId === extId);
      assert(typeof ord?._id === "string");
      await cloudInvoke("weaver.respondOffer", { packageId: card.packageId, decision: "accept" }, { app: "mp-weaver", openid: w.openid });
      const sub = await cloudInvoke<{ nextStatus: string; reviewId?: string }>("weaver.submitFinishedWork", {
        packageId: card.packageId,
        photoSlots: { frontOnScaleCard: `cloud://local/p2f_${extId}.png`, sidePlumpness: `cloud://local/p2s_${extId}.png` },
        imageHashes: [`phash_p2f_${extId}`, `phash_p2s_${extId}`],
      }, { app: "mp-weaver", openid: w.openid });
      assert(sub.reviewId, `missing reviewId for ${extId}`);
      if (sub.nextStatus === "photo_review") {
        await cloudInvoke("admin.arbitratePhotoReview", { reviewId: sub.reviewId, approve: true });
      }
      const bagCode = w.bagCodes[0]!;
      await cloudInvoke("weaver.sealAndSubmit", { packageId: card.packageId, bagStickerCode: bagCode, sealedPhotoFileId: `cloud://local/p2seal_${extId}.png` }, { app: "mp-weaver", openid: w.openid });
      await cloudInvoke("admin.manageWeaverStatus", { userId: w.userId, acceptingOrders: false });
      return { externalOrderId: extId, orderId: ord._id, packageId: card.packageId, fulfillWeaverId: w.userId, reviewId: sub.reviewId, bagCode, trackingNo: "" };
    };

    const walBr = await mkReadyBranch(wWal, extWal);
    const dupBr = await mkReadyBranch(wDup, extDup);
    const concBr = await mkReadyBranch(wConc, extConc);

    let sigkillSent = false;
    let resolveKillDone!: () => void;
    const killDone = new Promise<void>((resolve) => {
      resolveKillDone = resolve;
    });
    cloudProxy.armIntercept({
      action: "admin.importDouyinLogistics",
      onHit: () => {
        sigkillSent = true;
        const victim = wsProc;
        if (victim && victim.exitCode === null) {
          victim.once("exit", () => resolveKillDone());
          victim.kill("SIGKILL");
        } else {
          resolveKillDone();
        }
      },
    });

    const enqRes = await wsApi<{ task?: { id?: string; kind?: string; status?: string } }>(
      "POST",
      "/api/workstation/queue/enqueue",
      {
        kind: "dispatch",
        idempotencyKey: `${runId}_wal_dispatch_${wWal.userId}`,
        payload: { mode: "full_auto", singleWeaverId: wWal.userId },
        awaitDrain: false,
      },
    );
    assert(enqRes.ok && enqRes.json.ok, `queue/enqueue failed: ${enqRes.rawText}`);
    const walTaskId = String(enqRes.json.data?.task?.id ?? "").trim();
    assert(walTaskId.length > 0, "Missing task.id from POST /api/workstation/queue/enqueue");
    await Promise.race([
      killDone,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for SIGKILL during queued dispatch")), 60_000)),
    ]);
    cloudProxy.disarm();
    assert(sigkillSent, "Expected real SIGKILL during admin.importDouyinLogistics");

    const queueAtCrash = JSON.parse(fs.readFileSync(wsQueuePath, "utf8")) as { tasks?: Array<{ id?: string; kind?: string; status?: string }> };
    const taskAtCrash = (queueAtCrash.tasks ?? []).find((t) => t.id === walTaskId);
    assert(taskAtCrash && taskAtCrash.kind === "dispatch", `Missing persisted dispatch task ${walTaskId} at crash`);
    const preCrashQueueStatus = String(taskAtCrash.status ?? "");
    assert.equal(preCrashQueueStatus, "running", `Expected preCrashQueueStatus=running at SIGKILL, got ${preCrashQueueStatus}`);

    const postCrashTwin = await chaosState();
    assert.equal(postCrashTwin.submittedOnlinePosts.length, 1, "Expected exactly 1 twin online post at crash");
    const bookedTrack = postCrashTwin.submittedOnlinePosts[0]?.trackingNos?.[0] ?? "";
    assert(bookedTrack.length > 0, "Missing trackingNo in twin after crash");
    const rawWalAtCrash = JSON.parse(fs.readFileSync(wsWalPath, "utf8")) as Array<{ weaverId: string; status: string }>;
    const pendingWalAtCrash = rawWalAtCrash.filter((e) => e.status === "submitting" || e.status === "pending_waybill_upload");
    assert.equal(pendingWalAtCrash.length, 1, `Expected 1 pending WAL checkpoint at crash, got ${pendingWalAtCrash.length}`);
    const walStatusAtCrash = pendingWalAtCrash[0]!.status;
    assert(!(await cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: extWal })).trackingNo);

    writeRedactedJson(path.join(outDir, "db-snapshot-step04-pre-recovery.json"), {
      runId,
      gitHead: doctorRes.json.gitHead,
      ...readDbSnapshot(cloud.dbFile),
    }, allowedOrderIds);

    const probeQueue = new WorkstationTaskQueue({
      queuePath: wsQueuePath,
      dispatchCheckpointPath: wsWalPath,
      executor: async () => ({ ok: true }),
    });
    const postRestartTask = probeQueue.getSnapshot().tasks.find((t) => t.id === walTaskId);
    probeQueue.dispose();
    assert(postRestartTask && postRestartTask.kind === "dispatch", `Missing task ${walTaskId} after loadFromDisk recovery`);
    assert.equal(postRestartTask.status, "queued", `Expected post-restart task ${walTaskId} status=queued, got ${postRestartTask.status}`);
    assert.equal(postRestartTask.requiresReconcileBeforeRetry, true, `Expected post-restart task ${walTaskId} requiresReconcileBeforeRetry=true`);
    assert.equal(postRestartTask.payload.reconcileBeforeDispatch, true, `Expected post-restart task ${walTaskId} payload.reconcileBeforeDispatch=true`);

    await spawnWorkstation(wsOverridePath, cloudProxy.url);
    const pollDeadlineMs = Date.now() + 30_000;
    type QueuePollTask = { id: string; kind: string; status: string; requiresReconcileBeforeRetry?: boolean };
    let polledTask: QueuePollTask | undefined;
    while (Date.now() < pollDeadlineMs) {
      const qr = await wsApi<{ counts: Record<string, number>; tasks: QueuePollTask[] }>("GET", "/api/workstation/queue");
      assert(qr.ok && qr.json.ok && Array.isArray(qr.json.data?.tasks), `GET /api/workstation/queue failed: ${qr.rawText}`);
      polledTask = qr.json.data.tasks.find((t) => t.id === walTaskId);
      if (polledTask && polledTask.status !== "queued" && polledTask.status !== "running") break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const virtualAfter1CycleMs = await advanceClock(5 * 60_000);
    const patrolRes = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
    assert(patrolRes.ok && patrolRes.json.ok, "Post-restart patrol sync-orders failed");
    await cloudDevCron("cron.fiveMinuteWatchdog");
    const postRecoveryCard = await cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: extWal });
    assert.equal(postRecoveryCard.trackingNo, bookedTrack, "Recovered trackingNo must match booked twin trackingNo");
    walBr.trackingNo = bookedTrack;

    const reDispatch = await wsApi("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: wWal.userId });
    assert(reDispatch.ok && reDispatch.json.ok, "Post-recovery idempotent dispatch failed");

    const rawWalAfter = JSON.parse(fs.readFileSync(wsWalPath, "utf8")) as Array<{ status: string }>;
    const pendingWalAfterRecovery = rawWalAfter.filter((e) => e.status === "submitting" || e.status === "pending_waybill_upload").length;
    assert.equal(pendingWalAfterRecovery, 0, "Expected 0 pending WAL checkpoints after recovery");
    const qResp = await wsApi<{ counts: Record<string, number>; tasks: QueuePollTask[] }>("GET", "/api/workstation/queue");
    assert(qResp.ok && qResp.json.ok && Array.isArray(qResp.json.data?.tasks), `GET /api/workstation/queue failed: ${qResp.rawText}`);
    const postReconcileTask = qResp.json.data.tasks.find((t) => t.id === walTaskId);
    assert(postReconcileTask && postReconcileTask.status === "succeeded", `Expected recovered task ${walTaskId} status=succeeded, got ${String(postReconcileTask?.status)}`);
    assert.notEqual(postReconcileTask.requiresReconcileBeforeRetry, true, `Recovered task ${walTaskId} must clear requiresReconcileBeforeRetry`);
    const stuckDispatchingTasks = qResp.json.data.tasks.filter((t) => t.kind === "dispatch" && (t.status === "queued" || t.status === "running" || t.status === "retrying" || t.status === "dead_letter")).length;
    assert.equal(stuckDispatchingTasks, 0, "Expected 0 stuck dispatching tasks");

    for (const [br, w] of [[dupBr, wDup], [concBr, wConc]] as const) {
      const dRes = await wsApi<{ details?: Array<{ trackingNos?: string[] }> }>("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: w.userId });
      assert(dRes.ok && dRes.json.ok, `dispatch failed for ${br.externalOrderId}`);
      const card = await cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: br.externalOrderId });
      assert(card.trackingNo, `missing trackingNo for ${br.externalOrderId}`);
      br.trackingNo = card.trackingNo;
    }

    type LogisticsImportResp = { pickupScheduledUpdated?: number; shippedUpdated?: number; signedUpdated?: number; notFoundIds?: string[]; casConflictIds?: string[] };
    const assertIdempotentReplay = (res: LogisticsImportResp, label: string) => {
      assert.equal(res.notFoundIds?.length ?? 0, 0, `${label}: unexpected notFoundIds ${JSON.stringify(res.notFoundIds)}`);
      assert.equal(res.casConflictIds?.length ?? 0, 0, `${label}: unexpected casConflictIds ${JSON.stringify(res.casConflictIds)}`);
      assert.equal(res.pickupScheduledUpdated ?? 0, 0, `${label}: duplicate replay mutated pickupScheduledUpdated`);
      assert.equal(res.shippedUpdated ?? 0, 0, `${label}: duplicate replay mutated shippedUpdated`);
      assert.equal(res.signedUpdated ?? 0, 0, `${label}: duplicate replay mutated signedUpdated`);
    };
    const pickupMs = virtualAfter1CycleMs + 60_000;
    const signMs = pickupMs + 3_600_000;
    let duplicateCallbackReplays = 0;
    for (const br of [walBr, dupBr, concBr]) {
      await cloudInvoke<LogisticsImportResp>("admin.importDouyinLogistics", {
        rows: [{ externalOrderId: br.externalOrderId, trackingNo: br.trackingNo, carrierCode: "yunda", pickedUpAtMs: pickupMs }],
      });
      const dupPickup = await cloudInvoke<LogisticsImportResp>("admin.importDouyinLogistics", {
        rows: [{ externalOrderId: br.externalOrderId, trackingNo: br.trackingNo, carrierCode: "yunda", pickedUpAtMs: pickupMs }],
      });
      assertIdempotentReplay(dupPickup, `dupPickup:${br.externalOrderId}`);
      duplicateCallbackReplays += 1;
      await cloudInvoke("admin.reconcileDouyinShippingBills", {
        bills: [{ trackingNo: br.trackingNo, totalCostFen: 350, billKey: `BILL_BASE_${br.trackingNo}` }],
      });
    }
    await advanceClock(4_000_000);
    for (const br of [walBr, dupBr, concBr]) {
      await cloudInvoke<LogisticsImportResp>("admin.importDouyinLogistics", {
        rows: [{ externalOrderId: br.externalOrderId, trackingNo: br.trackingNo, carrierCode: "yunda", pickedUpAtMs: pickupMs, signedAtMs: signMs }],
      });
      const stalePickup = await cloudInvoke<LogisticsImportResp>("admin.importDouyinLogistics", {
        rows: [{ externalOrderId: br.externalOrderId, trackingNo: br.trackingNo, carrierCode: "yunda", pickedUpAtMs: pickupMs }],
      });
      assertIdempotentReplay(stalePickup, `stalePickup:${br.externalOrderId}`);
      duplicateCallbackReplays += 1;
    }
    assert(duplicateCallbackReplays >= 6, `Expected >= 6 duplicateCallbackReplays, got ${duplicateCallbackReplays}`);

    await advanceClock(7 * 86_400_000 + 120_000);
    await cloudDevCron("cron.dailySettleAndReconcile");
    await advanceClock(7 * 86_400_000);
    const exportRes = await cloudInvoke<{ batchId: string; payeeCount: number; totalAmountFen: number }>("admin.exportBankPayoutCsv", {});
    assert(exportRes.batchId && exportRes.payeeCount >= 3, "Expected >= 3 payees in P2 payout batch");

    const concAttempts = await Promise.all(
      Array.from({ length: 5 }, () => cloudInvokeRaw<{ paidPayees?: number; settledPackages?: number }>("admin.confirmBankPayoutPaid", { batchId: exportRes.batchId })),
    );
    const actualPayoutCalls = concAttempts.filter((r) => r.ok && r.json.ok && Number(r.json.data?.paidPayees ?? 0) > 0).length;
    const idempotentNoopCount = concAttempts.filter((r) => r.ok && r.json.ok && Number(r.json.data?.paidPayees ?? 0) === 0 && Number(r.json.data?.settledPackages ?? 0) === 0).length;
    const rejectedCount = concAttempts.filter((r) => !r.ok || !r.json.ok).length;
    assert.equal(actualPayoutCalls, 1, `Expected exactly 1 concurrent payout call with paidPayees > 0, got ${actualPayoutCalls}`);
    assert.equal(idempotentNoopCount + rejectedCount, concAttempts.length - 1, `Expected remaining 4 calls to be idempotent no-op or rejected, got noop=${idempotentNoopCount} rejected=${rejectedCount}`);

    const finalDailyReconcile = await cloudDevCron("cron.dailySettleAndReconcile");
    assertFinalReconcileResponse(finalDailyReconcile, 3);

    const twinFinal = await chaosState();
    assert.equal(twinFinal.submittedOnlinePosts.length, 3, "Expected exactly 3 unique bookings in twin");
    const finalSnapRaw = readDbSnapshot(cloud.dbFile);
    writeRedactedJson(path.join(outDir, "db-snapshot-final.json"), {
      runId,
      gitHead: doctorRes.json.gitHead,
      ...finalSnapRaw,
    }, allowedOrderIds);
    writeRedactedJson(path.join(outDir, "twin-chaos-state-final.json"), twinFinal, allowedOrderIds);
    writeRedactedJson(path.join(outDir, "webhook-alerts.json"), { alerts: alertWebhook.received }, allowedOrderIds);

    const walReport: Record<string, unknown> = {
      sigkillSignal: "SIGKILL",
      taskId: walTaskId,
      preCrashQueueStatus,
      postRestartQueueStatus: postRestartTask.status,
      postRestartRequiresReconcileBeforeRetry: postRestartTask.requiresReconcileBeforeRetry === true,
      postReconcileQueueStatus: postReconcileTask.status,
      queueSnapshots: {
        preCrash: { id: taskAtCrash.id, kind: taskAtCrash.kind, status: preCrashQueueStatus },
        postRestart: { id: postRestartTask.id, kind: postRestartTask.kind, status: postRestartTask.status, requiresReconcileBeforeRetry: postRestartTask.requiresReconcileBeforeRetry === true, reconcileBeforeDispatch: postRestartTask.payload.reconcileBeforeDispatch === true },
        postReconcile: { id: postReconcileTask.id, kind: postReconcileTask.kind, status: postReconcileTask.status, requiresReconcileBeforeRetry: postReconcileTask.requiresReconcileBeforeRetry === true },
      },
      walStatusAtCrash,
      pendingWalBeforeRecovery: pendingWalAtCrash.length,
      patrolCyclesToConverge: 1,
      virtualRecoveryMs: 5 * 60_000,
      pendingWalAfterRecovery,
      stuckDispatchingTasks,
      recoveredTrackingNo: bookedTrack,
      twinSubmittedPostsFinal: twinFinal.submittedOnlinePosts.length,
      duplicateCallbackReplays,
      concurrentPayoutSettlement: {
        batchId: exportRes.batchId,
        concurrentAttempts: concAttempts.length,
        actualPayoutCalls,
        idempotentNoopCount,
        rejectedCount,
      },
      totalPayoutAmountFen: exportRes.totalAmountFen,
    };
    writeRedactedJson(path.join(outDir, "04-wal-crash-recovery.json"), walReport, allowedOrderIds);

    return {
      allowedOrderIds,
      settlementBatchId: exportRes.batchId,
      branches: { walCrashBranch: walBr, dupCallbackBranch: dupBr, concurrentSettleBranch: concBr },
      finalDailyReconcile: isRecord(finalDailyReconcile) ? finalDailyReconcile : { ok: true, mismatchCount: 0 },
      walReport,
    };
  } finally {
    fs.writeFileSync(path.join(outDir, "twin.log"), redactText(twinLogChunks.join(""), allowedOrderIds), "utf8");
    fs.writeFileSync(path.join(outDir, "cloud.log"), redactText(cloudLogChunks.join(""), allowedOrderIds), "utf8");
    fs.writeFileSync(path.join(outDir, "workstation.log"), redactText(wsLogChunks.join(""), allowedOrderIds), "utf8");
    await terminateProcess(wsProc, `workstation :${workstationPort}`);
    if (cloudProxy) await cloudProxy.close();
    if (cloud) await cloud.stop();
    await terminateProcess(twinProc, `digital twin :${twinPort}`);
    if (alertWebhook) await alertWebhook.close();
    await closeDedicatedEgoSpace(doudianEgoSpace, doudianEgoSpace, egoEnv).catch(() => {});
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}
