#!/usr/bin/env node
/**
 * Comprehensive 10-scenario Exception, After-Sales & Governance E2E suite against LIVE CloudBase
 * (`gengduomi-d2gx44r3jda1fb1c4` — real `pgdoc`, live deployed `wxtz-api` HTTPS Gateway,
 * and live public `/webhook/kuaidi100`).
 *
 * Usage:
 *   node --env-file=.env.cloud.local scripts/cloud-e2e-exceptions.ts --clean
 */
import crypto from "node:crypto";
import { createRequire } from "node:module";
import {
  ALL_COLLECTION_NAMES,
  COLLECTIONS,
  HOUR_MS,
  type BagStickerDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PhotoReviewDoc,
  type RecruitFunnelDoc,
  type ShipmentDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  WxCloudDbAdapter,
  bagStickerId,
  createMockExternalPorts,
  dispatchCloudAction,
  recruitFunnelId,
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

if (!API_URL || !PASSCODE || !CLOUDBASE_APIKEY || !ADMIN_JWT_SECRET || !BANK_CRYPTO_KEY || !KD_SALT) {
  console.error("Missing required env vars in .env.cloud.local");
  process.exit(1);
}

const GATEWAY_ORIGIN = new URL(API_URL).origin;
const RUN_TAG = String(Date.now()).slice(-6);
const app = tcb.init({ env: ENV_ID, accessKey: CLOUDBASE_APIKEY });
const rawDb = app.database() as TcbCloudDatabase;
const liveDb = new WxCloudDbAdapter(rawDb, false, "tcb");
const mockPorts = createMockExternalPorts();

const results: Array<{ name: string; ok: boolean; ms: number; detail?: unknown }> = [];

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  try {
    const data = await fn();
    const ms = Number((performance.now() - t0).toFixed(1));
    results.push({ name, ok: true, ms, detail: data });
    console.log(`✔ [${ms}ms] ${name}`, data !== undefined ? JSON.stringify(data) : "");
    return data;
  } catch (err) {
    const ms = Number((performance.now() - t0).toFixed(1));
    const msg = err instanceof Error ? err.message : String(err);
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
      ports: mockPorts,
      app: actor.app,
      openid: actor.openid,
      invocationSource: "mp_client",
      allowPlaintextPhoneLogin: true,
      adminJwtSecret: ADMIN_JWT_SECRET,
      bankCryptoSecret: BANK_CRYPTO_KEY,
      webhookSecrets: { kuaidi100Salt: KD_SALT },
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

async function triggerPaidMpOrder(
  buyer: { app: "mp-buyer"; openid: string },
  productId: string,
  receiverAddrId: string,
  tag: string,
) {
  const ord = await callMpAction(buyer, "buyer.createOrder", { productId, receiverAddrId, qty: 1 });
  assert(ord.ok && ord.data?.order?._id, `buyer.createOrder(${tag}) failed: ${JSON.stringify(ord)}`);
  const orderId = ord.data.order._id as string;
  const paid = (await dispatchCloudAction(
    { db: liveDb, ports: mockPorts, invocationSource: "internal", adminJwtSecret: ADMIN_JWT_SECRET },
    "webhook.wxpay",
    { orderId, wxTransactionId: `WX_EX_${RUN_TAG}_${tag}` },
  )) as { ok: boolean; data?: any; code?: string; message?: string };
  assert(paid.ok && paid.data?.packageId, `webhook.wxpay(${tag}) failed: ${JSON.stringify(paid)}`);
  return { orderId, packageId: paid.data.packageId as string };
}

try {
  console.log(`\n🧪 Starting 10-Scenario LIVE CloudBase Exception & After-Sales E2E (env=${ENV_ID}, run=${RUN_TAG})\n`);

  if (process.argv.includes("--clean")) {
    assertCleanAllowed(ENV_ID);
    await step("Setup 0 · Clean live test collections", async () => {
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

  let adminToken = "";
  const YARN_ID = `YRN-EX-${RUN_TAG}`;
  const PAT_ID = `pat_ex_${RUN_TAG}`;
  const SKU_ID = `TZ-EX-${RUN_TAG}`;
  const PROD_MTO = `prod_ex_mto_${RUN_TAG}`;
  const PROD_READY = `prod_ex_rdy_${RUN_TAG}`;

  const wLive = { app: "mp-weaver" as const, openid: `oid_ex_wl_${RUN_TAG}` };
  const wMp = { app: "mp-weaver" as const, openid: `oid_ex_wm_${RUN_TAG}` };
  const buyer = { app: "mp-buyer" as const, openid: `oid_ex_b_${RUN_TAG}` };
  let wLiveId = "";
  let wMpId = "";
  let buyerAddrId = "";

  await step("Setup 1 · Login + Master Data (MTO & Ready-Stock) + 2 Approved Weavers + Buyer", async () => {
    const lg = await callLiveCloud("admin.login", { passcode: PASSCODE, operatorId: `usr_admin_ex_${RUN_TAG}` });
    assert(lg.json.ok && lg.json.data?.token, `admin.login failed: ${JSON.stringify(lg.json)}`);
    adminToken = lg.json.data.token;

    assert(
      (
        await callLiveCloud(
          "admin.upsertYarn",
          {
            _id: YARN_ID,
            itemType: "yarn",
            name: "奶白4股棉",
            brand: "江浙沪线厂",
            supplierId: "SUP_JZH_MAIN",
            supplierSkuCode: `JZH-EX-${RUN_TAG}`,
            unitWeightG: 50,
            unitCostFen: 250,
            isBase12: true,
            isMaterialPack: false,
            status: "active",
          },
          adminToken,
        )
      ).json.ok,
      "upsertYarn failed",
    );
    assert(
      (
        await callLiveCloud(
          "admin.upsertPattern",
          {
            _id: PAT_ID,
            skuCode: SKU_ID,
            parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "R1: 6X", stitchCount: 6 }] }],
          },
          adminToken,
        )
      ).json.ok,
      "upsertPattern failed",
    );
    assert(
      (
        await callLiveCloud(
          "admin.upsertStyle",
          {
            _id: SKU_ID,
            skuCode: SKU_ID,
            name: `异常实测款-${RUN_TAG}`,
            riskClass: "core",
            patternId: PAT_ID,
            standardMin: 60,
            craftFeeFen: 2800,
            yarnPoolAccrualFen: 600,
            weaverShipShareFen: 300,
            yarnBom: [{ yarnCode: YARN_ID, netWeightG: 20 }],
            status: "active",
          },
          adminToken,
        )
      ).json.ok,
      "upsertStyle failed",
    );
    assert(
      (
        await callLiveCloud(
          "admin.upsertProduct",
          { _id: PROD_MTO, skuCode: SKU_ID, title: "定制异常测款", saleType: "made_to_order", priceFen: 5800, isOnSale: true },
          adminToken,
        )
      ).json.ok,
      "upsertProduct MTO failed",
    );
    assert(
      (
        await callLiveCloud(
          "admin.upsertProduct",
          { _id: PROD_READY, skuCode: SKU_ID, title: "现货异常测款", saleType: "ready_stock", priceFen: 5800, isOnSale: true },
          adminToken,
        )
      ).json.ok,
      "upsertProduct READY failed",
    );

    async function fastOnboard(actor: { app: "mp-weaver"; openid: string }, phone: string, name: string, pool: "live" | "mp", bagPrefix: string) {
      const u = await callMpAction(actor, "auth.login", { phone, nickname: name });
      assert(u.ok, `login ${name} failed`);
      const uid = u.data.user._id as string;
      assert((await callMpAction(actor, "weaver.funnelStep1", { province: "浙江省", city: "杭州市", quizCorrectCount: 8, portfolioPhotoFileIds: ["https://t/1.jpg", "https://t/2.jpg", "https://t/3.jpg"] })).ok, "f1");
      assert((await callLiveCloud("admin.funnelPassPortfolio", { userId: uid }, adminToken)).json.ok, "passPort");
      assert((await callMpAction(actor, "weaver.unlockExamSample", {})).ok, "unlock");
      assert((await callMpAction(actor, "weaver.submitTrialPhotos", { frontPhotoFileId: "https://t/f.jpg", sidePhotoFileId: "https://t/s.jpg" })).ok, "trial");
      assert((await callLiveCloud("admin.funnelPassTrialPhotos", { userId: uid }, adminToken)).json.ok, "passTrial");
      assert((await callMpAction(actor, "weaver.saveAddress", { contactName: name, contactPhone: phone, province: "浙江省", city: "杭州市", district: "余杭区", detail: "测试路10号", isDefault: true })).ok, "addr");
      assert((await callMpAction(actor, "weaver.scheduleSampleShipment", { mode: "self_dropoff", trackingNo: `ZT_SMP_${bagPrefix}` })).ok, "sample");
      const insp = await callLiveCloud("admin.funnelSampleInspect", { userId: uid, trackingNo: `ZT_SMP_${bagPrefix}`, passed: true, shippingModeConfirmed: "auto_pickup" }, adminToken);
      if (insp.json.data?.stage === "wait_capacity") {
        assert((await callLiveCloud("admin.funnelReleaseWaitCapacity", { userId: uid }, adminToken)).json.ok, "releaseCap");
      }
      assert((await callMpAction(actor, "weaver.signContract", { contractVersion: "v2026.12", dailyCapacityMin: 360 })).ok, "sign");
      assert((await callMpAction(actor, "weaver.saveBankCard", { realName: name, bankName: "招商银行杭州分行", bankCardNo: `62148311${RUN_TAG}${pool === "live" ? "01" : "02"}` })).ok, "bank");
      if (pool === "live") {
        assert((await callLiveCloud("admin.promoteWeaverPool", { userId: uid, pool: "live" }, adminToken)).json.ok, "promote");
      }
      const codes = Array.from({ length: 12 }, (_, i) => `BAG-${bagPrefix}-${RUN_TAG}-${i + 1}`);
      assert((await callLiveCloud("admin.generateBagStickers", { weaverId: uid, batchId: `B_${bagPrefix}_${RUN_TAG}`, codes }, adminToken)).json.ok, "stickers");
      assert((await callMpAction(actor, "weaver.setAcceptingOrders", { acceptingOrders: true })).ok, "acceptOn");
      return { uid, codes };
    }

    const r1 = await fastOnboard(wLive, `13611${RUN_TAG}`, "陈静姝", "live", "WL");
    const r2 = await fastOnboard(wMp, `13711${RUN_TAG}`, "林知夏", "mp", "WM");
    wLiveId = r1.uid;
    wMpId = r2.uid;

    assert((await callMpAction(buyer, "auth.login", { phone: `15811${RUN_TAG}`, nickname: "异常测买家" })).ok, "buyer login");
    const ba = await callMpAction(buyer, "buyer.saveAddress", {
      contactName: "顾清欢",
      contactPhone: `15811${RUN_TAG}`,
      province: "上海市",
      city: "上海市",
      district: "徐汇区",
      detail: "衡山路88号502室",
      isDefault: true,
    });
    assert(ba.ok, "buyer addr");
    buyerAddrId = ba.data._id as string;

    return { wLiveId, wMpId, buyerAddrId };
  });

  // =========================================================================
  // SCENARIO 1: Buyer Pre-Making Instant Refund (waiting_dispatch -> cancelled_full)
  // =========================================================================
  await step("Scenario 1 · Buyer Pre-Making Instant Refund (waiting_dispatch -> cancelled_full)", async () => {
    const { orderId, packageId } = await triggerPaidMpOrder(buyer, PROD_MTO, buyerAddrId, "S1");
    const ref = await callMpAction(buyer, "buyer.requestRefund", {
      orderId,
      trigger: "pre_make_instant",
      reason: "拍错颜色想秒退",
    });
    assert(ref.ok && ref.data?.status === "succeeded", `Instant refund failed: ${JSON.stringify(ref)}`);
    const pkg = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
    const ord = await liveDb.get<OrderDoc>(COLLECTIONS.ORDERS, orderId);
    assert(pkg?.status === "cancelled_full" && ord?.status === "refunded", `Unexpected post-refund state: pkg=${pkg?.status}, ord=${ord?.status}`);
    return { orderId, refundStatus: ref.data.status, pkgStatus: pkg.status, ordStatus: ord.status };
  });

  // =========================================================================
  // SCENARIO 2: QC Rejection -> Rework Jumps Back to Head of Queue (queueSeq=1)
  // =========================================================================
  await step("Scenario 2 · QC Reject -> Rework Jumps Back to queueSeq=1 (Head Pattern Immediately Unlocked)", async () => {
    const extA = `DY_S2A_${RUN_TAG}`;
    const extB = `DY_S2B_${RUN_TAG}`;
    const c = await callLiveCloud(
      "admin.commitDouyinCsv",
      {
        orderRows: [
          { externalOrderId: extA, skuCode: SKU_ID, qty: 1, paidFen: 5800, province: "浙江省", city: "宁波市", maskedName: "甲*", maskedPhone: "138****1001" },
          { externalOrderId: extB, skuCode: SKU_ID, qty: 1, paidFen: 5800, province: "江苏省", city: "苏州市", maskedName: "乙*", maskedPhone: "139****1002" },
        ],
        confirmZeroRefundsToday: true,
        dispatchableAtMs: Date.now() - 1000,
      },
      adminToken,
    );
    assert(c.json.ok && c.json.data.createdPackages === 2, `S2 commit failed: ${JSON.stringify(c.json)}`);
    assert((await callLiveCloud("cron.dispatchTick", {}, adminToken)).json.ok, "S2 dispatchTick");

    const offered = await liveDb.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: wLiveId, status: "offered" });
    const pkgA = offered.find((p) => p.externalOrderIds.includes(extA))!;
    const pkgB = offered.find((p) => p.externalOrderIds.includes(extB))!;
    assert(pkgA && pkgB, "Missing pkgA or pkgB");

    assert((await callMpAction(wLive, "weaver.respondOffer", { packageId: pkgA._id, decision: "accept" })).ok, "accept A");
    assert((await callMpAction(wLive, "weaver.respondOffer", { packageId: pkgB._id, decision: "accept" })).ok, "accept B");

    // Submit pkgA -> pkgB promotes to queueSeq=1
    const subA = await callMpAction(wLive, "weaver.submitFinishedWork", {
      packageId: pkgA._id,
      photoSlots: { frontOnScaleCard: "https://t/s2_f1.jpg", sidePlumpness: "https://t/s2_s1.jpg" },
      imageHashes: [`s2a_f_${RUN_TAG}`, `s2a_s_${RUN_TAG}`],
    });
    assert(subA.ok && subA.data.reviewId, `subA failed: ${JSON.stringify(subA)}`);
    const revAId = subA.data.reviewId as string;

    const pkgBMid = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgB._id);
    assert(pkgBMid?.queueSeq === 1, `Expected pkgB promoted to queueSeq=1, got ${pkgBMid?.queueSeq}`);

    // Escalate revA to needs_admin & reject via LIVE wxtz-api admin.arbitratePhotoReview(approve: false)!
    await liveDb.atomicUpdate<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, revAId, () => true, (r) => ({ ...r, slaDeadlineAt: Date.now() - 60_000 }));
    assert((await callLiveCloud("cron.fiveMinuteWatchdog", {}, adminToken)).json.ok, "S2 watchdog");

    const rej = await callLiveCloud("admin.arbitratePhotoReview", { reviewId: revAId, approve: false }, adminToken);
    assert(rej.json.ok && rej.json.data.reviewStatus === "rejected", `S2 reject failed: ${JSON.stringify(rej.json)}`);

    // Verify pkgA jumped back to queueSeq=1 & pkgB demoted to queueSeq=2!
    const pkgARework = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgA._id);
    const pkgBDemoted = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgB._id);
    assert(pkgARework?.status === "making" && pkgARework.queueSeq === 1 && pkgBDemoted?.queueSeq === 2, `Rework queue jump mismatch: A=${pkgARework?.status}/${pkgARework?.queueSeq}, B=${pkgBDemoted?.queueSeq}`);

    // Weaver immediately unlocks pkgA pattern & resubmits cleanly
    const patA = await callMpAction(wLive, "weaver.getHeadPattern", { packageId: pkgA._id });
    assert(patA.ok, `Rework pkgA pattern should unlock immediately: ${JSON.stringify(patA)}`);

    // Cleanly finish pkgA (approve + seal + ship + sign -> reuse later in Scenario 8 for Douyin return station!)
    const subA2 = await callMpAction(wLive, "weaver.submitFinishedWork", {
      packageId: pkgA._id,
      photoSlots: { frontOnScaleCard: "https://t/s2_f2.jpg", sidePlumpness: "https://t/s2_s2.jpg" },
      imageHashes: [`s2a2_f_${RUN_TAG}`, `s2a2_s_${RUN_TAG}`],
    });
    assert(subA2.ok && subA2.data.reviewId, "subA2 failed");
    await liveDb.atomicUpdate<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, subA2.data.reviewId, () => true, (r) => ({ ...r, slaDeadlineAt: Date.now() - 60_000 }));
    assert((await callLiveCloud("cron.fiveMinuteWatchdog", {}, adminToken)).json.ok, "S2 wd2");
    assert((await callLiveCloud("admin.arbitratePhotoReview", { reviewId: subA2.data.reviewId, approve: true }, adminToken)).json.ok, "S2 arb2");
    assert((await callMpAction(wLive, "weaver.sealAndSubmit", { packageId: pkgA._id, bagStickerCode: `BAG-WL-${RUN_TAG}-1`, sealedPhotoFileId: "https://t/seal_s2a.jpg" })).ok, "seal A");
    assert((await callLiveCloud("admin.importDouyinLogistics", { rows: [{ externalOrderId: extA, trackingNo: `ZT_S2A_${RUN_TAG}`, carrierCode: "zhongtong", pickedUpAtMs: Date.now() }] }, adminToken)).json.ok, "ship A");
    assert((await callLiveCloud("admin.importDouyinLogistics", { rows: [{ externalOrderId: extA, trackingNo: `ZT_S2A_${RUN_TAG}`, carrierCode: "zhongtong", signedAtMs: Date.now() }] }, adminToken)).json.ok, "sign A");

    return { pkgAId: pkgA._id, pkgBId: pkgB._id, extA, extB, jumpedBackToQueueSeq: pkgARework.queueSeq, demotedPkgBSeq: pkgBDemoted.queueSeq };
  });

  // Retrieve pkgA/pkgB/extA/extB from Scenario 2 result
  const s2 = results[results.length - 1]!.detail as { pkgAId: string; pkgBId: string; extA: string; extB: string };

  // =========================================================================
  // SCENARIO 3: Cancelled-in-Making -> WeaverStock Ready-Stock Reuse + 15m Stock Lock Expiry
  // =========================================================================
  await step("Scenario 3 · Cancelled-in-Making -> Ready-Stock Reuse (Skips Making) + 15m Stock Lock Expiry", async () => {
    // Cancel pkgB (currently in `making` on wLive!) via Douyin refund CSV -> registers 1 unit in weaverStock!
    const cancelRes = await callLiveCloud(
      "admin.commitDouyinCsv",
      {
        orderRows: [],
        refundRows: [{ externalOrderId: s2.extB, refundStatus: "refunded" }],
        dispatchableAtMs: Date.now(),
      },
      adminToken,
    );
    assert(cancelRes.json.ok && cancelRes.json.data.cancelledInMake === 1, `Expected cancelledInMake=1, got ${JSON.stringify(cancelRes.json)}`);

    const stocks = await liveDb.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { weaverId: wLiveId, skuCode: SKU_ID });
    assert(stocks.length === 1 && stocks[0]!.availableQty === 1, `Expected weaverStock availableQty=1, got ${JSON.stringify(stocks)}`);

    // Test 3A: MP ready_stock 15-min atomic reservation + expired lock release via live cron.fiveMinuteWatchdog!
    const rdyOrd = await callMpAction(buyer, "buyer.createOrder", { productId: PROD_READY, receiverAddrId: buyerAddrId, qty: 1 });
    assert(rdyOrd.ok && rdyOrd.data?.order?._id, `Ready stock order create failed: ${JSON.stringify(rdyOrd)}`);
    const stockLocked = await liveDb.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stocks[0]!._id);
    assert(stockLocked?.availableQty === 0 && stockLocked.reservedQty === 1 && stockLocked.reservations.length === 1, `Expected reservedQty=1, got ${JSON.stringify(stockLocked)}`);

    // Expire inline reservation on WeaverStockDoc -> live watchdog releases it back to availableQty=1!
    await liveDb.atomicUpdate<WeaverStockDoc>(
      COLLECTIONS.WEAVER_STOCK,
      stocks[0]!._id,
      () => true,
      (s) => ({
        ...s,
        reservations: s.reservations.map((r) => ({ ...r, expireAt: Date.now() - 60_000 })),
      }),
    );
    const wdLock = await callLiveCloud("cron.fiveMinuteWatchdog", {}, adminToken);
    assert(wdLock.json.ok && wdLock.json.data.stock?.releasedUnits >= 1, `Watchdog did not release expired stock lock: ${JSON.stringify(wdLock.json)}`);
    const stockRestored = await liveDb.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stocks[0]!._id);
    assert(stockRestored?.availableQty === 1 && stockRestored.reservedQty === 0, `Stock not restored after lock expiry: ${JSON.stringify(stockRestored)}`);

    // Test 3B: New Douyin order reuses wLive's ready stock -> offered -> accept jumps straight to `awaiting_seal`!
    const extReuse = `DY_S3R_${RUN_TAG}`;
    const cReuse = await callLiveCloud(
      "admin.commitDouyinCsv",
      {
        orderRows: [{ externalOrderId: extReuse, skuCode: SKU_ID, qty: 1, paidFen: 5800, province: "浙江省", city: "嘉兴市", maskedName: "丙*", maskedPhone: "136****1003" }],
        confirmZeroRefundsToday: true,
        dispatchableAtMs: Date.now() - 1000,
      },
      adminToken,
    );
    assert(cReuse.json.ok && cReuse.json.data.createdPackages === 1, "S3 commit failed");
    assert((await callLiveCloud("cron.dispatchTick", {}, adminToken)).json.ok, "S3 dispatchTick");

    const offered = await liveDb.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: wLiveId, status: "offered" });
    const reusePkg = offered.find((p) => p.externalOrderIds.includes(extReuse))!;
    assert(reusePkg && reusePkg.isReadyStockReuse === true, `Expected isReadyStockReuse=true, got ${JSON.stringify(reusePkg)}`);

    const accReuse = await callMpAction(wLive, "weaver.respondOffer", { packageId: reusePkg._id, decision: "accept" });
    assert(accReuse.ok && accReuse.data.status === "awaiting_seal", `Expected ready-stock accept -> awaiting_seal, got ${JSON.stringify(accReuse)}`);

    // Seal & ship reusePkg (we'll reuse it in Scenario 9 for Courier Loss!)
    assert((await callMpAction(wLive, "weaver.sealAndSubmit", { packageId: reusePkg._id, bagStickerCode: `BAG-WL-${RUN_TAG}-2`, sealedPhotoFileId: "https://t/seal_s3.jpg" })).ok, "seal reuse");
    assert((await callLiveCloud("admin.importDouyinLogistics", { rows: [{ externalOrderId: extReuse, trackingNo: `ZT_S3_${RUN_TAG}`, carrierCode: "zhongtong", pickedUpAtMs: Date.now() }] }, adminToken)).json.ok, "ship reuse");

    return {
      expiredLockReleased: true,
      reusePkgId: reusePkg._id,
      jumpedDirectlyToStatus: accReuse.data.status,
      remainingWeaverStock: (await liveDb.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stocks[0]!._id))?.availableQty,
    };
  });
  const s3 = results[results.length - 1]!.detail as { reusePkgId: string };

  // =========================================================================
  // SCENARIO 4: High-Credit Skip Review (`reviewMode=skip`) + Duplicate MD5 Photo Fraud Block on REAL pgdoc
  // =========================================================================
  await step("Scenario 4 · High-Credit Skip Review + Cross-Package Duplicate MD5 Fraud Block (Real pgdoc $in Query)", async () => {
    // Promote wLive to creditScore=125 -> qualifies for reviewMode="skip"
    await liveDb.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wLiveId, () => true, (u) => ({ ...u, creditScore: 125 }));

    const extSkip1 = `DY_S4_1_${RUN_TAG}`;
    const extSkip2 = `DY_S4_2_${RUN_TAG}`;
    assert(
      (
        await callLiveCloud(
          "admin.commitDouyinCsv",
          {
            orderRows: [
              { externalOrderId: extSkip1, skuCode: SKU_ID, qty: 1, paidFen: 5800, province: "浙江省", city: "温州市", maskedName: "丁*", maskedPhone: "135****1004" },
              { externalOrderId: extSkip2, skuCode: SKU_ID, qty: 1, paidFen: 5800, province: "浙江省", city: "金华市", maskedName: "戊*", maskedPhone: "135****1005" },
            ],
            confirmZeroRefundsToday: true,
            dispatchableAtMs: Date.now() - 1000,
          },
          adminToken,
        )
      ).json.ok,
      "S4 commit",
    );
    assert((await callLiveCloud("cron.dispatchTick", {}, adminToken)).json.ok, "S4 dispatch");

    const offered = await liveDb.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: wLiveId, status: "offered" });
    const p1 = offered.find((p) => p.externalOrderIds.includes(extSkip1))!;
    const p2 = offered.find((p) => p.externalOrderIds.includes(extSkip2))!;
    assert(p1?.reviewMode === "skip" && p2?.reviewMode === "skip", `Expected reviewMode=skip, got ${p1?.reviewMode}/${p2?.reviewMode}`);

    assert((await callMpAction(wLive, "weaver.respondOffer", { packageId: p1._id, decision: "accept" })).ok, "acc p1");
    assert((await callMpAction(wLive, "weaver.respondOffer", { packageId: p2._id, decision: "accept" })).ok, "acc p2");

    // p1: 1-step skip review directly to ready_to_ship, archiving PhotoReviewDoc with imageHashes!
    const dupHashes = [`md5_dup_front_${RUN_TAG}`, `md5_dup_side_${RUN_TAG}`];
    const sub1 = await callMpAction(wLive, "weaver.submitFinishedWork", {
      packageId: p1._id,
      photoSlots: { frontOnScaleCard: "https://t/skip1_f.jpg", sidePlumpness: "https://t/skip1_s.jpg" },
      imageHashes: dupHashes,
      bagStickerCode: `BAG-WL-${RUN_TAG}-3`,
      sealedPhotoFileId: "https://t/skip1_seal.jpg",
    });
    assert(sub1.ok && sub1.data.nextStatus === "ready_to_ship", `Skip review 1-step failed: ${JSON.stringify(sub1)}`);

    // p2: reusing SAME imageHashes MUST trigger duplicateFlagged=true & escalate to photo_review (needs_admin), BLOCKING skip!
    const sub2 = await callMpAction(wLive, "weaver.submitFinishedWork", {
      packageId: p2._id,
      photoSlots: { frontOnScaleCard: "https://t/skip2_f.jpg", sidePlumpness: "https://t/skip2_s.jpg" },
      imageHashes: dupHashes,
      bagStickerCode: `BAG-WL-${RUN_TAG}-4`,
      sealedPhotoFileId: "https://t/skip2_seal.jpg",
    });
    assert(sub2.ok && sub2.data.nextStatus === "photo_review" && sub2.data.duplicateFlagged === true, `Duplicate MD5 fraud was NOT intercepted on pgdoc: ${JSON.stringify(sub2)}`);
    const dupRev = await liveDb.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, sub2.data.reviewId);
    assert(dupRev?.status === "needs_admin" && dupRev.duplicateFlag === true, `Expected dup review needs_admin, got ${JSON.stringify(dupRev)}`);

    // Resolve p2 cleanly so it doesn't stay hanging
    assert((await callLiveCloud("admin.arbitratePhotoReview", { reviewId: dupRev._id, approve: true }, adminToken)).json.ok, "arb p2");
    assert((await callMpAction(wLive, "weaver.sealAndSubmit", { packageId: p2._id, bagStickerCode: `BAG-WL-${RUN_TAG}-4`, sealedPhotoFileId: "https://t/skip2_seal.jpg" })).ok, "seal p2");
    assert((await callLiveCloud("admin.importDouyinLogistics", { rows: [{ externalOrderId: extSkip1, trackingNo: `ZT_S4_1_${RUN_TAG}`, carrierCode: "zhongtong", pickedUpAtMs: Date.now() }, { externalOrderId: extSkip2, trackingNo: `ZT_S4_2_${RUN_TAG}`, carrierCode: "zhongtong", pickedUpAtMs: Date.now() }] }, adminToken)).json.ok, "ship p1/p2");

    return { skip1Status: sub1.data.nextStatus, dup2Intercepted: true, dup2ReviewStatus: dupRev.status };
  });

  // =========================================================================
  // SCENARIO 5: Voluntary Release + 24h+6h Awake Stall Reclaim via Live Watchdog
  // =========================================================================
  await step("Scenario 5 · Voluntary Order Release + 24h+6h Stall Prompt & Auto-Reclaim (Live Watchdog)", async () => {
    const extStall = `DY_S5_${RUN_TAG}`;
    assert(
      (
        await callLiveCloud(
          "admin.commitDouyinCsv",
          {
            orderRows: [{ externalOrderId: extStall, skuCode: SKU_ID, qty: 1, paidFen: 5800, province: "浙江省", city: "湖州市", maskedName: "己*", maskedPhone: "135****1006" }],
            confirmZeroRefundsToday: true,
            dispatchableAtMs: Date.now() - 1000,
          },
          adminToken,
        )
      ).json.ok,
      "S5 commit",
    );
    assert((await callLiveCloud("cron.dispatchTick", {}, adminToken)).json.ok, "S5 dispatch 1");
    const off1 = await liveDb.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: wLiveId, status: "offered" });
    const stallPkg = off1.find((p) => p.externalOrderIds.includes(extStall))!;
    assert(stallPkg, "S5 offered pkg missing");

    assert((await callMpAction(wLive, "weaver.respondOffer", { packageId: stallPkg._id, decision: "accept" })).ok, "S5 acc 1");

    // 5A: Voluntary release returns package to waiting_dispatch
    const rel = await callMpAction(wLive, "weaver.releaseOrder", { packageId: stallPkg._id });
    assert(rel.ok, `releaseOrder failed: ${JSON.stringify(rel)}`);
    const afterRel = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, stallPkg._id);
    assert(afterRel?.status === "waiting_dispatch" && !afterRel.assignedWeaverId, `Expected waiting_dispatch after release, got ${afterRel?.status}`);

    // 5B: Re-dispatch -> accept -> backdate lastProgressAt > 25h -> live watchdog prompts stall -> backdate stallPromptedAt > 18h -> live watchdog reclaims!
    assert((await callLiveCloud("cron.dispatchTick", {}, adminToken)).json.ok, "S5 dispatch 2");
    assert((await callMpAction(wLive, "weaver.respondOffer", { packageId: stallPkg._id, decision: "accept" })).ok, "S5 acc 2");

    await liveDb.atomicUpdate<OrderPackageDoc>(
      COLLECTIONS.ORDER_PACKAGES,
      stallPkg._id,
      () => true,
      (p) => ({ ...p, acceptedAt: Date.now() - 26 * HOUR_MS, lastProgressAt: Date.now() - 26 * HOUR_MS }),
    );
    const wdPrompt = await callLiveCloud("cron.fiveMinuteWatchdog", {}, adminToken);
    assert(wdPrompt.json.ok && wdPrompt.json.data.offers?.promptedStalls >= 1, `Expected stall prompt: ${JSON.stringify(wdPrompt.json)}`);
    const promptedDoc = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, stallPkg._id);
    assert(Boolean(promptedDoc?.stallPromptedAt), "stallPromptedAt not set");

    // Backdate stallPromptedAt by 18h (guarantees >6h awake time regardless of CST sleep hours 22:00-08:00!)
    await liveDb.atomicUpdate<OrderPackageDoc>(
      COLLECTIONS.ORDER_PACKAGES,
      stallPkg._id,
      () => true,
      (p) => ({ ...p, stallPromptedAt: Date.now() - 18 * HOUR_MS }),
    );
    const wdReclaim = await callLiveCloud("cron.fiveMinuteWatchdog", {}, adminToken);
    assert(wdReclaim.json.ok && wdReclaim.json.data.offers?.reclaimedStalls >= 1, `Expected stall reclaim: ${JSON.stringify(wdReclaim.json)}`);
    const reclaimedDoc = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, stallPkg._id);
    assert(reclaimedDoc?.status === "waiting_dispatch" && !reclaimedDoc.assignedWeaverId, `Expected waiting_dispatch after stall reclaim, got ${reclaimedDoc?.status}`);

    // Cancel reclaimed test package so it doesn't interfere with later MP dispatches
    assert((await callLiveCloud("admin.commitDouyinCsv", { orderRows: [], refundRows: [{ externalOrderId: extStall, refundStatus: "refunded" }], dispatchableAtMs: Date.now() }, adminToken)).json.ok, "cancel S5");

    return {
      voluntaryReleaseOk: true,
      promptedStalls: wdPrompt.json.data.offers.promptedStalls,
      reclaimedStalls: wdReclaim.json.data.offers.reclaimedStalls,
    };
  });

  // =========================================================================
  // SCENARIO 6: 3x Live Public /webhook/kuaidi100 pickup_failed -> manual_hold -> admin.reassignManualHold
  // =========================================================================
  await step("Scenario 6 · 3x Public /webhook/kuaidi100 pickup_failed -> manual_hold -> Live admin.reassignManualHold", async () => {
    // Give wMp creditScore=125 for quick 1-step skip seal
    await liveDb.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wMpId, () => true, (u) => ({ ...u, creditScore: 125 }));
    const { packageId: holdPkgId } = await triggerPaidMpOrder(buyer, PROD_MTO, buyerAddrId, "S6");
    assert((await callLiveCloud("cron.dispatchTick", {}, adminToken)).json.ok, "S6 dispatch");
    assert((await callMpAction(wMp, "weaver.respondOffer", { packageId: holdPkgId, decision: "accept" })).ok, "S6 acc");

    const oldBagCode = `BAG-WM-${RUN_TAG}-1`;
    const sub = await callMpAction(wMp, "weaver.submitFinishedWork", {
      packageId: holdPkgId,
      photoSlots: { frontOnScaleCard: "https://t/s6_f.jpg", sidePlumpness: "https://t/s6_s.jpg" },
      imageHashes: [`s6_f_${RUN_TAG}`, `s6_s_${RUN_TAG}`],
      bagStickerCode: oldBagCode,
      sealedPhotoFileId: "https://t/s6_seal.jpg",
    });
    assert(sub.ok && sub.data.nextStatus === "ready_to_ship", `S6 submit failed: ${JSON.stringify(sub)}`);

    // Fire up to 3 consecutive pickup_failed ("11") webhooks via REAL PUBLIC HTTPS Gateway!
    // Each retryable fail triggers live wxtz-api to call REAL Kuaidi100 bOrder (updating shipment.kuaidi100TaskId).
    // Once total failures (webhook pickup_failed + any gateway timeout on retry) reach 3 (>2), package escalates to manual_hold!
    const retryTaskIds: string[] = [];
    let webhooksSent = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const curPkg = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, holdPkgId);
      if (curPkg?.status === "manual_hold") break;
      const curShip = await liveDb.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(holdPkgId));
      assert(curShip?.kuaidi100TaskId, `Missing kuaidi100TaskId before fail #${attempt}: ${JSON.stringify(curShip)}`);
      retryTaskIds.push(curShip.kuaidi100TaskId!);
      const r = await postLiveKuaidi100Webhook({ taskId: curShip.kuaidi100TaskId!, orderId: holdPkgId, status: "11" });
      assert(r.body.result === true, `pickup_failed #${attempt} failed: ${JSON.stringify(r)}`);
      webhooksSent++;
    }
    const pAfterFails = await liveDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, holdPkgId);
    const shipAfterFails = await liveDb.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(holdPkgId));
    assert(
      pAfterFails?.status === "manual_hold" && shipAfterFails?.status === "cancelled" && (shipAfterFails?.pickupRetryCount ?? 0) >= 3,
      `Expected manual_hold after 3 failures, got pkg=${pAfterFails?.status}, ship=${shipAfterFails?.status}, retries=${shipAfterFails?.pickupRetryCount}`,
    );

    // Verify live admin.overview surfaces holdPkgId under manualHoldPackages!
    const ovHold = await callLiveCloud("admin.overview", {}, adminToken);
    assert(ovHold.json.ok && ovHold.json.data.manualHoldPackages?.some((p: any) => p._id === holdPkgId), "manualHoldPackages missing holdPkgId");

    // Reassign via Live wxtz-api admin.reassignManualHold -> reassign to wLive!
    const reass = await callLiveCloud("admin.reassignManualHold", { packageId: holdPkgId, targetWeaverId: wLiveId }, adminToken);
    assert(reass.json.ok && reass.json.data.package?.status === "offered" && reass.json.data.package?.assignedWeaverId === wLiveId, `reassignManualHold failed: ${JSON.stringify(reass.json)}`);

    // Verify old bag sticker was cleanly voided!
    const oldStk = await liveDb.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(oldBagCode));
    assert(oldStk?.status === "void", `Expected old bag sticker voided, got ${JSON.stringify(oldStk)}`);

    return { holdPkgId, webhooksSent, totalFailureCount: shipAfterFails.pickupRetryCount, retryTaskIds, reassignedTo: wLiveId, oldStickerStatus: oldStk.status };
  });

  // =========================================================================
  // SCENARIO 7: Quality-Defect Refund Within 7d (Buyer Refunded, No Clawback, Credit Deducted)
  // =========================================================================
  await step("Scenario 7 · Quality-Defect Refund Within 7d (Buyer Refunded, No Clawback, Credit Deducted)", async () => {
    const { orderId: qOrdId, packageId: qPkgId } = await triggerPaidMpOrder(buyer, PROD_MTO, buyerAddrId, "S7");
    assert((await callLiveCloud("cron.dispatchTick", {}, adminToken)).json.ok, "S7 dispatch");
    assert((await callMpAction(wMp, "weaver.respondOffer", { packageId: qPkgId, decision: "accept" })).ok, "S7 acc");
    assert(
      (
        await callMpAction(wMp, "weaver.submitFinishedWork", {
          packageId: qPkgId,
          photoSlots: { frontOnScaleCard: "https://t/s7_f.jpg", sidePlumpness: "https://t/s7_s.jpg" },
          imageHashes: [`s7_f_${RUN_TAG}`, `s7_s_${RUN_TAG}`],
          bagStickerCode: `BAG-WM-${RUN_TAG}-2`,
          sealedPhotoFileId: "https://t/s7_seal.jpg",
        })
      ).ok,
      "S7 submit",
    );
    const ship7 = await liveDb.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(qPkgId));
    assert((await postLiveKuaidi100Webhook({ taskId: ship7!.kuaidi100TaskId!, orderId: qPkgId, status: "10", kuaidinum: `ZT_S7_${RUN_TAG}`, kuaidicom: "zhongtong", freight: "6.00" })).body.result === true, "S7 picked");
    assert((await postLiveKuaidi100Webhook({ taskId: ship7!.kuaidi100TaskId!, orderId: qPkgId, status: "13", kuaidinum: `ZT_S7_${RUN_TAG}`, kuaidicom: "zhongtong" })).body.result === true, "S7 signed");

    const userBefore = await liveDb.get<UserDoc>(COLLECTIONS.USERS, wMpId);
    const accBefore = await liveDb.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wMpId));

    // Buyer requests quality_defect refund within 7-day window (pkg.status === "signed") -> Live Admin approves!
    const qRef = await callMpAction(buyer, "buyer.requestRefund", {
      orderId: qOrdId,
      trigger: "quality_defect",
      reason: "线头松动申请质量问题退款",
    });
    assert(qRef.ok && qRef.data?._id, `S7 requestRefund failed: ${JSON.stringify(qRef)}`);

    // Verify visible in live admin.overview.pendingRefunds
    const ovRef = await callLiveCloud("admin.overview", {}, adminToken);
    assert(ovRef.json.ok && ovRef.json.data.pendingRefunds?.some((r: any) => r._id === qRef.data._id), "pendingRefunds missing S7 refund");

    const resRef = await callLiveCloud("admin.resolveRefund", { refundId: qRef.data._id, approve: true }, adminToken);
    assert(resRef.json.ok && resRef.json.data.status === "succeeded", `S7 resolveRefund failed: ${JSON.stringify(resRef.json)}`);

    // Verify buyer refunded, NO clawback on weaver balance (payable stays 0, never negative), and creditScore deducted!
    const userAfter = await liveDb.get<UserDoc>(COLLECTIONS.USERS, wMpId);
    const accAfter = await liveDb.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wMpId));
    assert((accAfter?.payableBalanceFen ?? 0) === (accBefore?.payableBalanceFen ?? 0), `Unexpected clawback: before=${accBefore?.payableBalanceFen} after=${accAfter?.payableBalanceFen}`);
    assert((userAfter?.creditScore ?? 0) < (userBefore?.creditScore ?? 0), `Expected creditScore deducted on quality_defect: before=${userBefore?.creditScore} after=${userAfter?.creditScore}`);

    return {
      refundId: qRef.data._id,
      refundStatus: resRef.json.data.status,
      weaverPayableUnchangedFen: accAfter?.payableBalanceFen ?? 0,
      creditBefore: userBefore!.creditScore,
      creditAfter: userAfter!.creditScore,
    };
  });

  // =========================================================================
  // SCENARIO 8: Douyin 7-Day Return-to-Platform-Station Two-Stage Payout (Advance + Resale Balance)
  // =========================================================================
  await step("Scenario 8 · Douyin 7-Day Return Station Two-Stage Payout (Advance -> Resale Balance)", async () => {
    const accBefore = await liveDb.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wLiveId));
    const ret = await callLiveCloud(
      "admin.recordDouyinReturnAtStation",
      { packageId: s2.pkgAId, advanceRatioBp: 5000, reason: "抖店7天无理由退回杭州平台站点" },
      adminToken,
    );
    assert(ret.json.ok && ret.json.data.advanceFen === 1400 && ret.json.data.remainingBalanceFen === 1400, `recordDouyinReturnAtStation unexpected: ${JSON.stringify(ret.json)}`);
    const returnRefundId = ret.json.data.refund._id as string;

    // Verify visible in live admin.overview.returnStationItems
    const ov = await callLiveCloud("admin.overview", {}, adminToken);
    assert(ov.json.ok && ov.json.data.returnStationItems?.some((r: any) => r._id === returnRefundId), "returnStationItems missing returnRefundId");

    // Resale at station -> pays remaining 1400 fen balance to weaver!
    const resale = await callLiveCloud(
      "admin.completeReturnStationResale",
      { refundId: returnRefundId, resaleOrderId: `DY_RESALE_${RUN_TAG}`, resalePriceFen: 5800 },
      adminToken,
    );
    assert(resale.json.ok && resale.json.data.paidBalanceFen === 1400, `completeReturnStationResale failed: ${JSON.stringify(resale.json)}`);

    const accAfter = await liveDb.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wLiveId));
    assert(accAfter!.payableBalanceFen - (accBefore?.payableBalanceFen ?? 0) === 2800, `Expected +2800 total (1400+1400), got delta=${accAfter!.payableBalanceFen - (accBefore?.payableBalanceFen ?? 0)}`);

    return { returnRefundId, advanceFen: ret.json.data.advanceFen, resaleBalanceFen: resale.json.data.paidBalanceFen };
  });

  // =========================================================================
  // SCENARIO 9: Courier Loss -> Full Weaver Compensation First + Courier Claim Recovery
  // =========================================================================
  await step("Scenario 9 · Courier Logistics Loss (Weaver Paid Full First -> Courier Claim Recovery)", async () => {
    const accBefore = await liveDb.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wLiveId));
    const loss = await callLiveCloud(
      "admin.recordPackageLogisticsLoss",
      { packageId: s3.reusePkgId, buyerRefundFen: 5800, reason: "中通中转站丢件核实" },
      adminToken,
    );
    assert(loss.json.ok && loss.json.data._id, `recordPackageLogisticsLoss failed: ${JSON.stringify(loss.json)}`);
    const lossRefundId = loss.json.data._id as string;

    const accMid = await liveDb.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wLiveId));
    assert(accMid!.payableBalanceFen - accBefore!.payableBalanceFen === 2800, `Weaver did not receive full 2800 fen loss comp!`);

    const ov = await callLiveCloud("admin.overview", {}, adminToken);
    assert(ov.json.ok && ov.json.data.pendingCourierClaims?.some((r: any) => r._id === lossRefundId), "pendingCourierClaims missing lossRefundId");

    const rec = await callLiveCloud(
      "admin.recordCourierClaimRecovery",
      { refundId: lossRefundId, claimedFen: 5000, claimRefNo: `ZTO_CLAIM_${RUN_TAG}` },
      adminToken,
    );
    assert(rec.json.ok && rec.json.data.courierClaimStatus === "claimed", `recordCourierClaimRecovery failed: ${JSON.stringify(rec.json)}`);

    return { lossRefundId, weaverCompFen: 2800, courierClaimedFen: 5000, claimStatus: rec.json.data.courierClaimStatus };
  });

  // =========================================================================
  // SCENARIO 10: Tickets + Restock Watch + Zero-Deposit Exit (Blocked -> Cleared) + Final 0-Fen Ledger Audit
  // =========================================================================
  await step("Scenario 10 · Tickets + Restock Watch + Zero-Deposit Weaver Exit + Final 0-Fen Ledger Audit", async () => {
    // 10A: Restock watch idempotency
    const rs1 = await callMpAction(buyer, "buyer.subscribeRestock", { productId: PROD_MTO });
    const rs2 = await callMpAction(buyer, "buyer.subscribeRestock", { productId: PROD_MTO });
    assert(rs1.ok && rs2.ok && rs1.data._id === rs2.data._id, "Restock watch not idempotent");

    // 10B: Cross-MP tickets + Live Admin list & resolve
    const bt = await callMpAction(buyer, "buyer.submitTicket", { type: "after_sale", content: "咨询礼盒包装尺寸" });
    const wt = await callMpAction(wMp, "weaver.submitTicket", { type: "pattern_bug", content: "第1行建议补充起针图示" });
    assert(bt.ok && wt.ok, "Ticket submit failed");
    const tList = await callLiveCloud("admin.listTickets", { status: "open" }, adminToken);
    assert(tList.json.ok && tList.json.data.length === 2, `Expected 2 open tickets, got ${JSON.stringify(tList.json)}`);
    assert((await callLiveCloud("admin.resolveTicket", { ticketId: bt.data._id, reply: "标准礼盒12x12厘米", nextStatus: "resolved" }, adminToken)).json.ok, "resolve bt");
    assert((await callLiveCloud("admin.resolveTicket", { ticketId: wt.data._id, reply: "已补充图文说明", nextStatus: "resolved" }, adminToken)).json.ok, "resolve wt");

    // 10C: Give wMp one clean signed MP order so premature exit is BLOCKED while <7d unsettled -> settle & payout -> clean exit!
    await liveDb.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wMpId, () => true, (u) => ({ ...u, creditScore: 125 }));
    const { packageId: exitPkgId } = await triggerPaidMpOrder(buyer, PROD_MTO, buyerAddrId, "S10");
    assert((await callLiveCloud("cron.dispatchTick", {}, adminToken)).json.ok, "S10 dispatch");
    assert((await callMpAction(wMp, "weaver.respondOffer", { packageId: exitPkgId, decision: "accept" })).ok, "S10 acc");
    assert(
      (
        await callMpAction(wMp, "weaver.submitFinishedWork", {
          packageId: exitPkgId,
          photoSlots: { frontOnScaleCard: "https://t/s10_f.jpg", sidePlumpness: "https://t/s10_s.jpg" },
          imageHashes: [`s10_f_${RUN_TAG}`, `s10_s_${RUN_TAG}`],
          bagStickerCode: `BAG-WM-${RUN_TAG}-3`,
          sealedPhotoFileId: "https://t/s10_seal.jpg",
        })
      ).ok,
      "S10 submit",
    );
    const ship10 = await liveDb.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(exitPkgId));
    assert((await postLiveKuaidi100Webhook({ taskId: ship10!.kuaidi100TaskId!, orderId: exitPkgId, status: "10", kuaidinum: `ZT_S10_${RUN_TAG}`, kuaidicom: "zhongtong", freight: "6.00" })).body.result === true, "S10 picked");
    assert((await postLiveKuaidi100Webhook({ taskId: ship10!.kuaidi100TaskId!, orderId: exitPkgId, status: "13", kuaidinum: `ZT_S10_${RUN_TAG}`, kuaidicom: "zhongtong" })).body.result === true, "S10 signed");

    assert((await callMpAction(wMp, "weaver.setAcceptingOrders", { acceptingOrders: false })).ok, "wMp pause");
    const blockedExit = await callMpAction(wMp, "weaver.requestExit", {});
    assert(!blockedExit.ok && blockedExit.code === "VALIDATION_ERROR", `Expected premature exit blocked while <7d signed, got ${JSON.stringify(blockedExit)}`);

    // Mature 7d -> settle -> pay out ALL weavers via Live wxtz-api bank payout batch -> confirm paid!
    await liveDb.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, exitPkgId, () => true, (p) => ({ ...p, settleEligibleAt: Date.now() - 60_000 }));
    assert((await callLiveCloud("cron.dailySettleAndReconcile", {}, adminToken)).json.ok, "S10 settle");

    const bankExp = await callLiveCloud("admin.exportBankPayoutCsv", {}, adminToken);
    assert(bankExp.json.ok && bankExp.json.data.payeeCount >= 2, `exportBankPayoutCsv failed: ${JSON.stringify(bankExp.json)}`);
    const bankPaid = await callLiveCloud("admin.confirmBankPayoutPaid", { batchId: bankExp.json.data.batchId }, adminToken);
    assert(bankPaid.json.ok && bankPaid.json.data.paidPayees >= 2, `confirmBankPayoutPaid failed: ${JSON.stringify(bankPaid.json)}`);

    // Now wMp exits cleanly with refundedFen=0!
    const okExit = await callMpAction(wMp, "weaver.requestExit", {});
    assert(okExit.ok && okExit.data.refundedFen === 0, `Expected clean zero-deposit exit, got ${JSON.stringify(okExit)}`);
    const fAfter = await liveDb.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(wMpId));
    assert(fAfter?.depositStatus === "abolished" && Boolean(fAfter.exitedAt), "Exit funnel state missing");

    // Ultimate 0-Fen Double-Entry Ledger Reconciliation across EVERY weaver & EVERY exception entry on real pgdoc!
    const finalRec = await callLiveCloud("cron.dailySettleAndReconcile", {}, adminToken);
    assert(finalRec.json.ok && finalRec.json.data.mismatches.length === 0, `FINAL LEDGER MISMATCH: ${JSON.stringify(finalRec.json)}`);

    return {
      restockWatchIdempotent: true,
      ticketsResolved: 2,
      prematureExitBlocked: true,
      cleanExitRefundedFen: okExit.data.refundedFen,
      finalReconciledWeavers: finalRec.json.data.reconciledWeavers,
      finalLedgerMismatches: finalRec.json.data.mismatches.length,
    };
  });

  console.log(`\n✅ ALL 10 LIVE CLOUDBASE EXCEPTION & AFTER-SALES SCENARIOS PASSED (${results.length}/${results.length} steps)!\n`);
  process.exit(0);
} catch (err) {
  console.error(`\n❌ EXCEPTION E2E FAILED:`, err instanceof Error ? err.message : String(err));
  process.exit(1);
}
