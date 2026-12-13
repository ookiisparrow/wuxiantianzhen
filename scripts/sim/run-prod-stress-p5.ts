#!/usr/bin/env node
/**
 * Production Stress Suite P5:
 * 50-Weaver / 150-Order Full Direct RPC 1-Stage Pipelined Dispatch Wave + 20-Round Endurance Soak.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { formatWeaverShortCode, nextNonFourShortSeq } from "@wxtz/shared";
import { median, runBounded, sampleProcessRssKb, sleep, waitForCondition } from "./_lib/cloudSim.ts";
import {
  SIM_STYLES,
  makeOrderId,
  makeTwinAddress,
  makeTwinAftersale,
  makeTwinOrder,
  makeTwinProduct,
  yesterdayDaytimeCstMs,
  type SimWeaverSpec,
} from "./_lib/twinFixtures.ts";
import { bootstrapTwinStack } from "./_lib/twinStack.ts";

const TWIN_PORT = Number(process.env.WXTZ_P5_TWIN_PORT || 3915);
const CLOUD_PORT = Number(process.env.WXTZ_P5_CLOUD_PORT || 3919);
const WORKSTATION_PORT = Number(process.env.WXTZ_P5_WS_PORT || 3911);
const LATENCY_PROFILE: "zero" | "realistic" = (process.env.WXTZ_P5_LATENCY_PROFILE ?? "realistic").trim().toLowerCase() === "zero" ? "zero" : "realistic";

const WEAVER_COUNT = 50;
const ORDERS_PER_WEAVER = 3;
const TOTAL_ORDERS = WEAVER_COUNT * ORDERS_PER_WEAVER;
const SOAK_ROUNDS = 20;
const CAPTCHA_ROUND = 7;
const CSRF_ROUND = 14;
const ACTIVE_DELTA_ROUNDS = new Set([2, 4, 6, 9, 11, 13, 16, 18]);
const FRONTIER_PUSH_ROUNDS = new Set([5, 10, 15, 20]);
const SASA = SIM_STYLES[0];
const BUYER_CITIES = [
  { province: "浙江省", city: "杭州市" },
  { province: "浙江省", city: "宁波市" },
  { province: "江苏省", city: "苏州市" },
] as const;
const WEAVER_LOCS = [
  { province: "浙江省", city: "嘉兴市", district: "南湖区", street: "凌公塘路" },
  { province: "浙江省", city: "杭州市", district: "拱墅区", street: "湖墅南路" },
  { province: "江苏省", city: "苏州市", district: "吴中区", street: "东吴北路" },
  { province: "江苏省", city: "无锡市", district: "滨湖区", street: "太湖大道" },
  { province: "浙江省", city: "宁波市", district: "鄞州区", street: "天童南路" },
] as const;
const SURNAMES = ["陈", "林", "周", "许", "何", "沈", "顾", "陆", "唐", "宋"] as const;
const GIVEN_NAMES = ["清织", "婉织", "晴织", "宁织", "柔织"] as const;

type SeedOrder = { seq: number; externalOrderId: string; province: string; city: string; buyerName: string; buyerPhone: string };
type FulfillmentCard = { found: boolean; packageId?: string; packageStatus?: string; weaverNo?: string; trackingNo?: string };
type DispatchQueueGroup = { weaverId: string; weaverNo: string; unscheduledPackageCount: number; riskLevel?: string; blockedReason?: string };
type DispatchWaveApiData = { dispatchedWeavers: number; capturedWaybills: number; blockedExceptions: number };

function buildStressWeavers(): SimWeaverSpec[] {
  let nextSeq = 301;
  return Array.from({ length: WEAVER_COUNT }, (_, i) => {
    const idx1 = i + 1, pad2 = String(idx1).padStart(2, "0"), seq = nextNonFourShortSeq(nextSeq);
    nextSeq = seq + 1;
    const weaverNo = formatWeaverShortCode("ZJ", 26, seq);
    const realName = `${SURNAMES[i % SURNAMES.length]!}${GIVEN_NAMES[Math.floor(i / SURNAMES.length) % GIVEN_NAMES.length]!}`;
    const loc = WEAVER_LOCS[i % WEAVER_LOCS.length]!;
    return {
      userId: `usr_p5_w${pad2}`, weaverNo, realName, phone: `1383300${String(1000 + idx1)}`, openid: `oid_p5_w${pad2}`,
      province: loc.province, city: loc.city, district: loc.district, detail: `${loc.street} ${300 + idx1} 号`,
      alias: `D1-${weaverNo}-${realName}`, addressId: `addr_p5_${300 + idx1}`, bagCodes: [],
    };
  });
}

function buildSeedOrders(): SeedOrder[] {
  return Array.from({ length: TOTAL_ORDERS }, (_, i) => {
    const seq = i + 1, loc = BUYER_CITIES[i % BUYER_CITIES.length]!;
    return { seq, externalOrderId: makeOrderId(5, seq), province: loc.province, city: loc.city, buyerName: `买家P5_${String(seq).padStart(3, "0")}`, buyerPhone: `139****${String(1000 + seq)}` };
  });
}

const toTwinOrder = (o: SeedOrder, orderStatus = 2) =>
  makeTwinOrder({ orderId: o.externalOrderId, skuCode: SASA.skuCode, productId: SASA.productId, productName: SASA.name, paidFen: SASA.priceFen, province: o.province, city: o.city, buyerName: o.buyerName, buyerPhone: o.buyerPhone, orderStatus, createdAgoSec: 3600 - o.seq * 10 });

async function main(): Promise<void> {
  process.env.WXTZ_OUTBOUND_MAX_PER_10S ??= "120";
  process.env.WXTZ_OUTBOUND_MAX_PER_60S ??= "600";
  process.env.WXTZ_OUTBOUND_MAX_HEAVY_60S ??= "120";
  const suiteStartedAt = performance.now();
  const weavers = buildStressWeavers();
  const seedOrders = buildSeedOrders();
  const weaverByNo = new Map(weavers.map((w) => [w.weaverNo, w]));

  const stack = await bootstrapTwinStack({
    tag: "prod-stress-p5",
    twinPort: TWIN_PORT,
    cloudPort: CLOUD_PORT,
    workstationPort: WORKSTATION_PORT,
    egoSpaceName: "wxtz-prod-stress-p5",
    egoSessionId: "wxtz-prod-stress-p5",
    adminPasscode: "wxtz-prod-stress-p5-passcode-2026",
    operatorId: "usr_admin_prod_p5",
    twinOptions: { latencyProfile: LATENCY_PROFILE, strictCsrfValidation: true },
    useCloudProxy: false,
    startWorkstation: false,
    workstationConfigOverrides: { enableFrontierPush: false },
  });

  const { cloudInvoke, cloudDevCron, cleanupCloudOrders, wsApi, wsStatus, chaosReset, chaosSeed, chaosConfig, chaosCaptchaSolve, chaosWsPush, chaosState, runScenario, wsWalPath } = stack;

  try {
    const existingWeavers = (await cloudInvoke<{ items?: Array<{ _id?: string; userId?: string }> }>("admin.listWeavers", { page: 1, pageSize: 100 })).items ?? [];
    const existingIds = [...new Set(["usr_w_live_01", "usr_w_mp_02", "usr_e2e_weaver_zj01", ...existingWeavers.map((w) => w.userId ?? w._id).filter((id): id is string => Boolean(id))])];
    await Promise.all([
      ...existingIds.map((userId) => cloudInvoke("admin.manageWeaverStatus", { userId, acceptingOrders: false }).catch(() => {})),
      cloudInvoke("admin.bindStyleDoudianProduct", { skuCode: SASA.skuCode, doudianProductId: SASA.productId, autoSyncDoudianStock: true }),
    ]);

    let preWaveGroups: DispatchQueueGroup[] = [];
    const seedOk = await runScenario("P5-SEED", "Fast Real-API Seeding (50 Live Weavers × 3 Orders = 150 ready_to_ship Packages)", async () => {
      const tWeavers = performance.now();
      await runBounded(weavers, 10, async (w) => {
        await cloudInvoke("admin.upsertWeaverProfile", {
          userId: w.userId, phone: w.phone, realName: w.realName, nickname: w.realName, weaverNo: w.weaverNo,
          regionCode: "jzh", pool: "live", shippingMode: "auto_pickup", doudianShopId: "D1", doudianAddrSyncState: "synced",
          acceptingOrders: true, dailyCapacityMin: 480, creditScore: 120,
          sendAddress: { province: w.province, city: w.city, district: w.district, detail: w.detail, contactName: w.realName, contactPhone: w.phone },
        });
        await cloudInvoke("auth.login", { phone: w.phone, nickname: w.realName }, { app: "mp-weaver", openid: w.openid });
        const stickers = await cloudInvoke<{ codes: string[] }>("admin.generateBagStickers", { weaverId: w.userId, qty: 5 });
        w.bagCodes.push(...(stickers.codes ?? []));
        assert(w.bagCodes.length >= ORDERS_PER_WEAVER);
      });
      const weaversSeedMs = Math.round(performance.now() - tWeavers);

      const commitRes = await cloudInvoke<{ createdPackages: number; mergedOrders: number }>("admin.commitDouyinCsv", {
        orderRows: seedOrders.map((o) => ({ externalOrderId: o.externalOrderId, skuCode: SASA.skuCode, qty: 1, paidFen: SASA.priceFen, province: o.province, city: o.city, maskedName: o.buyerName, maskedPhone: o.buyerPhone })),
        refundRows: [], confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: Date.now() - 120_000, autoDispatchNow: false,
      });
      assert.equal(commitRes.createdPackages, TOTAL_ORDERS);
      assert.equal(commitRes.mergedOrders, 0);
      assert.equal(Number((await cloudDevCron("cron.dispatchTick")).dispatchedCount ?? 0), TOTAL_ORDERS);

      const lookup = await cloudInvoke<{ cards: Record<string, FulfillmentCard> }>("admin.batchLookupOrderFulfillmentCards", { externalOrderIds: seedOrders.map((o) => o.externalOrderId) });
      const pkgsByWeaver = new Map<string, Array<{ externalOrderId: string; packageId: string }>>();
      for (const ord of seedOrders) {
        const card = lookup.cards[ord.externalOrderId];
        assert(card?.found && card.packageId && card.weaverNo && card.packageStatus === "offered" && weaverByNo.has(card.weaverNo), `P5-SEED card mismatch for ${ord.externalOrderId}: ${JSON.stringify(card)} hasWeaver=${weaverByNo.has(card?.weaverNo ?? "")}`);
        const list = pkgsByWeaver.get(card.weaverNo) ?? [];
        list.push({ externalOrderId: ord.externalOrderId, packageId: card.packageId });
        pkgsByWeaver.set(card.weaverNo, list);
      }
      assert.equal(pkgsByWeaver.size, WEAVER_COUNT);

      const tLife = performance.now();
      const sealMs = yesterdayDaytimeCstMs();
      await runBounded(weavers, 10, async (w) => {
        const wPkgs = pkgsByWeaver.get(w.weaverNo) ?? [];
        assert.equal(wPkgs.length, ORDERS_PER_WEAVER);
        for (const item of wPkgs) {
          const offer = await cloudInvoke<{ status: string }>("weaver.respondOffer", { packageId: item.packageId, decision: "accept" }, { app: "mp-weaver", openid: w.openid });
          if (offer.status === "making") {
            const sub = await cloudInvoke<{ reviewId?: string; nextStatus?: string }>("weaver.submitFinishedWork", {
              packageId: item.packageId, photoSlots: { frontOnScaleCard: "cloud://local/front-ok.png", sidePlumpness: "cloud://local/side-ok.png" },
              imageHashes: [`hash_p5f_${item.externalOrderId}`, `hash_p5s_${item.externalOrderId}`],
            }, { app: "mp-weaver", openid: w.openid });
            if (sub.nextStatus === "photo_review" && sub.reviewId) await cloudInvoke("admin.arbitratePhotoReview", { reviewId: sub.reviewId, approve: true });
          }
          const bagCode = w.bagCodes.shift();
          assert(bagCode);
          assert.equal((await cloudInvoke<{ status: string }>("weaver.sealAndSubmit", { packageId: item.packageId, bagStickerCode: bagCode, sealedPhotoFileId: "cloud://local/front-ok.png" }, { app: "mp-weaver", openid: w.openid, nowUtcMs: sealMs })).status, "ready_to_ship");
        }
      });
      const lifecycleMs = Math.round(performance.now() - tLife);

      preWaveGroups = (await cloudInvoke<{ groups: DispatchQueueGroup[] }>("admin.listDoudianDispatchQueue", { doudianShopId: "D1", onlyEligibleNow: true })).groups ?? [];
      const totalPackages = preWaveGroups.reduce((sum, g) => sum + g.unscheduledPackageCount, 0);
      assert.equal(preWaveGroups.length, WEAVER_COUNT);
      assert.equal(totalPackages, TOTAL_ORDERS);
      assert.equal(preWaveGroups.filter((g) => g.blockedReason || g.riskLevel === "collision_high_risk").length, 0);
      return { weaversCreated: weavers.length, eligibleGroups: preWaveGroups.length, totalReadyPackages: totalPackages, weaversSeedMs, lifecycleMs };
    });
    if (!seedOk) throw new Error("P5-SEED failed; aborting live workstation stress stages.");

    await stack.spawnWorkstationProcess();
    const twinProduct = makeTwinProduct({ productId: SASA.productId, skuId: SASA.skuId, skuCode: SASA.skuCode, title: SASA.name, priceFen: SASA.priceFen, stockNum: 300 });
    const twinAddresses = weavers.map((w, i) => makeTwinAddress(w, i === 0));

    // Stage 1: 50-Weaver / 150-Order Full Direct RPC 1-Stage Pipelined Dispatch Wave
    const stage1Ok = await runScenario("P5-S1", "50-Weaver / 150-Order Full Direct RPC 1-Stage Pipelined Dispatch Wave", async () => {
      await chaosReset();
      await chaosSeed({ mode: "replace", products: [twinProduct], addresses: twinAddresses, orders: seedOrders.map((o) => toTwinOrder(o, 2)), aftersales: [], parcels: [], shippingBills: [] });
      const t0 = performance.now();
      const waveRes = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto", onlinePostDirectRpc: true }, 600_000);
      const waveWallMs = Math.round(performance.now() - t0);
      assert(waveRes.ok && waveRes.json.ok && waveRes.json.data);
      const wave = waveRes.json.data;
      assert.equal(wave.dispatchedWeavers, preWaveGroups.length);
      assert.equal(wave.blockedExceptions, 0);
      assert.equal(wave.capturedWaybills, TOTAL_ORDERS);

      const twinState = await chaosState();
      const hitCount = new Map<string, number>();
      const twinTrack = new Map<string, string>();
      for (const post of twinState.submittedOnlinePosts) {
        assert.equal(post.orderIds.length, post.trackingNos.length);
        post.orderIds.forEach((oid, i) => { hitCount.set(oid, (hitCount.get(oid) ?? 0) + 1); twinTrack.set(oid, post.trackingNos[i]!); });
      }
      const expectedIds = seedOrders.map((o) => o.externalOrderId);
      assert.equal(expectedIds.filter((id) => !hitCount.has(id)).length, 0);
      assert.equal([...hitCount.values()].filter((c) => c > 1).length, 0);
      assert.equal(hitCount.size, TOTAL_ORDERS);

      const postLookup = await cloudInvoke<{ cards: Record<string, FulfillmentCard> }>("admin.batchLookupOrderFulfillmentCards", { externalOrderIds: expectedIds });
      const exactMatches = expectedIds.filter((id) => postLookup.cards[id]?.found && postLookup.cards[id]?.trackingNo === twinTrack.get(id)).length;
      assert.equal(exactMatches, TOTAL_ORDERS);

      const walEntries = fs.existsSync(wsWalPath) ? (JSON.parse(fs.readFileSync(wsWalPath, "utf8")) as Array<{ status: string }>) : [];
      const walUnfinished = walEntries.filter((e) => e.status === "submitting" || e.status === "pending_waybill_upload").length;
      assert.equal(walUnfinished, 0);

      const weaversPerMin = Number(((wave.dispatchedWeavers * 60_000) / Math.max(1, waveWallMs)).toFixed(2));
      const ordersPerMin = Number(((TOTAL_ORDERS * 60_000) / Math.max(1, waveWallMs)).toFixed(2));
      const avgMsPerWeaver = Number((waveWallMs / Math.max(1, wave.dispatchedWeavers)).toFixed(1));
      const avgMsPerOrder = Number((waveWallMs / TOTAL_ORDERS).toFixed(1));
      console.log(`[P5-S1] latencyProfile=${LATENCY_PROFILE} | waveWallMs=${waveWallMs}ms | ${weaversPerMin} weavers/min (${avgMsPerWeaver}ms/weaver) | ${ordersPerMin} orders/min (${avgMsPerOrder}ms/order) | cloudExact=${exactMatches}/${TOTAL_ORDERS} | walUnfinished=0`);
      return { latencyProfile: LATENCY_PROFILE, waveWallMs, weaversPerMin, ordersPerMin, avgMsPerWeaver, avgMsPerOrder, dispatchedWeavers: wave.dispatchedWeavers, blockedExceptions: 0, capturedWaybills: TOTAL_ORDERS, twinSubmittedPosts: twinState.submittedOnlinePosts.length, twinUniqueSubmittedOrders: hitCount.size, cloudExactTrackingMatches: exactMatches, walTotalEntries: walEntries.length, walUnfinishedEntries: 0 };
    });

    // Stage 2: 20-Round Endurance Soak
    if (stage1Ok) {
      await runScenario("P5-S2", "20-Round Endurance Soak (Frontier Push + R7 Captcha + R14 CSRF 10010 + Memory/Latency Drift)", async () => {
        const wsProc = stack.wsProc;
        assert(wsProc?.pid, "workstation child pid missing");
        assert((await wsApi("POST", "/api/workstation/config", { autopilotEnabled: true, enableFrontierPush: true, enableAutoStockCruise: false, syncIntervalMin: 120, reconcileTimeCst: "23:59", dispatchTimeCst: "23:59" })).json.ok);
        assert((await wsApi<{ ok: boolean }>("POST", "/api/workstation/delta-probe")).json.data?.ok);
        assert((await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true })).json.ok);
        await waitForCondition(async () => {
          const st = await wsApi<{ installed: boolean; wsReadyState: number | null }>("GET", "/api/workstation/frontier/status");
          return st.ok && st.json.data?.installed && st.json.data.wsReadyState === 1 && (await chaosState()).wsClientsCount >= 1 ? true : null;
        }, { timeoutMs: 25_000, pollMs: 400, label: "Frontier WS attached before Stage 2 soak" });

        const rssBeforeKb = sampleProcessRssKb(wsProc.pid);
        const rounds: Array<Record<string, unknown>> = [];
        let captchaDetectMs = 0, captchaRecovered = false, csrfRotated = false, csrfRetryOk = false;
        let csrfTokenBefore = "", csrfTokenAfter = "";
        let activeDeltaRounds = 0, totalDeltaOrders = 0, totalDeltaAftersales = 0, frontierRounds = 0;
        const twinOrdersShipped = seedOrders.map((o) => toTwinOrder(o, 3));
        const injectedIds: string[] = [];

        try {
          for (let round = 1; round <= SOAK_ROUNDS; round++) {
            assert(wsProc.exitCode === null && wsProc.signalCode === null, `Workstation exited before round ${round}`);
            await waitForCondition(async () => ((await wsStatus()).running ? null : true), { timeoutMs: 20_000, pollMs: 200, label: `idle before R${round}` });

            const isActiveDelta = ACTIVE_DELTA_ROUNDS.has(round);
            let csrfArmedAt = 0;
            if (isActiveDelta) {
              const deltaSpecs: SeedOrder[] = [1, 2].map((k) => {
                const seq = 600 + round * 10 + k, loc = BUYER_CITIES[(round + k) % BUYER_CITIES.length]!, externalOrderId = makeOrderId(8, seq);
                injectedIds.push(externalOrderId);
                return { seq, externalOrderId, province: loc.province, city: loc.city, buyerName: `买家P5_R${round}_${k}`, buyerPhone: `139****${String(7000 + round * 10 + k)}` };
              });
              await chaosSeed({ mode: "merge", orders: deltaSpecs.map((s) => toTwinOrder(s, 2)), aftersales: [makeTwinAftersale({ aftersaleId: `AS_P5_SOAK_R${round}`, orderId: deltaSpecs[0]!.externalOrderId, statusCode: 6, statusText: "待商家处理" })] });
            }
            if (round === CSRF_ROUND) {
              const csrfSpec: SeedOrder = { seq: 880, externalOrderId: makeOrderId(8, 880), province: "浙江省", city: "杭州市", buyerName: "买家P5_CSRF", buyerPhone: "139****8880" };
              injectedIds.push(csrfSpec.externalOrderId);
              await chaosSeed({ mode: "merge", orders: [toTwinOrder(csrfSpec, 2)], aftersales: [makeTwinAftersale({ aftersaleId: "AS_P5_CSRF_R14", orderId: csrfSpec.externalOrderId, statusCode: 6, statusText: "待商家处理" })] });
              csrfTokenBefore = (await chaosState()).csrfToken;
              csrfArmedAt = Date.now() - 50;
              await chaosConfig({ csrfRotateOnce: true });
            }

            const tR0 = performance.now();
            const tDp0 = performance.now();
            const dp = await wsApi<{ ok: boolean; stockUpOrders?: number; aftersaleWaitAuditCount?: number }>("POST", "/api/workstation/delta-probe");
            const deltaProbeMs = Math.round(performance.now() - tDp0);
            assert(dp.ok && dp.json.ok && dp.json.data?.ok, `R${round} delta-probe failed`);
            if (isActiveDelta) assert((dp.json.data.stockUpOrders ?? 0) >= 2 && (dp.json.data.aftersaleWaitAuditCount ?? 0) >= 1);

            const tSync0 = performance.now();
            let faultEvent: string | undefined, deltaOrdersSynced = 0, deltaAftersalesSynced = 0;
            if (round === CAPTCHA_ROUND) {
              faultEvent = "R7_TTGCaptcha";
              const capOrd: SeedOrder = { seq: 901, externalOrderId: makeOrderId(9, 1), province: "浙江省", city: "杭州市", buyerName: "买家P5_CAP", buyerPhone: "139****9001" };
              await chaosSeed({ mode: "merge", orders: [toTwinOrder(capOrd, 2)] });
              await chaosConfig({ captchaOnPath: "/api/order/searchlist", captchaSolved: false });
              const tCap0 = performance.now();
              const capRes = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
              captchaDetectMs = Math.round(performance.now() - tCap0);
              assert((!capRes.ok || !capRes.json.ok) && /CAPTCHA_REQUIRED|安全验证|滑块/i.test(capRes.json.message ?? capRes.rawText) && captchaDetectMs < 10_000);
              assert.equal((await wsStatus()).riskPaused?.kind, "captcha");
              await chaosConfig({ captchaOnPath: null, captchaSolved: true });
              await chaosCaptchaSolve();
              await sleep(350);
              assert((await wsApi("POST", "/api/workstation/risk-pause/resume")).json.ok);
              assert(!(await wsStatus()).riskPaused);
              assert((await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true })).json.ok);
              await chaosSeed({ mode: "replace", orders: twinOrdersShipped, aftersales: [] });
              await cleanupCloudOrders([capOrd.externalOrderId], "P5 Round 7 captcha probe cleanup");
              captchaRecovered = true;
            } else {
              const sync = await wsApi<{ orders?: { ordersCount?: number; aftersalesCount?: number; captureMetrics?: { deltaProbeShortCircuited?: boolean } } }>("POST", "/api/workstation/sync-orders", { pullOnly: true });
              assert(sync.ok && sync.json.ok, `R${round} sync-orders failed`);
              if (isActiveDelta) {
                deltaOrdersSynced = sync.json.data?.orders?.ordersCount ?? 0;
                deltaAftersalesSynced = sync.json.data?.orders?.aftersalesCount ?? 0;
                assert(deltaOrdersSynced >= 2 && deltaAftersalesSynced >= 1 && sync.json.data?.orders?.captureMetrics?.deltaProbeShortCircuited !== true);
                activeDeltaRounds++; totalDeltaOrders += deltaOrdersSynced; totalDeltaAftersales += deltaAftersalesSynced;
              }
            }
            const syncOrdersMs = Math.round(performance.now() - tSync0);

            const tRec0 = performance.now();
            await waitForCondition(async () => ((await wsStatus()).running ? null : true), { timeoutMs: 20_000, pollMs: 200, label: `idle before R${round} reconcile` });
            let rec = await wsApi("POST", "/api/workstation/reconcile");
            if ((!rec.ok || !rec.json.ok) && /正忙|正在执行|WORKSTATION_BUSY/i.test(rec.json.message ?? rec.rawText)) {
              console.log(`[P5-S2] R${round} reconcile raced with async frontierTimer (${rec.status}), waiting idle & retrying once`);
              await waitForCondition(async () => ((await wsStatus()).running ? null : true), { timeoutMs: 20_000, pollMs: 200, label: `idle retry R${round} reconcile` });
              rec = await wsApi("POST", "/api/workstation/reconcile");
            }
            assert(rec.ok && rec.json.ok, `R${round} reconcile failed: status=${rec.status} body=${rec.rawText}`);
            const reconcileMs = Math.round(performance.now() - tRec0);

            if (round === CSRF_ROUND) {
              faultEvent = "R14_CSRF_10010";
              const postCsrf = await chaosState();
              csrfTokenAfter = postCsrf.csrfToken;
              const slice = postCsrf.auditLog.filter((e) => e.ts >= csrfArmedAt);
              const idxRotate = slice.findIndex((e) => e.pathname === "/common/index/index");
              const postRotate = idxRotate >= 0 ? slice.slice(idxRotate + 1) : [];
              csrfRetryOk = idxRotate >= 0 && !postRotate.some((e) => String(e.note ?? "").startsWith("csrf_strict_reject_10010")) && postRotate.some((e) => e.method === "POST" && e.status === 200 && !String(e.note ?? "").includes("csrf"));
              assert(slice.some((e) => String(e.note ?? "").startsWith("csrf_rotate_once_10010")) && idxRotate >= 0 && csrfTokenAfter !== csrfTokenBefore && csrfRetryOk);
              csrfRotated = true;
            }
            if (isActiveDelta || round === CSRF_ROUND) await chaosSeed({ mode: "replace", orders: twinOrdersShipped, aftersales: [] });

            let frontierPushClients: number | undefined, wsClientsCount: number | undefined;
            if (FRONTIER_PUSH_ROUNDS.has(round)) {
              const p1 = await chaosWsPush({ payload: { "230001": [{ id: `p5_soak_todo_r${round}_order`, content_struct: JSON.stringify({ todo_reminder: { todo_desc: `P5耐力巡检待办提醒 R${round}`, todo_num: round, jump_url: "/ffa/morder/order/list" } }) }, { id: `p5_soak_todo_r${round}_aftersale`, content_struct: JSON.stringify({ todo_reminder: { todo_desc: `P5售后退款待审核 R${round}`, todo_num: 1, jump_url: "/ffa/maftersale/aftersale/list" } }) }] } });
              const p2 = await chaosWsPush({ payload: { web_floating_notices: [{ notice_id: `p5_soak_as_notice_r${round}`, title: "买家售后退款提醒", content: `P5耐力巡检 R${round} 买家发起退款申请`, template_code: "aftersale_apply", jump_url: "/ffa/maftersale/aftersale/list" }] } });
              const p3 = await chaosWsPush({ payload: { event_type: "async_task_status_change", task_id: `p5_soak_export_r${round}`, data: { banner_info: { banner_title: `P5异步导出已完成 R${round}`, task_id: `p5_soak_export_r${round}` } } } });
              frontierPushClients = Math.min(p1.clients ?? 0, p2.clients ?? 0, p3.clients ?? 0);
              wsClientsCount = (await chaosState()).wsClientsCount;
              assert(wsClientsCount >= 1 && frontierPushClients >= 1);
              frontierRounds++;
            }

            const totalMs = Math.round(performance.now() - tR0);
            rounds.push({ round, totalMs, deltaProbeMs, syncOrdersMs, reconcileMs, ...(isActiveDelta ? { activeDeltaInjected: true, deltaOrdersSynced, deltaAftersalesSynced } : {}), ...(faultEvent ? { faultEvent } : {}), ...(frontierPushClients !== undefined ? { frontierPushClients, wsClientsCount } : {}) });
            console.log(`[P5-S2] R${String(round).padStart(2, "0")}/${SOAK_ROUNDS} total=${totalMs}ms (dp=${deltaProbeMs}ms, sync=${syncOrdersMs}ms, rec=${reconcileMs}ms)`);
          }
        } finally {
          await wsApi("POST", "/api/workstation/config", { autopilotEnabled: false }).catch(() => {});
          await cleanupCloudOrders(injectedIds, "P5 Stage 2 active delta cleanup").catch(() => {});
        }

        const rssAfterKb = sampleProcessRssKb(wsProc.pid);
        const first5 = rounds.slice(0, 5).map((r) => Number(r.totalMs));
        const last5 = rounds.slice(SOAK_ROUNDS - 5).map((r) => Number(r.totalMs));
        const r15Med = median(first5), r1620Med = median(last5);
        const latencyDriftPct = Number((((r1620Med - r15Med) / Math.max(1, r15Med)) * 100).toFixed(1));
        assert(activeDeltaRounds === ACTIVE_DELTA_ROUNDS.size && captchaRecovered && csrfRotated && csrfRetryOk && frontierRounds === FRONTIER_PUSH_ROUNDS.size && wsProc.exitCode === null);
        return {
          latencyProfile: LATENCY_PROFILE, strictCsrfValidation: true, roundsCompleted: rounds.length,
          activeDeltaRoundsVerified: activeDeltaRounds, totalDeltaOrdersSynced: totalDeltaOrders, totalDeltaAftersalesSynced: totalDeltaAftersales,
          unexpectedErrors: 0, rounds1To5MedianMs: r15Med, rounds1To5RangeMs: [Math.min(...first5), Math.max(...first5)],
          rounds16To20MedianMs: r1620Med, rounds16To20RangeMs: [Math.min(...last5), Math.max(...last5)], latencyDriftPct,
          rssBeforeKb, rssAfterKb, rssDeltaKb: rssAfterKb - rssBeforeKb,
          rssBeforeMb: Number((rssBeforeKb / 1024).toFixed(2)), rssAfterMb: Number((rssAfterKb / 1024).toFixed(2)), rssDeltaMb: Number(((rssAfterKb - rssBeforeKb) / 1024).toFixed(2)),
          captchaDetectMs, captchaInjectedAndRecovered: true, csrfRotatedTransparently: true, csrfRetryPostSucceeded: true,
          csrfTokenBefore, csrfTokenAfter, frontierPushRoundsVerified: frontierRounds,
          frontierEventTypesPushed: ["230001_multi_item", "aftersale_alert", "export_ready"], roundTelemetry: rounds,
        };
      });
    }
  } finally {
    await stack.cleanup();
  }

  const egoCleanup = stack.lastEgoCleanup;
  const teardownOk = egoCleanup.closed && egoCleanup.remainingMatches === 0;
  stack.results.push({ id: "P5-TEARDOWN", name: "Zero Remaining wxtz-prod-stress-p5 Task Spaces & Clean Resource Teardown", ok: teardownOk, ms: 0, metrics: egoCleanup, ...(!teardownOk ? { error: egoCleanup.detail } : {}) });

  const totalMs = Math.round(performance.now() - suiteStartedAt);
  const expectedIds = ["P5-SEED", "P5-S1", "P5-S2", "P5-TEARDOWN"];
  const passed = stack.results.filter((r) => r.ok).length;
  const allPassed = expectedIds.every((id) => stack.results.some((r) => r.id === id && r.ok));
  console.log("\n=== Production Stress Suite P5 Report ===\n| ID | Status | Duration | Stage |\n|---|---|---|---|");
  for (const r of stack.results) console.log(`| ${r.id} | ${r.ok ? "PASS" : "FAIL"} | ${r.ms}ms | ${r.name} |`);
  console.log(`\nPassed: ${passed}/${expectedIds.length} | Total duration: ${totalMs}ms`);
  console.log(JSON.stringify({ suite: "prod-stress-p5", ok: allPassed, passed, total: expectedIds.length, totalMs, results: stack.results }, null, 2));
  if (!allPassed) process.exitCode = 1;
}

await main();
