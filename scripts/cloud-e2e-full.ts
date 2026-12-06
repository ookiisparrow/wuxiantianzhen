#!/usr/bin/env node
/**
 * Full end-to-end business lifecycle test against LIVE CloudBase (`gengduomi-d2gx44r3jda1fb1c4`):
 * - Every `admin.*`, `cron.*`, and `POST /webhook/kuaidi100` step hits the LIVE deployed `wxtz-api` HTTPS Gateway.
 * - Every Mini-Program actor step (`auth.login`, `weaver.*`, `reviewer.*`, `buyer.*`) runs production
 *   `dispatchCloudAction` against the SAME LIVE CloudBase `pgdoc` database via `@cloudbase/node-sdk@4.2.1`
 *   (simulating only `wxCtx.OPENID` that WeChat's `wx.cloud` runtime injects).
 * - Tests REAL Kuaidi100 sandbox outbound API (`cOrder` / `bOrder`) when configured in `.env.cloud.local`.
 *
 * Usage:
 *   node --env-file=.env.cloud.local scripts/cloud-e2e-full.ts
 */
import crypto from "node:crypto";
import { createRequire } from "node:module";
import {
  ALL_COLLECTION_NAMES,
  COLLECTIONS,
  type OrderPackageDoc,
  type PhotoReviewDoc,
  type ShipmentDoc,
  type WeaverAccountDoc,
} from "@wxtz/shared";
import {
  WxCloudDbAdapter,
  createKuaidi100LogisticsPort,
  createMockExternalPorts,
  dispatchCloudAction,
  loadKuaidi100ConfigFromEnv,
  shipmentId,
  weaverAccountId,
  type CloudRequestContext,
  type TcbCloudDatabase,
} from "../packages/cloud/src/index.ts";

const require = createRequire(import.meta.url);
function loadTcbSdk(): any {
  const candidates = [
    "@cloudbase/node-sdk",
    "../dist/cloud/wxtz-api/node_modules/@cloudbase/node-sdk",
    "../.local-dev/sdk-tools/node_modules/@cloudbase/node-sdk",
  ];
  for (const id of candidates) {
    try {
      const mod = require(id);
      return mod.default ?? mod;
    } catch {
      // try next candidate
    }
  }
  throw new Error("Missing @cloudbase/node-sdk (install in node_modules or .local-dev/sdk-tools/node_modules)");
}
const tcb = loadTcbSdk();

const ENV_ID = process.env.WXTZ_TCB_ENV_ID || "gengduomi-d2gx44r3jda1fb1c4";
const API_URL = (process.env.WXTZ_CLOUD_API_URL || "").replace(/\/+$/, "");
const PASSCODE = process.env.WXTZ_ADMIN_PASSCODE || "";
const ADMIN_JWT_SECRET = process.env.WXTZ_ADMIN_JWT_SECRET || "";
const BANK_CRYPTO_KEY = process.env.WXTZ_BANK_CRYPTO_KEY || "";
const KD_SALT = process.env.WXTZ_KD100_SALT || "";
const CLOUDBASE_APIKEY = process.env.CLOUDBASE_APIKEY || process.env.WXTZ_CLOUDBASE_APIKEY || "";

if (!API_URL || !PASSCODE || !CLOUDBASE_APIKEY || !ADMIN_JWT_SECRET || !BANK_CRYPTO_KEY) {
  console.error("Missing required env vars in .env.cloud.local");
  process.exit(1);
}

const GATEWAY_ORIGIN = new URL(API_URL).origin;
const RUN_TAG = String(Date.now()).slice(-6);
const app = tcb.init({ env: ENV_ID, accessKey: CLOUDBASE_APIKEY });
const rawDb = app.database() as TcbCloudDatabase;
const liveDb = new WxCloudDbAdapter(rawDb, false, "tcb");

// Wire real Kuaidi100 outbound sandbox port for MP-side calls (matching live wxtz-api)
const kdConfig = loadKuaidi100ConfigFromEnv(process.env);
const mpPorts = createMockExternalPorts();
if (kdConfig) {
  mpPorts.logistics = createKuaidi100LogisticsPort(kdConfig);
}

const results: Array<{ stage: string; ok: boolean; ms: number; detail?: unknown; error?: string }> = [];

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function stage<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  try {
    const data = await fn();
    const ms = Number((performance.now() - t0).toFixed(1));
    results.push({ stage: name, ok: true, ms, detail: data });
    console.log(`✔ [${ms}ms] ${name}`, data !== undefined ? JSON.stringify(data) : "");
    return data;
  } catch (err) {
    const ms = Number((performance.now() - t0).toFixed(1));
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ stage: name, ok: false, ms, error: msg });
    console.error(`✖ [${ms}ms] ${name}: ${msg}`);
    throw err;
  }
}

async function callLiveCloud(action: string, payload: Record<string, unknown> = {}, adminToken?: string) {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
    },
    body: JSON.stringify({
      action,
      ...(adminToken ? { adminToken } : {}),
      payload,
    }),
  });
  const text = await res.text();
  let json: { ok: boolean; data?: any; code?: string; message?: string };
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status} non-JSON for ${action}: ${text.slice(0, 200)}`);
  }
  return { status: res.status, json };
}

async function callMpAction(
  actor: { app: "mp-weaver" | "mp-buyer"; openid: string },
  action: string,
  payload: Record<string, unknown> = {},
  extra: Partial<CloudRequestContext> = {},
): Promise<{ ok: boolean; data?: any; code?: string; message?: string }> {
  return (await dispatchCloudAction(
    {
      db: liveDb,
      ports: mpPorts,
      app: actor.app,
      openid: actor.openid,
      invocationSource: "mp_client",
      allowPlaintextPhoneLogin: true,
      adminJwtSecret: ADMIN_JWT_SECRET,
      bankCryptoSecret: BANK_CRYPTO_KEY,
      webhookSecrets: KD_SALT ? { kuaidi100Salt: KD_SALT } : undefined,
      ...extra,
    },
    action,
    payload,
  )) as { ok: boolean; data?: any; code?: string; message?: string };
}

async function postLiveKuaidi100Webhook(paramObj: Record<string, unknown>) {
  const paramRaw = JSON.stringify(paramObj);
  const sign = crypto.createHash("md5").update(`${paramRaw}${KD_SALT}`, "utf8").digest("hex").toUpperCase();
  const form = new URLSearchParams({ param: paramRaw, sign });
  const res = await fetch(`${GATEWAY_ORIGIN}/webhook/kuaidi100`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status} non-JSON from /webhook/kuaidi100: ${text.slice(0, 200)}`);
  }
  return { status: res.status, body };
}

function assertCleanAllowed(envId: string): void {
  const looksProd =
    process.env.NODE_ENV === "production" ||
    process.env.WXTZ_IS_PROD === "true" ||
    process.env.WXTZ_ENV_TIER === "prod" ||
    /(^|[-_])prod($|[-_])/i.test(envId);
  if (looksProd && !process.argv.includes("--force-prod-clean")) {
    throw new Error(
      `Refusing to run --clean against production-like env "${envId}". Pass --force-prod-clean only if intentional.`,
    );
  }
}

try {
  console.log(`\n🚀 Starting FULL LIVE CloudBase E2E (env=${ENV_ID}, run=${RUN_TAG})\n`);

  if (process.argv.includes("--clean")) {
    assertCleanAllowed(ENV_ID);
    await stage("Stage 0.0 · Clean test environment collections before deterministic E2E", async () => {
      let removed = 0;
      const CONCURRENCY = 15;
      for (const col of ALL_COLLECTION_NAMES) {
        while (true) {
          const batch = await (rawDb as any).collection(col).limit(100).get();
          const rows = batch?.data ?? [];
          if (!rows.length) break;
          for (let i = 0; i < rows.length; i += CONCURRENCY) {
            const slice = rows.slice(i, i + CONCURRENCY);
            await Promise.all(slice.map((row: any) => (rawDb as any).collection(col).doc(row._id).remove()));
            removed += slice.length;
          }
        }
      }
      return { collectionsChecked: ALL_COLLECTION_NAMES.length, docsRemoved: removed };
    });
  }

  // =========================================================================
  // STAGE 0: Live Admin Auth + Master Data Provisioning via Live wxtz-api
  // =========================================================================
  let adminToken = "";
  const YARN_ID = `YRN-E2E-${RUN_TAG}`;
  const PAT_ID = `pat_e2e_${RUN_TAG}`;
  const SKU_ID = `TZ-E2E-${RUN_TAG}`;
  const PROD_ID = `prod_e2e_${RUN_TAG}`;

  await stage("Stage 0.1 · Live Admin Login (POST /wxtz-api admin.login)", async () => {
    const { json } = await callLiveCloud("admin.login", { passcode: PASSCODE, operatorId: `usr_admin_e2e_${RUN_TAG}` });
    assert(json.ok && typeof json.data?.token === "string", `admin.login failed: ${JSON.stringify(json)}`);
    adminToken = json.data.token;
    return { sub: json.data.sub, jwtSegments: adminToken.split(".").length };
  });

  await stage("Stage 0.2 · Master Data CRUD via Live wxtz-api (Yarn + Pattern + Style BOM + Product)", async () => {
    // Yarn: ¥2.00 / 50g skein; 2 items accrue 2 * 800 = 1600 fen -> floor(1600 / 510) = 3 redeemable skeins
    const y = await callLiveCloud(
      "admin.upsertYarn",
      {
        _id: YARN_ID,
        itemType: "yarn",
        name: "奶白4股精梳棉",
        brand: "江浙沪线厂",
        supplierId: "SUP_JZH_MAIN",
        supplierSkuCode: `JZH-4P-${RUN_TAG}`,
        unitWeightG: 50,
        unitCostFen: 200,
        isBase12: true,
        isMaterialPack: false,
        status: "active",
      },
      adminToken,
    );
    assert(y.json.ok, `upsertYarn failed: ${JSON.stringify(y.json)}`);

    const p = await callLiveCloud(
      "admin.upsertPattern",
      {
        _id: PAT_ID,
        skuCode: SKU_ID,
        parts: [
          {
            partName: "主体",
            steps: [
              { rowNo: 1, text: "R1: 环形起针 6X", stitchCount: 6 },
              { rowNo: 2, text: "R2: 6V", stitchCount: 12 },
            ],
          },
        ],
      },
      adminToken,
    );
    assert(p.json.ok, `upsertPattern failed: ${JSON.stringify(p.json)}`);

    const s = await callLiveCloud(
      "admin.upsertStyle",
      {
        _id: SKU_ID,
        skuCode: SKU_ID,
        name: `全流程实测挂件-${RUN_TAG}`,
        riskClass: "core",
        patternId: PAT_ID,
        standardMin: 60,
        craftFeeFen: 2800, // ¥28.00 pure labor
        yarnPoolAccrualFen: 800, // ¥8.00 hidden yarn accrual (2 items = 1600 fen -> 3 redeemable skeins @ 500 fen/skein)
        weaverShipShareFen: 300,
        yarnBom: [{ yarnCode: YARN_ID, netWeightG: 20 }],
        status: "active",
      },
      adminToken,
    );
    assert(s.json.ok, `upsertStyle failed: ${JSON.stringify(s.json)}`);

    const pr = await callLiveCloud(
      "admin.upsertProduct",
      {
        _id: PROD_ID,
        skuCode: SKU_ID,
        title: `全流程实测挂件-${RUN_TAG}`,
        saleType: "made_to_order",
        priceFen: 5800,
        isOnSale: true,
      },
      adminToken,
    );
    assert(pr.json.ok, `upsertProduct failed: ${JSON.stringify(pr.json)}`);
    return { sku: SKU_ID, productId: PROD_ID, materialCostFen: s.json.data.materialCostFen };
  });

  // =========================================================================
  // STAGE 1: 4-Step Zero-Deposit Weaver Funnel (Reserve + JZH Live + JZH MP)
  // =========================================================================
  const reserveWeaver = { app: "mp-weaver" as const, openid: `oid_w_sc_${RUN_TAG}` };
  const liveWeaver = { app: "mp-weaver" as const, openid: `oid_w_live_${RUN_TAG}` };
  const mpWeaver = { app: "mp-weaver" as const, openid: `oid_w_mp_${RUN_TAG}` };
  let liveWeaverId = "";
  let mpWeaverId = "";
  let liveWeaverAddrId = "";
  let mpWeaverAddrId = "";

  await stage("Stage 1.1 · National Zero-Intercept Funnel (Sichuan -> silent reserve pool)", async () => {
    const login = await callMpAction(reserveWeaver, "auth.login", { phone: `13500${RUN_TAG}`, nickname: "成都织女" });
    assert(login.ok, `reserve login failed: ${JSON.stringify(login)}`);
    const step1 = await callMpAction(reserveWeaver, "weaver.funnelStep1", {
      province: "四川省",
      city: "成都市",
      quizCorrectCount: 8,
      portfolioPhotoFileIds: ["https://cdn.test/sc1.jpg", "https://cdn.test/sc2.jpg", "https://cdn.test/sc3.jpg"],
    });
    assert(step1.ok && step1.data.silentPool === "reserve" && step1.data.stage === "apply_entry", `reserve funnel unexpected: ${JSON.stringify(step1)}`);
    return { userId: login.data.user._id, silentPool: step1.data.silentPool, stage: step1.data.stage };
  });

  let kuaidiSampleResult: Record<string, unknown> = {};
  async function onboardWeaver(
    actor: { app: "mp-weaver"; openid: string },
    phone: string,
    realName: string,
    city: string,
    district: string,
    targetPool: "live" | "mp",
    testRealKuaidiSample: boolean,
  ) {
    const login = await callMpAction(actor, "auth.login", { phone, nickname: realName });
    assert(login.ok, `weaver login failed: ${JSON.stringify(login)}`);
    const uid = login.data.user._id as string;

    // Step 1: Quiz + 3 portfolio photos -> priority pool
    const f1 = await callMpAction(actor, "weaver.funnelStep1", {
      province: "浙江省",
      city,
      quizCorrectCount: 8,
      portfolioPhotoFileIds: ["https://cdn.test/p1.jpg", "https://cdn.test/p2.jpg", "https://cdn.test/p3.jpg"],
    });
    assert(f1.ok && f1.data.silentPool === "priority", `funnelStep1 failed: ${JSON.stringify(f1)}`);

    // Live Admin approves portfolio
    const passPort = await callLiveCloud("admin.funnelPassPortfolio", { userId: uid }, adminToken);
    assert(passPort.json.ok && passPort.json.data.approvedCount >= 1, `funnelPassPortfolio failed: ${JSON.stringify(passPort.json)}`);

    // Step 2: Unlock exam sample & submit 2 trial photos (front + side)
    const unlock = await callMpAction(actor, "weaver.unlockExamSample", {});
    assert(unlock.ok && unlock.data.stage === "trial_make", `unlockExamSample failed: ${JSON.stringify(unlock)}`);

    const trial = await callMpAction(actor, "weaver.submitTrialPhotos", {
      frontPhotoFileId: "https://cdn.test/trial_front.jpg",
      sidePhotoFileId: "https://cdn.test/trial_side.jpg",
    });
    assert(trial.ok, `submitTrialPhotos failed: ${JSON.stringify(trial)}`);

    // Live Admin passes trial photos -> sample_inspect
    const passTrial = await callLiveCloud("admin.funnelPassTrialPhotos", { userId: uid }, adminToken);
    assert(passTrial.json.ok && passTrial.json.data.stage === "sample_inspect", `funnelPassTrialPhotos failed: ${JSON.stringify(passTrial.json)}`);

    // Save address first
    const addr = await callMpAction(actor, "weaver.saveAddress", {
      contactName: realName,
      contactPhone: phone,
      province: "浙江省",
      city,
      district,
      detail: "文一西路88号3幢201室",
      isDefault: true,
    });
    assert(addr.ok, `saveAddress failed: ${JSON.stringify(addr)}`);
    const addrId = addr.data._id as string;

    // Step 3: Schedule sample shipment (test REAL Kuaidi100 cOrder sandbox on first weaver!)
    let sampleTrackingNo = `ZT_SAMPLE_${RUN_TAG}`;
    if (testRealKuaidiSample) {
      const kdTry = await callMpAction(actor, "weaver.scheduleSampleShipment", {
        mode: "auto_pickup",
        pickupWindow: "明天 09:00-11:00",
      });
      if (kdTry.ok) {
        const funnelObj = kdTry.data?.funnel ?? kdTry.data;
        sampleTrackingNo =
          funnelObj?.sampleTrackingNo ||
          kdTry.data?.trackingNo ||
          funnelObj?.samplePickupTaskId ||
          kdTry.data?.taskId ||
          sampleTrackingNo;
        kuaidiSampleResult = {
          liveSandboxCalled: true,
          ok: true,
          taskId: funnelObj?.samplePickupTaskId ?? kdTry.data?.taskId,
          pickupCode: funnelObj?.samplePickupCode ?? kdTry.data?.pickupCode,
          trackingNo: funnelObj?.sampleTrackingNo ?? kdTry.data?.trackingNo,
        };
      } else {
        kuaidiSampleResult = {
          liveSandboxCalled: true,
          ok: false,
          code: kdTry.code,
          message: kdTry.message,
          fallback: "self_dropoff",
        };
        const fb = await callMpAction(actor, "weaver.scheduleSampleShipment", {
          mode: "self_dropoff",
          trackingNo: sampleTrackingNo,
        });
        assert(fb.ok, `self_dropoff fallback failed: ${JSON.stringify(fb)}`);
      }
    } else {
      const selfShip = await callMpAction(actor, "weaver.scheduleSampleShipment", {
        mode: "self_dropoff",
        trackingNo: sampleTrackingNo,
      });
      assert(selfShip.ok, `scheduleSampleShipment failed: ${JSON.stringify(selfShip)}`);
    }

    // Live Admin physical sample inspection passed -> wait_capacity or pending_contract
    const insp = await callLiveCloud(
      "admin.funnelSampleInspect",
      { userId: uid, trackingNo: sampleTrackingNo, passed: true, shippingModeConfirmed: "auto_pickup" },
      adminToken,
    );
    assert(
      insp.json.ok && (insp.json.data.stage === "pending_contract" || insp.json.data.stage === "wait_capacity"),
      `funnelSampleInspect failed: ${JSON.stringify(insp.json)}`,
    );
    if (insp.json.data.stage === "wait_capacity") {
      const rel = await callLiveCloud("admin.funnelReleaseWaitCapacity", { userId: uid }, adminToken);
      assert(rel.json.ok && rel.json.data.stage === "pending_contract", `funnelReleaseWaitCapacity failed: ${JSON.stringify(rel.json)}`);
    }

    // Step 4: One-screen zero-deposit contract signing + bank card AES-256-GCM encryption
    const signed = await callMpAction(actor, "weaver.signContract", {
      contractVersion: "v2026.12",
      dailyCapacityMin: 300,
    });
    assert(signed.ok && signed.data.funnelStage === "approved", `signContract failed: ${JSON.stringify(signed)}`);

    const bank = await callMpAction(actor, "weaver.saveBankCard", {
      realName,
      bankName: "招商银行杭州分行",
      bankCardNo: `62148300${RUN_TAG}12`,
    });
    assert(bank.ok, `saveBankCard failed: ${JSON.stringify(bank)}`);

    // Live Admin ships starter kit -> weaver confirms receipt
    const shipKit = await callLiveCloud(
      "admin.shipStarterKit",
      { userId: uid, trackingNo: `ZT_KIT_${RUN_TAG}`, carrier: "zhongtong", costFen: 1500 },
      adminToken,
    );
    assert(shipKit.json.ok, `shipStarterKit failed: ${JSON.stringify(shipKit.json)}`);

    const recvKit = await callMpAction(actor, "weaver.confirmStarterKitReceived", {});
    assert(recvKit.ok, `confirmStarterKitReceived failed: ${JSON.stringify(recvKit)}`);

    // Switch pool if live & generate bag stickers via Live Admin
    if (targetPool === "live") {
      const prom = await callLiveCloud("admin.promoteWeaverPool", { userId: uid, pool: "live" }, adminToken);
      assert(prom.json.ok && prom.json.data.pool === "live", `promoteWeaverPool failed: ${JSON.stringify(prom.json)}`);
    }
    const bagCodes = [`BAG-${targetPool.toUpperCase()}-${RUN_TAG}-1`, `BAG-${targetPool.toUpperCase()}-${RUN_TAG}-2`];
    const stickers = await callLiveCloud(
      "admin.generateBagStickers",
      { weaverId: uid, batchId: `BATCH_${targetPool}_${RUN_TAG}`, codes: bagCodes },
      adminToken,
    );
    assert(stickers.json.ok && stickers.json.data.createdCount === 2, `generateBagStickers failed: ${JSON.stringify(stickers.json)}`);

    const acceptOn = await callMpAction(actor, "weaver.setAcceptingOrders", { acceptingOrders: true });
    assert(acceptOn.ok && acceptOn.data.acceptingOrders === true, `setAcceptingOrders failed: ${JSON.stringify(acceptOn)}`);

    return { uid, weaverNo: signed.data.weaverNo as string, addrId, bagCodes };
  }

  let liveBagCodes: string[] = [];
  let mpBagCodes: string[] = [];

  await stage("Stage 1.2 · Full 4-Step Funnel + Starter Kit + Bank AES for Live-Pool & MP-Pool Weavers", async () => {
    const wLive = await onboardWeaver(liveWeaver, `13600${RUN_TAG}`, "林云舒", "杭州市", "余杭区", "live", true);
    const wMp = await onboardWeaver(mpWeaver, `13700${RUN_TAG}`, "苏婉清", "杭州市", "西湖区", "mp", false);
    liveWeaverId = wLive.uid;
    liveWeaverAddrId = wLive.addrId;
    liveBagCodes = wLive.bagCodes;
    mpWeaverId = wMp.uid;
    mpWeaverAddrId = wMp.addrId;
    mpBagCodes = wMp.bagCodes;
    return {
      liveWeaver: { uid: liveWeaverId, weaverNo: wLive.weaverNo },
      mpWeaver: { uid: mpWeaverId, weaverNo: wMp.weaverNo },
      kuaidi100SampleCOrder: kuaidiSampleResult,
    };
  });

  // =========================================================================
  // STAGE 2: Platform Reviewer Provisioning + Login + Self-Review Isolation Check
  // =========================================================================
  const reviewerUsername = `rev_e2e_${RUN_TAG}`;
  const reviewerPassword = `Pass_${RUN_TAG}`;
  const reviewerActor = { app: "mp-weaver" as const, openid: `oid_rev_guest_${RUN_TAG}` };
  let reviewerToken = "";

  await stage("Stage 2 · Admin Provisions Reviewer + mp-weaver Login + Cross-App / Self-Review Guards", async () => {
    const up = await callLiveCloud(
      "admin.upsertReviewer",
      {
        username: reviewerUsername,
        displayName: `实测审照员-${RUN_TAG}`,
        password: reviewerPassword,
        status: "active",
      },
      adminToken,
    );
    assert(up.json.ok && !("passwordHash" in (up.json.data ?? {})), `admin.upsertReviewer failed: ${JSON.stringify(up.json)}`);

    // Non-weaver openid can log in on mp-weaver without a users record
    const login = await callMpAction(reviewerActor, "reviewer.login", {
      username: reviewerUsername,
      password: reviewerPassword,
    });
    assert(login.ok && typeof login.data?.token === "string", `reviewer.login failed: ${JSON.stringify(login)}`);
    reviewerToken = login.data.token;

    // Rejected on mp-buyer
    const buyerEntry = await callMpAction(
      { app: "mp-buyer", openid: `oid_rev_buyer_${RUN_TAG}` },
      "reviewer.login",
      { username: reviewerUsername, password: reviewerPassword },
    );
    assert(!buyerEntry.ok && buyerEntry.code === "FORBIDDEN", `Expected mp-buyer reviewer.login FORBIDDEN, got ${JSON.stringify(buyerEntry)}`);

    // Cross-MP phone merge check still works for weaver/buyer identity unification
    const weaverAsBuyer = { app: "mp-buyer" as const, openid: `oid_w_as_b_${RUN_TAG}` };
    const wMerge = await callMpAction(weaverAsBuyer, "auth.login", { phone: `13600${RUN_TAG}`, nickname: "林云舒" });
    assert(wMerge.ok && wMerge.data.user._id === liveWeaverId, "cross-MP phone merge failed!");

    // Legacy volunteer route returns NOT_FOUND
    const legacyVol = await callMpAction(weaverAsBuyer, "volunteer.listPending", {});
    assert(!legacyVol.ok && legacyVol.code === "NOT_FOUND", `Expected legacy volunteer route NOT_FOUND, got ${JSON.stringify(legacyVol)}`);

    return { reviewerUsername, crossMpMergeVerified: true, legacyVolunteerRemoved: true };
  });

  // =========================================================================
  // STAGE 3: Channel A (Douyin Live Pool) Full Lifecycle
  // =========================================================================
  let douyinPkg1Id = "";
  let douyinPkg2Id = "";
  let douyinExtOrder1 = `DY_E2E_${RUN_TAG}_1`;
  let douyinExtOrder2 = `DY_E2E_${RUN_TAG}_2`;
  let douyinExtOrder3Refund = `DY_E2E_${RUN_TAG}_3`;
  let douyinExtOrder4 = `DY_E2E_${RUN_TAG}_4`;

  await stage("Stage 3.1 · Live Safe Stock Plan + Douyin Dual-CSV Import + Auto-Dispatch (Live wxtz-api)", async () => {
    const plan = await callLiveCloud(
      "admin.liveSafeStockPlan",
      { horizonDays: 5, shareWeights: { [SKU_ID]: 100 } },
      adminToken,
    );
    assert(plan.json.ok && plan.json.data[SKU_ID]?.totalSafeQty > 0, `Expected >0 safe stock for ${SKU_ID}, got ${JSON.stringify(plan.json)}`);

    const orderRows = [
      { externalOrderId: douyinExtOrder1, skuCode: SKU_ID, qty: 1, paidFen: 5800, province: "浙江省", city: "宁波市", maskedName: "周*", maskedPhone: "138****6611" },
      { externalOrderId: douyinExtOrder2, skuCode: SKU_ID, qty: 1, paidFen: 5800, province: "浙江省", city: "宁波市", maskedName: "周*", maskedPhone: "138****6611" }, // merges with order1!
      { externalOrderId: douyinExtOrder3Refund, skuCode: SKU_ID, qty: 1, paidFen: 5800, province: "江苏省", city: "苏州市", maskedName: "王*", maskedPhone: "139****9999" }, // refunded!
      { externalOrderId: douyinExtOrder4, skuCode: SKU_ID, qty: 1, paidFen: 5800, province: "浙江省", city: "温州市", maskedName: "李*", maskedPhone: "137****5678" },
    ];
    const refundRows = [{ externalOrderId: douyinExtOrder3Refund, refundStatus: "refunded" }];

    // Guard check: missing refundRows without checkbox MUST block
    const badPrev = await callLiveCloud("admin.previewDouyinCsv", { orderRows }, adminToken);
    assert(badPrev.json.ok && badPrev.json.data.valid === false, "Expected refund guard to block preview");

    // Valid commit via live wxtz-api (dispatchableAt 3s in future so same-customer orders merge during confirming window!)
    const dispatchAt = Date.now() + 3000;
    const commit1 = await callLiveCloud(
      "admin.commitDouyinCsv",
      { orderRows, refundRows, dispatchableAtMs: dispatchAt },
      adminToken,
    );
    assert(
      commit1.json.ok && commit1.json.data.createdPackages === 2 && commit1.json.data.mergedOrders === 1 && commit1.json.data.cancelledPreMake === 1,
      `Douyin commit mismatch: ${JSON.stringify(commit1.json)}`,
    );

    // Repeat commit -> idempotent 0 created
    const commit2 = await callLiveCloud(
      "admin.commitDouyinCsv",
      { orderRows, refundRows, dispatchableAtMs: dispatchAt },
      adminToken,
    );
    assert(commit2.json.ok && commit2.json.data.createdPackages === 0, "Duplicate Douyin import not deduplicated!");

    // Wait for confirming window to mature before triggering auto-dispatch
    const waitMs = Math.max(0, dispatchAt - Date.now() + 300);
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));

    // Auto-dispatch via live wxtz-api cron.dispatchTick
    const tick = await callLiveCloud("cron.dispatchTick", {}, adminToken);
    assert(tick.json.ok && tick.json.data.dispatchedCount >= 2, `dispatchTick did not dispatch 2 Douyin packages: ${JSON.stringify(tick.json)}`);

    // Find the two offered packages assigned to our liveWeaver on real pgdoc
    const offered = await liveDb.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      assignedWeaverId: liveWeaverId,
      status: "offered",
    });
    assert(offered.length === 2, `Expected 2 offered packages for liveWeaver, found ${offered.length}`);
    douyinPkg1Id = offered.find((p) => p.externalOrderIds.includes(douyinExtOrder1))!._id;
    douyinPkg2Id = offered.find((p) => p.externalOrderIds.includes(douyinExtOrder4))!._id;

    return {
      liveSafeStockQty: plan.json.data[SKU_ID].totalSafeQty,
      createdPackages: commit1.json.data.createdPackages,
      mergedOrders: commit1.json.data.mergedOrders,
      cancelledPreMake: commit1.json.data.cancelledPreMake,
      dispatchedCount: tick.json.data.dispatchedCount,
      pkg1: douyinPkg1Id,
      pkg2: douyinPkg2Id,
    };
  });

  await stage("Stage 3.2 · Weaver Accept + Head-of-Queue Pattern Guard + Single-Reviewer Blind Decision + Seal + Douyin Logistics", async () => {
    const a1 = await callMpAction(liveWeaver, "weaver.respondOffer", { packageId: douyinPkg1Id, decision: "accept" });
    const a2 = await callMpAction(liveWeaver, "weaver.respondOffer", { packageId: douyinPkg2Id, decision: "accept" });
    assert(a1.ok && a1.data.queueSeq === 1 && a2.ok && a2.data.queueSeq === 2, `Accept order queueSeq unexpected: ${JSON.stringify({ a1, a2 })}`);

    // Head-of-queue isolation check
    const headPat = await callMpAction(liveWeaver, "weaver.getHeadPattern", { packageId: douyinPkg1Id });
    assert(headPat.ok && headPat.data.pattern._id === PAT_ID, `Head pattern failed: ${JSON.stringify(headPat)}`);
    const blockedPat = await callMpAction(liveWeaver, "weaver.getHeadPattern", { packageId: douyinPkg2Id });
    assert(!blockedPat.ok, "Expected pkg2 pattern to be blocked before pkg1 submitted!");

    // Weaver submits 2-angle photos + MD5 hashes -> photo_review; pkg2 immediately unlocks pattern!
    const sub = await callMpAction(liveWeaver, "weaver.submitFinishedWork", {
      packageId: douyinPkg1Id,
      photoSlots: { frontOnScaleCard: "https://cdn.test/e2e_f1.jpg", sidePlumpness: "https://cdn.test/e2e_s1.jpg" },
      imageHashes: [`md5_f1_${RUN_TAG}`, `md5_s1_${RUN_TAG}`],
    });
    assert(sub.ok && sub.data.nextStatus === "photo_review" && sub.data.reviewId, `submitFinishedWork failed: ${JSON.stringify(sub)}`);
    const reviewId = sub.data.reviewId as string;

    const earlyPkg2 = await callMpAction(liveWeaver, "weaver.getHeadPattern", { packageId: douyinPkg2Id });
    assert(earlyPkg2.ok, `pkg2 should unlock immediately after pkg1 enters photo_review: ${JSON.stringify(earlyPkg2)}`);

    // Self-review guard: liveWeaver using the reviewerToken MUST NOT see or review her own submission
    const selfCard = await callMpAction(liveWeaver, "reviewer.getCard", { reviewId }, { reviewerToken });
    assert(!selfCard.ok && selfCard.code === "FORBIDDEN", `Expected self-review FORBIDDEN, got ${JSON.stringify(selfCard)}`);

    // Platform reviewer blind-review (verify weaverId redaction, <2s dwell guard, and single-decision exquisite -> awaiting_seal)
    const card = await callMpAction(reviewerActor, "reviewer.getCard", { reviewId }, { reviewerToken });
    assert(card.ok && !("weaverId" in card.data), `Blind card leaked weaverId or failed: ${JSON.stringify(card)}`);
    const fast = await callMpAction(
      reviewerActor,
      "reviewer.decide",
      { reviewId, verdict: "exquisite", dwellMs: 900 },
      { reviewerToken },
    );
    assert(!fast.ok, "Expected <2s dwell guard to reject rushed decision!");
    const decision = await callMpAction(
      reviewerActor,
      "reviewer.decide",
      { reviewId, verdict: "exquisite", dwellMs: 2600 },
      { reviewerToken },
    );
    assert(decision.ok && decision.data.reviewStatus === "approved", `reviewer.decide failed: ${JSON.stringify(decision)}`);
    const finalStatus = decision.data.reviewStatus as string;

    const hist = await callMpAction(reviewerActor, "reviewer.listHistory", { limit: 10 }, { reviewerToken });
    assert(hist.ok && hist.data.decisions.some((d: any) => d.reviewId === reviewId), `reviewer.listHistory missing decision: ${JSON.stringify(hist)}`);

    // Weaver scans unique bag sticker & seals -> ready_to_ship
    const seal = await callMpAction(liveWeaver, "weaver.sealAndSubmit", {
      packageId: douyinPkg1Id,
      bagStickerCode: liveBagCodes[0]!,
      sealedPhotoFileId: "https://cdn.test/e2e_seal1.jpg",
    });
    assert(seal.ok && seal.data.status === "ready_to_ship", `sealAndSubmit failed: ${JSON.stringify(seal)}`);

    // Live Admin imports Douyin real pickup (`pickedUpAtMs`) -> shipped -> signed
    const shipRes = await callLiveCloud(
      "admin.importDouyinLogistics",
      {
        rows: [
          {
            externalOrderId: douyinExtOrder1,
            trackingNo: `ZT_DY_${RUN_TAG}`,
            carrierCode: "zhongtong",
            pickedUpAtMs: Date.now(),
          },
        ],
      },
      adminToken,
    );
    assert(shipRes.json.ok && shipRes.json.data.shippedUpdated === 1, `importDouyinLogistics shipped failed: ${JSON.stringify(shipRes.json)}`);

    const signRes = await callLiveCloud(
      "admin.importDouyinLogistics",
      { rows: [{ externalOrderId: douyinExtOrder1, trackingNo: `ZT_DY_${RUN_TAG}`, carrierCode: "zhongtong", signedAtMs: Date.now() }] },
      adminToken,
    );
    assert(signRes.json.ok && signRes.json.data.signedUpdated === 1, `importDouyinLogistics signed failed: ${JSON.stringify(signRes.json)}`);

    const pkg1Final = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, douyinPkg1Id);
    assert(pkg1Final?.status === "signed", `Expected Douyin pkg1 signed, got ${pkg1Final?.status}`);
    return {
      pkg1Status: pkg1Final.status,
      reviewConsensus: finalStatus,
      bagStickerBound: liveBagCodes[0],
      earlyPkg2Unlocked: true,
    };
  });

  // =========================================================================
  // STAGE 4: Channel B (Mini-Program Buyer -> WxPay -> MP Weaver -> 10s Arbitration -> Kuaidi100 Webhook)
  // =========================================================================
  const buyer = { app: "mp-buyer" as const, openid: `oid_buyer_${RUN_TAG}` };
  let mpPkgId = "";
  let kuaidiBorderResult: Record<string, unknown> = {};

  await stage("Stage 4.1 · MP Buyer Order + Anti-Self-Buy + WxPay Webhook + Live Auto-Dispatch", async () => {
    const bLogin = await callMpAction(buyer, "auth.login", { phone: `15800${RUN_TAG}`, nickname: "测试买家" });
    assert(bLogin.ok, `buyer login failed: ${JSON.stringify(bLogin)}`);

    const bAddr = await callMpAction(buyer, "buyer.saveAddress", {
      contactName: "陈小满",
      contactPhone: `15800${RUN_TAG}`,
      province: "上海市",
      city: "上海市",
      district: "徐汇区",
      detail: "漕溪北路100号1201室",
      isDefault: true,
    });
    assert(bAddr.ok, `buyer.saveAddress failed: ${JSON.stringify(bAddr)}`);

    const catalog = await callMpAction(buyer, "buyer.listCatalog", {});
    assert(catalog.ok && catalog.data.products.some((p: any) => p._id === PROD_ID), "Catalog missing E2E product");

    const sell = await callMpAction(buyer, "buyer.checkSellability", { productId: PROD_ID, qty: 1 });
    assert(sell.ok && sell.data.sellable === true, `Product not sellable: ${JSON.stringify(sell)}`);

    // Guard 1: Cross-user address IDOR check -> MUST be blocked with FORBIDDEN
    const weaverAsBuyer = { app: "mp-buyer" as const, openid: `oid_w_as_b_${RUN_TAG}` };
    const idorAddr = await callMpAction(weaverAsBuyer, "buyer.createOrder", {
      productId: PROD_ID,
      receiverAddrId: bAddr.data._id,
      qty: 1,
    });
    assert(!idorAddr.ok && idorAddr.code === "FORBIDDEN", `Expected address IDOR FORBIDDEN, got ${JSON.stringify(idorAddr)}`);

    // Guard 2: Anti-self-order capacity exclusion — pause liveWeaver temporarily so mpWeaver is the sole active weaver
    await callMpAction(liveWeaver, "weaver.setAcceptingOrders", { acceptingOrders: false });
    const mpWeaverAsBuyer = { app: "mp-buyer" as const, openid: `oid_mpw_as_b_${RUN_TAG}` };
    const mpMerge = await callMpAction(mpWeaverAsBuyer, "auth.login", { phone: `13700${RUN_TAG}`, nickname: "苏婉清" });
    assert(mpMerge.ok && mpMerge.data.user._id === mpWeaverId, "mpWeaver cross-MP merge failed");
    const selfSell = await callMpAction(mpWeaverAsBuyer, "buyer.checkSellability", { productId: PROD_ID, qty: 1 });
    assert(selfSell.ok && selfSell.data.sellable === false, `Expected sole active weaver self-sellability=false, got ${JSON.stringify(selfSell)}`);
    const buyerStillSell = await callMpAction(buyer, "buyer.checkSellability", { productId: PROD_ID, qty: 1 });
    assert(buyerStillSell.ok && buyerStillSell.data.sellable === true, `Expected normal buyer sellable=true, got ${JSON.stringify(buyerStillSell)}`);
    await callMpAction(liveWeaver, "weaver.setAcceptingOrders", { acceptingOrders: true });

    // Real buyer creates order
    const ord = await callMpAction(buyer, "buyer.createOrder", {
      productId: PROD_ID,
      receiverAddrId: bAddr.data._id,
      qty: 1,
    });
    assert(ord.ok && ord.data.order?._id, `buyer.createOrder failed: ${JSON.stringify(ord)}`);
    const orderId = ord.data.order._id as string;

    // Trigger trusted internal wxpay success webhook on live pgdoc -> builds OrderPackage in mp pool
    const paid = (await dispatchCloudAction(
      {
        db: liveDb,
        ports: mpPorts,
        invocationSource: "internal",
        adminJwtSecret: ADMIN_JWT_SECRET,
      },
      "webhook.wxpay",
      { orderId, wxTransactionId: `WX_TX_${RUN_TAG}` },
    )) as { ok: boolean; data?: any; code?: string; message?: string };
    assert(paid.ok && paid.data?.packageId, `webhook.wxpay failed: ${JSON.stringify(paid)}`);
    mpPkgId = paid.data.packageId as string;

    // Live wxtz-api cron.dispatchTick dispatches MP package to mpWeaver!
    const tick = await callLiveCloud("cron.dispatchTick", {}, adminToken);
    assert(tick.json.ok && tick.json.data.dispatchedCount >= 1, `MP dispatchTick failed: ${JSON.stringify(tick.json)}`);
    const pkg = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, mpPkgId);
    assert(pkg?.status === "offered" && pkg.assignedWeaverId === mpWeaverId, `Expected MP pkg offered to mpWeaver, got ${JSON.stringify(pkg)}`);

    return { orderId, mpPkgId, assignedWeaverId: pkg.assignedWeaverId, antiSelfBuyBlocked: true };
  });

  await stage("Stage 4.2 · MP Weaver Accept -> 2h SLA Escalation -> Live 10s Admin Arbitration -> Kuaidi100 Sandbox + Live Public Webhook", async () => {
    const acc = await callMpAction(mpWeaver, "weaver.respondOffer", { packageId: mpPkgId, decision: "accept" });
    assert(acc.ok, `mpWeaver accept failed: ${JSON.stringify(acc)}`);

    const sub = await callMpAction(mpWeaver, "weaver.submitFinishedWork", {
      packageId: mpPkgId,
      photoSlots: { frontOnScaleCard: "https://cdn.test/mp_f1.jpg", sidePlumpness: "https://cdn.test/mp_s1.jpg" },
      imageHashes: [`md5_mp_f1_${RUN_TAG}`, `md5_mp_s1_${RUN_TAG}`],
    });
    assert(sub.ok && sub.data.reviewId, `mpWeaver submitFinishedWork failed: ${JSON.stringify(sub)}`);
    const reviewId = sub.data.reviewId as string;

    // Fast-forward review SLA deadline past 2h -> trigger Live wxtz-api cron.fiveMinuteWatchdog -> escalates to needs_admin!
    await liveDb.atomicUpdate<PhotoReviewDoc>(
      COLLECTIONS.PHOTO_REVIEWS,
      reviewId,
      () => true,
      (r) => ({ ...r, slaDeadlineAt: Date.now() - 60_000 }),
    );
    const wd = await callLiveCloud("cron.fiveMinuteWatchdog", {}, adminToken);
    assert(wd.json.ok && wd.json.data.sla?.escalatedToAdmin >= 1, `Expected SLA escalation in watchdog: ${JSON.stringify(wd.json)}`);

    // Live Admin 10-second arbitration -> approves review & moves package to awaiting_seal!
    const arb = await callLiveCloud("admin.arbitratePhotoReview", { reviewId, approve: true }, adminToken);
    assert(arb.json.ok && arb.json.data.reviewStatus === "approved", `admin.arbitratePhotoReview failed: ${JSON.stringify(arb.json)}`);

    // MP Weaver seals & submits shipment -> calls REAL Kuaidi100 bOrder sandbox!
    const seal = await callMpAction(mpWeaver, "weaver.sealAndSubmit", {
      packageId: mpPkgId,
      bagStickerCode: mpBagCodes[0]!,
      sealedPhotoFileId: "https://cdn.test/mp_seal1.jpg",
      pickupWindow: "明天 09:00-11:00",
    });
    assert(seal.ok && seal.data.status === "ready_to_ship", `mpWeaver sealAndSubmit failed: ${JSON.stringify(seal)}`);

    let shipAfterSeal = await liveDb.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(mpPkgId));
    if (shipAfterSeal?.kuaidi100TaskId) {
      kuaidiBorderResult = {
        liveSandboxCalled: true,
        ok: true,
        taskId: shipAfterSeal.kuaidi100TaskId,
        orderId: shipAfterSeal.kuaidi100OrderId,
        trackingNo: shipAfterSeal.trackingNo,
      };
    } else {
      // If Kuaidi100 sandbox rejected or deferred, bind synthetic taskId on ShipmentDoc to verify live public /webhook/kuaidi100!
      kuaidiBorderResult = {
        liveSandboxCalled: true,
        ok: false,
        note: "Kuaidi100 sandbox bOrder did not issue live taskId; binding test taskId on shipment to verify real public /webhook/kuaidi100 pipeline",
      };
      const synthTaskId = `kd_e2e_task_${RUN_TAG}`;
      await liveDb.atomicUpdate<ShipmentDoc>(
        COLLECTIONS.SHIPMENTS,
        shipmentId(mpPkgId),
        () => true,
        (s) => ({ ...s, kuaidi100TaskId: synthTaskId, kuaidi100OrderId: `kd_e2e_ord_${RUN_TAG}` }),
      );
      shipAfterSeal = await liveDb.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(mpPkgId));
    }

    const activeTaskId = shipAfterSeal!.kuaidi100TaskId!;
    const activeTrackingNo = shipAfterSeal!.trackingNo || `ZT_KD_${RUN_TAG}`;

    // Real HTTPS POST to LIVE CloudBase HTTP Gateway `/webhook/kuaidi100` (picked_up -> signed)!
    const whPickup = await postLiveKuaidi100Webhook({
      taskId: activeTaskId,
      orderId: shipAfterSeal!.kuaidi100OrderId || mpPkgId,
      status: "10", // picked_up
      kuaidinum: activeTrackingNo,
      kuaidicom: "zhongtong",
      freight: "6.50",
    });
    assert(whPickup.body.result === true, `Live /webhook/kuaidi100 picked_up failed: ${JSON.stringify(whPickup)}`);

    const pkgShipped = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, mpPkgId);
    assert(pkgShipped?.status === "shipped", `Expected shipped after picked_up webhook, got ${pkgShipped?.status}`);

    const whSigned = await postLiveKuaidi100Webhook({
      taskId: activeTaskId,
      orderId: shipAfterSeal!.kuaidi100OrderId || mpPkgId,
      status: "13", // signed
      kuaidinum: activeTrackingNo,
      kuaidicom: "zhongtong",
    });
    assert(whSigned.body.result === true, `Live /webhook/kuaidi100 signed failed: ${JSON.stringify(whSigned)}`);

    const pkgSigned = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, mpPkgId);
    assert(pkgSigned?.status === "signed", `Expected signed after signed webhook, got ${pkgSigned?.status}`);

    return {
      arbitratedReviewId: reviewId,
      kuaidi100Border: kuaidiBorderResult,
      liveWebhookPickedUp: whPickup.body,
      liveWebhookSigned: whSigned.body,
      mpPkgFinalStatus: pkgSigned.status,
    };
  });

  // =========================================================================
  // STAGE 5: 7-Day Settlement -> Weekly Yarn Claim & JZH CSV -> 14-Day Bank Payout -> 0-Fen Ledger Audit
  // =========================================================================
  await stage("Stage 5.1 · 7-Day Accrual + Double-Entry Ledger Reconcile via Live wxtz-api", async () => {
    // Backdate settleEligibleAt on both signed packages to simulate 7-day post-signoff maturation
    for (const pid of [douyinPkg1Id, mpPkgId]) {
      await liveDb.atomicUpdate<OrderPackageDoc>(
        COLLECTIONS.ORDER_PACKAGES,
        pid,
        () => true,
        (p) => ({ ...p, settleEligibleAt: Date.now() - 60_000 }),
      );
    }

    const settle = await callLiveCloud("cron.dailySettleAndReconcile", {}, adminToken);
    assert(
      settle.json.ok && settle.json.data.settledReadyCount >= 2 && settle.json.data.mismatches.length === 0,
      `dailySettleAndReconcile failed: ${JSON.stringify(settle.json)}`,
    );

    const dash = await callMpAction(liveWeaver, "weaver.dashboard", {});
    assert(
      dash.ok && dash.data.account?.payableBalanceFen === 5600 && !("yarnPoolBalanceFen" in (dash.data.account ?? {})),
      `Unexpected liveWeaver dashboard account: ${JSON.stringify(dash.data?.account)}`,
    );
    const rawAcc = await liveDb.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(liveWeaverId));
    assert(rawAcc?.yarnPoolBalanceFen === 1600, `Expected hidden yarnPoolBalanceFen=1600, got ${JSON.stringify(rawAcc)}`);

    return {
      settledReadyCount: settle.json.data.settledReadyCount,
      reconciledWeavers: settle.json.data.reconciledWeavers,
      mismatches: settle.json.data.mismatches.length,
      liveWeaverPayableFen: dash.data.account.payableBalanceFen,
      hiddenYarnPoolFen: rawAcc.yarnPoolBalanceFen,
      hiddenFromClientDashboard: true,
    };
  });

  await stage("Stage 5.2 · Weekly Yarn Draft + Claim (3 Skeins) + Live JZH Supplier CSV Export + Receipt", async () => {
    // Save 1-skein draft first (partial draft persistence check)
    const draft = await callMpAction(liveWeaver, "weaver.saveYarnDraft", {
      items: [{ yarnCode: YARN_ID, qty: 1 }],
    });
    assert(draft.ok, `saveYarnDraft failed: ${JSON.stringify(draft)}`);

    // Submit 3-skein claim (3 * 510 fen = 1530 fen <= 1600 fen yarn pool!)
    const claim = await callMpAction(liveWeaver, "weaver.submitYarnClaim", {
      sendAddrId: liveWeaverAddrId,
      items: [{ yarnCode: YARN_ID, qty: 3 }],
    });
    assert(claim.ok && claim.data.status === "confirmed", `submitYarnClaim failed: ${JSON.stringify(claim)}`);
    const claimId = claim.data._id as string;
    const weekKey = claim.data.weekKey as string;

    // Live Admin exports JZH Supplier Yarn CSV -> marks dispatched
    const exp = await callLiveCloud("admin.exportSupplierYarnCsv", { weekKey }, adminToken);
    assert(exp.json.ok && exp.json.data.exportedClaimCount >= 1 && exp.json.data.csvContent.includes(claimId), `exportSupplierYarnCsv failed: ${JSON.stringify(exp.json)}`);

    // Weaver confirms yarn received
    const conf = await callMpAction(liveWeaver, "weaver.confirmYarnReceived", { claimId });
    assert(conf.ok && conf.data.status === "received", `confirmYarnReceived failed: ${JSON.stringify(conf)}`);

    return {
      claimId,
      weekKey,
      exportedClaimCount: exp.json.data.exportedClaimCount,
      yarnClaimFinalStatus: conf.data.status,
    };
  });

  await stage("Stage 5.3 · 14-Day Bank Payout CSV Export (AES Decrypt) + Mark Paid + Final 0-Fen Reconcile", async () => {
    const expBank = await callLiveCloud("admin.exportBankPayoutCsv", {}, adminToken);
    assert(
      expBank.json.ok &&
        expBank.json.data.payeeCount >= 2 &&
        expBank.json.data.totalAmountFen >= 8400 && // 5600 (liveWeaver 2 items) + 2800 (mpWeaver 1 item)
        expBank.json.data.csvContent.includes(`62148300${RUN_TAG}12`),
      `exportBankPayoutCsv failed or bank card not decrypted: ${JSON.stringify(expBank.json)}`,
    );
    const batchId = expBank.json.data.batchId as string;

    const paid = await callLiveCloud("admin.confirmBankPayoutPaid", { batchId }, adminToken);
    assert(paid.json.ok && paid.json.data.paidPayees >= 2 && paid.json.data.settledPackages >= 2, `confirmBankPayoutPaid failed: ${JSON.stringify(paid.json)}`);

    // Final audit across ALL cron jobs on live pgdoc!
    const finalRec = await callLiveCloud("cron.dailySettleAndReconcile", {}, adminToken);
    assert(finalRec.json.ok && finalRec.json.data.mismatches.length === 0, `Final ledger reconcile failed: ${JSON.stringify(finalRec.json)}`);
    const alerts = await callLiveCloud("cron.dailyDueAndStockAlert", {}, adminToken);
    assert(alerts.json.ok, `dailyDueAndStockAlert failed: ${JSON.stringify(alerts.json)}`);
    const gov = await callLiveCloud("cron.weeklyGovernance", {}, adminToken);
    assert(gov.json.ok, `weeklyGovernance failed: ${JSON.stringify(gov.json)}`);

    const overview = await callLiveCloud("admin.overview", {}, adminToken);
    assert(overview.json.ok, `admin.overview failed: ${JSON.stringify(overview.json)}`);

    return {
      batchId,
      payeeCount: expBank.json.data.payeeCount,
      totalAmountYuan: (expBank.json.data.totalAmountFen / 100).toFixed(2),
      paidPayees: paid.json.data.paidPayees,
      settledPackages: paid.json.data.settledPackages,
      finalReconciledWeavers: finalRec.json.data.reconciledWeavers,
      finalLedgerMismatches: finalRec.json.data.mismatches.length,
      currentMonthSalesYuan: (overview.json.data.currentMonthSalesFen / 100).toFixed(2),
    };
  });

  console.log(`\n✅ FULL END-TO-END LIVE CLOUDBASE LIFECYCLE PASSED (${results.length}/${results.length} stages)!\n`);
  process.exit(0);
} catch (err) {
  console.error(`\n❌ FULL E2E FAILED:`, err instanceof Error ? err.message : String(err));
  process.exit(1);
}
