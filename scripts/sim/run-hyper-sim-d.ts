#!/usr/bin/env node
/**
 * Hyper-Simulation Suite D (D1–D8): Production Stress & Edge-Case Torture Harness.
 * Supports optional `--only=d1,d2,...` CLI filter (default: all D1..D8).
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type {
  CloudActionOutput,
  CloudCallArgs,
  DispatchWaveResult,
  DoudianListingResult,
  OrdersPullResult,
  ParcelsReconcileResult,
  SharedCloudActionName,
  StockSyncResult,
  WeaverAddressSyncResult,
} from "@wxtz/shared";
import { loadEffectiveLocators } from "../../packages/workstation/src/ariaHealer.ts";
import { WorkstationAutopilotEngine } from "../../packages/workstation/src/autopilotEngine.ts";
import { BrowserSession } from "../../packages/workstation/src/browserSession.ts";
import { SalesChannelAdapter } from "../../packages/workstation/src/channelRouter.ts";
import { DoudianEgoCdpDriver } from "../../packages/workstation/src/drivers/egoCdpDriver.ts";
import {
  createEgoCliTransport,
  resolveAllowedDoudianOrigin,
  type EgoBrowserTransport,
} from "../../packages/workstation/src/egoDriver.ts";
import {
  fetchJson,
  parseOnlyFilter,
  sleep,
  terminateProcess,
  verifyPersistedDoubleEntryLedger,
  waitForCondition,
} from "./_lib/cloudSim.ts";
import {
  SIM_STYLES,
  cstMs,
  makeOrderId,
  makeSimWeavers,
  makeTwinAddress,
  makeTwinAftersale,
  makeTwinBill,
  makeTwinOrder,
  makeTwinParcel,
  makeTwinProduct,
  yesterdayDaytimeCstMs,
} from "./_lib/twinFixtures.ts";
import { bootstrapTwinStack, type ScenarioResult, type TwinStackHandle } from "./_lib/twinStack.ts";

const TWIN_PORT = Number(process.env.WXTZ_HYPER_D_TWIN_PORT || 3905);
const CLOUD_PORT = Number(process.env.WXTZ_HYPER_D_CLOUD_PORT || 3909);
const WORKSTATION_PORT = Number(process.env.WXTZ_HYPER_D_WS_PORT || 3901);
const EGO_SPACE_NAME = "wxtz-hyper-sim-d";
const ALL_SCENARIO_IDS = ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8"] as const;
type ScenarioId = (typeof ALL_SCENARIO_IDS)[number];

type DispatchWaveApiData = {
  dispatchedWeavers: number;
  capturedWaybills: number;
  blockedExceptions: number;
  details?: Array<{ weaverId: string; weaverNo: string; outcome: string; trackingNos?: string[]; reason?: string }>;
};
type WalEntryRecord = { weaverId: string; status: string };

function sendRawWsUpgrade(opts: { host: string; port: number; path?: string; origin?: string; token?: string }): Promise<{ statusLine: string; statusCode: number }> {
  return new Promise((resolve, reject) => {
    const lines = [
      `GET ${opts.path ?? "/"} HTTP/1.1`, `Host: ${opts.host}:${opts.port}`,
      "Upgrade: websocket", "Connection: Upgrade",
      `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13",
      ...(opts.origin ? [`Origin: ${opts.origin}`] : []),
      ...(opts.token ? [`X-Workstation-Token: ${opts.token}`] : []),
      "", "",
    ];
    const sock = net.connect(opts.port, opts.host, () => sock.write(lines.join("\r\n")));
    let buf = "";
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("WS upgrade probe timed out")); }, 5000);
    const finish = () => {
      clearTimeout(timer); sock.destroy();
      const firstLine = buf.split("\r\n")[0] ?? "";
      const m = /^HTTP\/1\.\d\s+(\d{3})/.exec(firstLine);
      resolve({ statusLine: firstLine, statusCode: m ? Number(m[1]) : 0 });
    };
    sock.on("data", (c: Buffer) => { buf += c.toString("utf8"); if (buf.includes("\r\n\r\n")) finish(); });
    sock.on("end", finish);
    sock.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

async function runD6ClockAndScheduleTorture(): Promise<Record<string, unknown>> {
  let fakeNowMs = cstMs("2026-12-10", "09:29");
  let reconcileCalls = 0, dispatchCalls = 0, failNextReconcile = false, failReconcileWithCaptcha = false;
  let persistedSchedule: { lastReconcileDateKey?: string; lastDispatchDateKey?: string } = {};

  const dummyTransport: EgoBrowserTransport = {
    capturePassiveJson: async () => ({ pageUrl: "https://fxg.jinritemai.com", finalUrl: "https://fxg.jinritemai.com", authRedirected: false, captchaDetected: false, responses: [] }),
    executeCloneListing: async () => ({ ok: false, mode: "ReadyForHumanPublish", readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] }, checkPassed: false, checkMessages: [] }),
    executeStockDrawerUpdate: async ({ skuCode }) => ({ ok: true, skuCode }),
    executeOnlinePostGroup: async () => ({ ok: true, firstSnapshot: { selectedOrderIds: [], matchedAddressOptions: [], selectedAddressText: "", selectedCarrierText: "", estimatedFreightFen: null, blockingAlerts: [], rowRefundedOrderIds: [] }, submitted: false, capturedTrackingNos: [] }),
    executeAddressModalPrefill: async () => ({ ok: true, readyForSmsInput: false }),
  };
  const mockReconcileRes: ParcelsReconcileResult = { driver: "ego_cdp", newlyPickedUp: 1, newlySigned: 1, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 1, billsNotFound: 0 };
  const mockDispatchRes: DispatchWaveResult = { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
  const mockOrdersRes: OrdersPullResult = { driver: "ego_cdp", ordersCount: 0, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [] };
  const mockStockRes: StockSyncResult = { driver: "ego_cdp", updated: 0, skippedAligned: 0, readbackMismatches: [], details: [] };
  const mockListingRes: DoudianListingResult = { ok: true, driver: "ego_cdp", mode: "SaveDraft", readbackVerified: { title: "", skuCodes: [], pricesFen: [], stocks: [] } };
  const mockAddrRes: WeaverAddressSyncResult = { driver: "ego_cdp", readyForSmsInput: true };

  const engine = new WorkstationAutopilotEngine({
    adapter: new SalesChannelAdapter({
      activeDriver: "ego_cdp",
      egoDriver: {
        driverKind: "ego_cdp",
        createProductFromTemplate: async () => mockListingRes,
        syncProductSafeStocks: async () => mockStockRes,
        pullOrdersAndAftersales: async () => mockOrdersRes,
        executeDispatchWave: async () => { dispatchCalls++; return mockDispatchRes; },
        reconcileParcelsAndBills: async () => {
          reconcileCalls++;
          if (failReconcileWithCaptcha) { failReconcileWithCaptcha = false; throw new Error("CAPTCHA_REQUIRED: 滑块安全验证触发"); }
          if (failNextReconcile) { failNextReconcile = false; throw new Error("transient network error during 09:30 reconcile"); }
          return mockReconcileRes;
        },
        prepareWeaverAddressSync: async () => mockAddrRes,
      },
    }),
    egoDriver: new DoudianEgoCdpDriver({ transport: dummyTransport, dispatchCheckpointPath: null }),
    cloud: {
      invoke: async <A extends SharedCloudActionName>(action: A, ..._args: CloudCallArgs<A>): Promise<CloudActionOutput<A>> =>
        (action === "admin.getSettingsSnapshot"
          ? { envStage: "local", doudian: { shipPolicy: "single", driver: "ego_cdp" } }
          : { groups: [] }) as CloudActionOutput<A>,
    },
    doudianOrigin: "http://127.0.0.1:3905",
    nowFn: () => fakeNowMs,
    initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", enableFrontierPush: false, reconcileTimeCst: "09:30", dispatchTimeCst: "15:30", syncMode: "auto" },
    onDailySchedulePersist: (sched) => { persistedSchedule = { ...sched }; },
  });

  try {
    const tickAt = async (ymd: string, hm: string) => { fakeNowMs = cstMs(ymd, hm); return (await engine.tickDailySchedule()).triggered; };
    assert.equal(await tickAt("2026-12-10", "09:29"), "none");
    failNextReconcile = true;
    await assert.rejects(() => tickAt("2026-12-10", "09:30"), /transient network error/);
    assert.equal(persistedSchedule.lastReconcileDateKey, undefined);

    assert.equal(await tickAt("2026-12-10", "09:31"), "none");
    assert.equal(await tickAt("2026-12-10", "09:35"), "reconcile");
    assert.equal(persistedSchedule.lastReconcileDateKey, "2026-12-10");
    assert.equal(await tickAt("2026-12-10", "09:36"), "none");
    assert.equal(await tickAt("2026-12-10", "15:29"), "none");
    assert.equal(await tickAt("2026-12-10", "15:30"), "dispatch");
    assert.equal(persistedSchedule.lastDispatchDateKey, "2026-12-10");
    assert.equal(await tickAt("2026-12-10", "15:31"), "none");

    // Midnight rollover
    assert.equal(await tickAt("2026-12-10", "23:59"), "none");
    assert.equal(await tickAt("2026-12-11", "00:01"), "none");
    assert.equal(await tickAt("2026-12-11", "09:30"), "reconcile");
    assert.equal(await tickAt("2026-12-11", "15:30"), "dispatch");
    assert.equal(persistedSchedule.lastReconcileDateKey, "2026-12-11");
    assert.equal(persistedSchedule.lastDispatchDateKey, "2026-12-11");

    // riskPaused blocks both reconcile & dispatch
    failReconcileWithCaptcha = true;
    await assert.rejects(() => tickAt("2026-12-12", "09:30"), /CAPTCHA_REQUIRED/);
    assert.equal(engine.getSnapshot().riskPaused?.kind, "captcha");
    assert.equal(await tickAt("2026-12-12", "09:31"), "none");
    assert.equal(await tickAt("2026-12-12", "15:30"), "none");
    assert.equal(reconcileCalls, 4);
    assert.equal(dispatchCalls, 2);

    engine.clearRiskPause();
    assert.equal(await tickAt("2026-12-12", "09:35"), "reconcile");
    assert.equal(reconcileCalls, 5);
    assert.equal(persistedSchedule.lastReconcileDateKey, "2026-12-12");
    return { reconcileCalls, dispatchCalls, finalSchedule: persistedSchedule, riskPauseBlockedBothSlots: true };
  } finally {
    engine.dispose();
  }
}

async function main(): Promise<void> {
  const suiteStartedAt = performance.now();
  const selected = parseOnlyFilter(process.argv.slice(2), ALL_SCENARIO_IDS, { uppercase: true });
  const needsLiveStack = [...selected].some((id) => id !== "D6");

  const weavers = makeSimWeavers({ idPrefix: "simd", noBase: 26200, phonePrefix: "1382200", addrPrefix: "addr_simd", streetBase: 200 });
  const baseProducts = SIM_STYLES.map((st) => makeTwinProduct({ productId: st.productId, skuId: st.skuId, skuCode: st.skuCode, title: st.name, priceFen: st.priceFen, stockNum: 30 }));
  const baseAddresses = weavers.map((w, i) => makeTwinAddress(w, i === 0));
  const sasaOrder = (orderId: string, extra: Partial<Parameters<typeof makeTwinOrder>[0]> = {}) =>
    makeTwinOrder({ orderId, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件", paidFen: 5800, ...extra });

  let stack: TwinStackHandle | null = null;
  const results: ScenarioResult[] = [];
  const run = async (id: ScenarioId, name: string, fn: () => Promise<Record<string, unknown>>) => {
    if (!selected.has(id)) return;
    if (stack) { await stack.runScenario(id, name, fn); return; }
    const t0 = performance.now();
    try {
      const metrics = await fn();
      const ms = Math.round(performance.now() - t0);
      results.push({ id, name, ok: true, ms, metrics });
      console.log(`[PASS] ${id} ${name} (${ms}ms)`);
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      results.push({ id, name, ok: false, ms, metrics: {}, error: err instanceof Error ? err.message : String(err) });
      console.error(`[FAIL] ${id} ${name} (${ms}ms): ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  try {
    if (needsLiveStack) {
      stack = await bootstrapTwinStack({
        tag: "hyper-sim-d",
        twinPort: TWIN_PORT,
        cloudPort: CLOUD_PORT,
        workstationPort: WORKSTATION_PORT,
        egoSpaceName: EGO_SPACE_NAME,
        egoSessionId: EGO_SPACE_NAME,
        adminPasscode: "wxtz-hyper-sim-d-passcode-2026",
        operatorId: "usr_admin_hyper_d",
        twinOptions: { strictCsrfValidation: false },
        startWorkstation: false,
      });
      await stack.cloudInvoke("admin.manageWeaverStatus", { userId: "usr_w_live_01", acceptingOrders: false });
      await stack.cloudInvoke("admin.manageWeaverStatus", { userId: "usr_w_mp_02", acceptingOrders: false });
      await stack.seedMomoStyleAndBind();
      await stack.seedWeavers(weavers, { dailyCapacityMin: 720, stickerQty: 12 });
      await stack.spawnWorkstationProcess();
    }

    const mkReady = (p: Parameters<TwinStackHandle["createReadyToShipPackageForWeaver"]>[1]) => stack!.createReadyToShipPackageForWeaver(weavers, p);

    // D1: 5-Weaver Multi-Order/SKU Pipelined Wave & Mid-Wave Cloud HTTP 500 Fail-Closed
    await run("D1", "5-Weaver Multi-Order/SKU Pipelined Wave & Mid-Wave Cloud HTTP 500 Fail-Closed", async () => {
      const s = stack!;
      assert(s.cloudProxy);
      await s.chaosReset();
      s.cloudProxy.disarm(); s.cloudProxy.resetCounts();
      const [w1, w2, w3, w4, w5] = weavers;
      assert(w1 && w2 && w3 && w4 && w5);
      const [oidW1a, oidW1b, oidW2, oidW3, oidW4, oidW5] = [1, 2, 3, 4, 5, 6].map((i) => makeOrderId(1, i)) as [string, string, string, string, string, string];
      const allIds = [oidW1a, oidW1b, oidW2, oidW3, oidW4, oidW5];
      const specs: Array<[typeof w1, string, string, number, string?, string?]> = [
        [w1, oidW1a, "TZ-SASA-01", 5800, "浙江省", "杭州市"],
        [w1, oidW1b, "TZ-PAPA-01", 6800, "上海市", "上海市"],
        [w2, oidW2, "TZ-SASA-01", 5800], [w3, oidW3, "TZ-PAPA-01", 6800],
        [w4, oidW4, "TZ-MOMO-01", 4900], [w5, oidW5, "TZ-SASA-01", 5800],
      ];
      for (const [w, oid, skuCode, paidFen, province, city] of specs) {
        await mkReady({ targetWeaver: w, externalOrderId: oid, skuCode, paidFen, province, city });
      }
      await s.chaosSeed({
        products: baseProducts, addresses: baseAddresses, aftersales: [], parcels: [], shippingBills: [],
        orders: specs.map(([, oid, skuCode, paidFen, province, city]) => {
          const st = SIM_STYLES.find((x) => x.skuCode === skuCode)!;
          return makeTwinOrder({ orderId: oid, skuCode, productId: st.productId, productName: st.name, paidFen, province, city });
        }),
      });
      await s.chaosConfig({ parcelDelayBeforeVisible: 1 });
      await s.wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: true, autopilotMode: "full_auto", maxFreightFen: 600 });

      const qCheck = await s.cloudInvoke<{ groups: Array<{ weaverNo: string }> }>("admin.listDoudianDispatchQueue", { doudianShopId: "D1", onlyEligibleNow: true });
      assert.deepEqual(qCheck.groups.map((g) => g.weaverNo), [w1, w2, w3, w4, w5].map((w) => w.weaverNo));

      let w3Failed500 = false;
      s.cloudProxy.armRule({
        action: "admin.importDouyinLogistics", statusCode: 500, once: true,
        match: (body) => Array.isArray((body.payload as { rows?: Array<{ externalOrderId?: string }> })?.rows) && ((body.payload as { rows: Array<{ externalOrderId?: string }> }).rows).some((r) => r.externalOrderId === oidW3),
        responseBody: { ok: false, code: "INTERNAL_ERROR", message: "D1 simulated HTTP 500 during W3 cloud waybill upload" },
        onHit: () => { w3Failed500 = true; },
      });
      const wave1 = await s.wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto" });
      s.cloudProxy.disarm();
      assert(w3Failed500 && (!wave1.ok || !wave1.json.ok));

      const booked1 = new Set((await s.chaosState()).submittedOnlinePosts.flatMap((p) => p.orderIds));
      assert(booked1.has(oidW1a) && booked1.has(oidW1b) && booked1.has(oidW2) && booked1.has(oidW3) && !booked1.has(oidW4) && !booked1.has(oidW5));
      assert((await s.cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidW2 })).trackingNo);
      const w3Wal = (JSON.parse(fs.readFileSync(s.wsWalPath, "utf8")) as WalEntryRecord[]).find((e) => e.weaverId === w3.userId && e.status === "pending_waybill_upload");
      assert(w3Wal);

      const wave2 = await s.wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto" });
      assert(wave2.ok && wave2.json.ok);
      const bookingCounts = new Map<string, number>();
      const expectedTrack = new Map<string, string>();
      for (const post of (await s.chaosState()).submittedOnlinePosts) {
        post.orderIds.forEach((oid, i) => {
          bookingCounts.set(oid, (bookingCounts.get(oid) ?? 0) + 1);
          if (post.trackingNos[i]) expectedTrack.set(oid, post.trackingNos[i]!);
        });
      }
      const cloudTracks: Record<string, string> = {};
      for (const oid of allIds) {
        assert.equal(bookingCounts.get(oid) ?? 0, 1);
        const card = await s.cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oid });
        assert.equal(card.trackingNo, expectedTrack.get(oid));
        cloudTracks[oid] = card.trackingNo!;
      }
      assert.notEqual(cloudTracks[oidW1a], cloudTracks[oidW1b]);
      assert.equal((JSON.parse(fs.readFileSync(s.wsWalPath, "utf8")) as WalEntryRecord[]).filter((e) => e.status === "submitting" || e.status === "pending_waybill_upload").length, 0);
      await s.chaosConfig({ parcelDelayBeforeVisible: 0 });
      return { wave1SubmittedOrders: [...booked1], w3WalStatusAtAbort: w3Wal.status, totalUniqueBookings: bookingCounts.size, w1MultiOrderTracks: [cloudTracks[oidW1a], cloudTracks[oidW1b]], allSixOrdersExactMatch: true };
    });

    // D2: Cross-App Full-Loop E2E (mp-weaver + Blind QC + mp-buyer + Payout + 0-Drift Ledger)
    await run("D2", "Cross-App Full-Loop E2E (mp-weaver + Blind QC + mp-buyer + Payout + 0-Drift Ledger)", async () => {
      const s = stack!;
      await s.chaosReset();
      const [w1, w2] = weavers;
      assert(w1 && w2);
      const oidD2 = makeOrderId(2, 1);
      let clockAdvanced = false;
      try {
        await s.cloudInvoke("admin.upsertReviewer", { username: "rev_hyper_d2", displayName: "盲审专员D2", password: "RevD2Password!2026", status: "active" });
        const reviewerToken = (await s.cloudInvoke<{ token: string }>("reviewer.login", { username: "rev_hyper_d2", password: "RevD2Password!2026" }, { app: "mp-weaver", openid: w2.openid })).token;
        assert(reviewerToken);
        await s.cloudInvoke("weaver.saveBankCard", { realName: w1.realName, bankName: "招商银行嘉兴分行", bankCardNo: "6214830012345678" }, { app: "mp-weaver", openid: w1.openid });
        await s.cloudInvoke("admin.manageWeaverStatus", { userId: w1.userId, creditScore: 100, acceptingOrders: true });
        for (const uid of ["usr_w_live_01", "usr_w_mp_02", ...weavers.slice(1).map((w) => w.userId)]) {
          await s.cloudInvoke("admin.manageWeaverStatus", { userId: uid, acceptingOrders: false });
        }
        await s.cloudInvoke("admin.commitDouyinCsv", {
          orderRows: [{ externalOrderId: oidD2, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "买家_D2", maskedPhone: "139****2001" }],
          refundRows: [], confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: Date.now() - 120_000, autoDispatchNow: false,
        });
        await s.cloudDevCron("cron.dispatchTick");
        const offerCard = await s.cloudInvoke<{ found: boolean; packageId?: string; packageStatus?: string; weaverNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidD2 });
        assert(offerCard.found && offerCard.packageId && offerCard.packageStatus === "offered" && offerCard.weaverNo === w1.weaverNo);
        await s.cloudInvoke("weaver.respondOffer", { packageId: offerCard.packageId, decision: "accept" }, { app: "mp-weaver", openid: w1.openid });
        const qc = await s.cloudInvoke<{ reviewId?: string; nextStatus?: string }>("weaver.submitFinishedWork", {
          packageId: offerCard.packageId, photoSlots: { frontOnScaleCard: "cloud://local/front-ok.png", sidePlumpness: "cloud://local/side-ok.png" },
          imageHashes: [`hash_d2_f_${oidD2}`, `hash_d2_s_${oidD2}`],
        }, { app: "mp-weaver", openid: w1.openid });
        assert(qc.nextStatus === "photo_review" && qc.reviewId);
        const reviewId = qc.reviewId;

        const blindCard = await s.cloudInvoke<Record<string, unknown>>("reviewer.getCard", { reviewId }, { app: "mp-weaver", openid: w2.openid, reviewerToken });
        assert(!("weaverId" in blindCard));
        const fastRes = await s.cloudInvokeRaw("reviewer.decide", { reviewId, verdict: "pass", dwellMs: 800 }, { app: "mp-weaver", openid: w2.openid, reviewerToken });
        assert(!fastRes.json.ok && fastRes.json.code === "VALIDATION_ERROR");
        await sleep(2100);
        const badReject = await s.cloudInvokeRaw("reviewer.decide", { reviewId, verdict: "reject", partTags: [], dwellMs: 2200 }, { app: "mp-weaver", openid: w2.openid, reviewerToken });
        assert(!badReject.json.ok && badReject.json.code === "VALIDATION_ERROR");
        assert.equal((await s.cloudInvoke<{ reviewStatus: string }>("reviewer.decide", { reviewId, verdict: "exquisite", dwellMs: 2400 }, { app: "mp-weaver", openid: w2.openid, reviewerToken })).reviewStatus, "approved");

        const bagCode = w1.bagCodes.shift();
        assert(bagCode);
        assert.equal((await s.cloudInvoke<{ status: string }>("weaver.sealAndSubmit", { packageId: offerCard.packageId, bagStickerCode: bagCode, sealedPhotoFileId: "cloud://local/front-ok.png" }, { app: "mp-weaver", openid: w1.openid, nowUtcMs: yesterdayDaytimeCstMs() })).status, "ready_to_ship");

        await s.chaosSeed({ products: baseProducts, addresses: baseAddresses, orders: [sasaOrder(oidD2)], aftersales: [], parcels: [], shippingBills: [] });
        await s.wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: true, autopilotMode: "full_auto", maxFreightFen: 600 });
        const disp = await s.wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: w1.userId });
        const trackingNo = disp.json.data?.details?.find((d) => d.weaverId === w1.userId)?.trackingNos?.[0];
        assert(disp.ok && disp.json.data?.dispatchedWeavers === 1 && trackingNo);

        await s.chaosSeed({ mode: "replace", products: baseProducts, addresses: baseAddresses, orders: [], aftersales: [], parcels: [makeTwinParcel({ orderId: oidD2, trackingNo, pickedUp: true, signed: true })], shippingBills: [makeTwinBill({ billId: `BILL_D2_${oidD2}`, trackingNo, amountFen: 360 })] });
        assert((await s.wsApi("POST", "/api/workstation/reconcile")).json.ok);
        assert.equal((await s.cloudInvoke<{ packageStatus?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidD2 })).packageStatus, "signed");

        const adv = await fetchJson<{ ok: boolean; adminToken?: string }>(`${s.cloudOrigin}/__dev/time`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ advanceMs: 8 * 86400_000 }) });
        assert(adv.ok && adv.json.ok);
        clockAdvanced = true;
        if (adv.json.adminToken) s.adminToken = adv.json.adminToken; else await s.cloudLoginFreshAdmin();
        assert.equal((await s.cloudInvoke<{ packageStatus?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidD2 })).packageStatus, "settled_ready");

        // mp-buyer order + idempotencyKey double-tap + wxpay replay
        await s.cloudInvoke("admin.manageWeaverStatus", { userId: "usr_w_mp_02", acceptingOrders: true });
        await s.cloudInvoke("admin.upsertWeaverProfile", { userId: "usr_w_mp_02", phone: "13800002222", realName: "沈巧手", weaverNo: "JS26902", pool: "mp", acceptingOrders: true, sendAddress: { province: "江苏省", city: "苏州市", district: "吴中区", detail: "东吴北路 66 号" }, stockBySku: { "TZ-SASA-01": 3 } });
        const buyerOpenid = "oid_simd_buyer_d2";
        await s.cloudInvoke("auth.login", { phone: "13922008801", nickname: "D2买家" }, { app: "mp-buyer", openid: buyerOpenid });
        const buyerAddr = await s.cloudInvoke<{ _id: string }>("buyer.saveAddress", { contactName: "林买家", contactPhone: "13922008801", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 88 号", isDefault: true }, { app: "mp-buyer", openid: buyerOpenid });
        const idemKey = `idem_buyer_d2_${oidD2}`;
        const ord1 = await s.cloudInvoke<{ order: { _id: string } }>("buyer.createOrder", { productId: "prod_sasa_ready", receiverAddrId: buyerAddr._id, qty: 1, idempotencyKey: idemKey }, { app: "mp-buyer", openid: buyerOpenid });
        const ord2 = await s.cloudInvoke<{ order: { _id: string } }>("buyer.createOrder", { productId: "prod_sasa_ready", receiverAddrId: buyerAddr._id, qty: 1, idempotencyKey: idemKey }, { app: "mp-buyer", openid: buyerOpenid });
        assert.equal(ord2.order._id, ord1.order._id);

        const simPay = () => fetchJson<{ ok: boolean; data?: { packageId: string; alreadyProcessed: boolean } }>(`${s.cloudOrigin}/__dev/simulate-wxpay`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ orderId: ord1.order._id }) });
        assert((await simPay()).json.data?.packageId);
        assert.equal((await simPay()).json.data?.alreadyProcessed, true);

        const batch = await s.cloudInvoke<{ batchId: string; payeeCount: number; totalAmountFen: number }>("admin.exportBankPayoutCsv", {});
        assert(batch.batchId && batch.payeeCount >= 1 && batch.totalAmountFen > 0);
        const paid = await s.cloudInvoke<{ paidPayees: number; failedPayees: number }>("admin.confirmBankPayoutPaid", { batchId: batch.batchId });
        assert(paid.paidPayees >= 1 && paid.failedPayees === 0);
        await s.cloudDevCron("cron.dailySettleAndReconcile");
        const health = await s.cloudInvoke<{ checks: { ledgerReconcile: { metrics: { mismatchCount: number } } } }>("admin.systemHealthCheck", {});
        assert.equal(health.checks.ledgerReconcile.metrics.mismatchCount, 0);

        const ledgerAudit = verifyPersistedDoubleEntryLedger(s.cloudDbFile);
        assert.equal(ledgerAudit.unbalancedEntryIds.length, 0);
        assert.equal(ledgerAudit.accountDrifts.length, 0);
        return { reviewId, trackingNo, buyerOrderId: ord1.order._id, buyerDoubleTapSameOrder: true, payoutBatchId: batch.batchId, payoutTotalFen: batch.totalAmountFen, ledgerEntriesVerified: ledgerAudit.ledgerEntryCount, ledgerDriftFen: 0 };
      } finally {
        if (clockAdvanced) {
          const rst = await fetchJson<{ adminToken?: string }>(`${s.cloudOrigin}/__dev/time`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reset: true }) });
          if (rst.json.adminToken) s.adminToken = rst.json.adminToken; else await s.cloudLoginFreshAdmin();
          await s.wsApi("POST", "/api/workstation/config", { cloudAdminToken: s.adminToken });
        }
        await s.cloudInvoke("admin.manageWeaverStatus", { userId: w1.userId, creditScore: 120, acceptingOrders: true }).catch(() => {});
        await s.cloudInvoke("admin.manageWeaverStatus", { userId: "usr_w_mp_02", acceptingOrders: false }).catch(() => {});
        for (const w of weavers) await s.cloudInvoke("admin.manageWeaverStatus", { userId: w.userId, acceptingOrders: true }).catch(() => {});
      }
    });

    // D3: Real Concurrency Storm (7 Concurrent Requests + 2 Frontier WS Pushes)
    await run("D3", "Real Concurrency Storm (7 Concurrent Requests + 2 Frontier WS Pushes)", async () => {
      const s = stack!;
      await s.chaosReset();
      const w1 = weavers[0]!, oidStorm = makeOrderId(3, 1);
      await mkReady({ targetWeaver: w1, externalOrderId: oidStorm });
      await s.chaosSeed({ products: baseProducts, addresses: baseAddresses, orders: [sasaOrder(oidStorm)], aftersales: [], parcels: [], shippingBills: [] });
      await s.wsApi("POST", "/api/workstation/config", { autopilotEnabled: true, enableFrontierPush: true, enableAutoStockCruise: false, onlinePostDirectRpc: true, autopilotMode: "full_auto" });
      const wsLogStart = s.wsLogs.length;
      try {
        assert((await s.wsApi("POST", "/api/workstation/delta-probe")).json.ok);
        const crashRe = /Identifier\s+['"`]?\w+['"`]?\s+has already been declared|SyntaxError|Target closed|session closed|ECONNREFUSED|ego-browser\s+退出码|脚本执行超时/i;
        const calls = await Promise.all([
          s.wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto" }),
          s.wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto" }),
          s.wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto" }),
          s.wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true }),
          s.wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true }),
          s.wsApi("POST", "/api/workstation/reconcile"),
          s.wsApi("POST", "/api/workstation/self-check", { mode: "light", force: true }),
          s.chaosWsPush({ payload: { web_floating_notices: [{ notice_id: `notice_d3_1_${Date.now()}`, title: "新订单提醒", content: "您有 1 笔新的抖店待发货订单", template_code: "new_order", jump_url: "/ffa/morder/order/list" }] } }),
          s.chaosWsPush({ payload: { "230001": [{ id: `todo_d3_2_${Date.now()}`, content_struct: JSON.stringify({ todo_reminder: { todo_desc: "并发风暴测试待办提醒", todo_num: 3, jump_url: "/ffa/morder/order/list" } }) }] } }),
        ]);
        let okCount = 0, busyRejectCount = 0;
        const unexpected: string[] = [];
        for (const r of calls.slice(0, 7) as Array<Awaited<ReturnType<typeof s.wsApi>>>) {
          const msg = r.json.message ?? r.rawText;
          if (r.ok && r.json.ok) okCount++;
          else if (/工作站正忙/.test(msg)) busyRejectCount++;
          else unexpected.push(`HTTP ${r.status}: ${msg}`);
          if (crashRe.test(msg)) unexpected.push(`CRASH: ${msg}`);
        }
        await waitForCondition(async () => ((await s.wsStatus()).running ? null : true), { timeoutMs: 25_000, pollMs: 250, label: "Workstation idle after D3" });
        assert.equal(s.wsLogs.slice(wsLogStart).filter((l) => crashRe.test(l)).length, 0);
        assert.equal(unexpected.length, 0, JSON.stringify(unexpected));
        assert(okCount >= 1);

        let bookings = (await s.chaosState()).submittedOnlinePosts.filter((p) => p.orderIds.includes(oidStorm));
        assert(bookings.length <= 1);
        let followUpDispatched = false;
        if (bookings.length === 0) {
          assert((await s.wsApi("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: w1.userId })).json.ok);
          followUpDispatched = true;
          bookings = (await s.chaosState()).submittedOnlinePosts.filter((p) => p.orderIds.includes(oidStorm));
        }
        assert.equal(bookings.length, 1);
        const bookedTrack = bookings[0]!.trackingNos[0]!;
        assert.equal((await s.cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidStorm })).trackingNo, bookedTrack);
        return { stormOkCount: okCount, stormBusyRejectCount: busyRejectCount, followUpDispatched, bookingsForOrder: 1, trackingNo: bookedTrack, crashLogHits: 0 };
      } finally {
        await s.wsApi("POST", "/api/workstation/config", { autopilotEnabled: false });
      }
    });

    // D4: Address Lifecycle + Duplicate Block + 498/500 Alert + Visual Prefill + Lock-1
    await run("D4", "Address Lifecycle + Duplicate Block + 498/500 Alert + Visual Prefill + Lock-1", async () => {
      const s = stack!;
      await s.chaosReset();
      const w1 = weavers[0]!, oidD4 = makeOrderId(4, 1);
      await mkReady({ targetWeaver: w1, externalOrderId: oidD4 });
      await s.chaosSeed({ products: baseProducts, addresses: baseAddresses, orders: [sasaOrder(oidD4)], aftersales: [], parcels: [], shippingBills: [] });
      try {
        await s.chaosConfig({ duplicateAddressWeaverNo: w1.weaverNo });
        const beforePosts = (await s.chaosState()).submittedOnlinePosts.length;
        for (const onlinePostDirectRpc of [true, false]) {
          await s.wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc, autopilotMode: "full_auto" });
          const r = await s.wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: w1.userId });
          assert(r.ok && r.json.data?.dispatchedWeavers === 0 && (r.json.data.blockedExceptions ?? 0) >= 1, `D4.dupBlock(rpc=${onlinePostDirectRpc}): ${JSON.stringify(r)}`);
          assert.equal((await s.chaosState()).submittedOnlinePosts.length, beforePosts);
        }
        await s.wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: true });

        await s.chaosConfig({ duplicateAddressWeaverNo: null, extraDummyAddressCount: 493 });
        const capCheck = await s.wsApi<{ items: Array<{ id: string; status: string; summary: string }> }>("POST", "/api/workstation/self-check", { mode: "light", force: true });
        const capItem = capCheck.json.data?.items.find((i) => i.id === "address_book_capacity");
        const reportedSlots = Number(/(\d+)\/500/.exec(capItem?.summary ?? "")?.[1] ?? 0);
        assert(capItem && (capItem.status === "warn" || capItem.status === "fail") && reportedSlots >= 490, `D4.capacity: ${JSON.stringify(capCheck.json.data?.items)}`);
        await s.chaosConfig({ extraDummyAddressCount: 0 });

        const prefill = { alias: "D1-ZJ26299-预填演练", contactPhone: "13822001999", province: "浙江省", city: "嘉兴市", district: "南湖区", detail: "凌公塘路 299 号 3 单元" };
        const smartFillLine = `${prefill.alias} ${prefill.contactPhone} ${prefill.province}${prefill.city}${prefill.district}${prefill.detail}`;
        const prefillApiRes = await s.wsApi<WeaverAddressSyncResult>("POST", "/api/workstation/address-sync", { kind: "prefill_new", weaverId: w1.userId, weaverNo: "ZJ26299", ...prefill, smartFillLine });
        assert.equal(prefillApiRes.json.data?.readyForSmsInput, true, `D4.prefillApi: ${JSON.stringify(prefillApiRes)}`);

        const dryPrefill = await new BrowserSession().runExclusive("sim_d4_dry_prefill", (lockToken) =>
          createEgoCliTransport({ spaceName: EGO_SPACE_NAME, doudianOrigin: s.twin.origin, persistentSession: true })
            .executeAddressModalPrefill({ input: { ...prefill, smartFillLine, dryRunCloseModal: true }, locators: loadEffectiveLocators().writers.addressModal, lockToken }),
        );
        assert(dryPrefill.ok && dryPrefill.readback?.alias === prefill.alias && dryPrefill.readback.contactPhone === prefill.contactPhone && dryPrefill.readback.detail === prefill.detail && dryPrefill.readback.aftersaleRemark === "", `D4.dryPrefill: ${JSON.stringify(dryPrefill)}`);

        const del3Res = await s.wsApi<WeaverAddressSyncResult>("POST", "/api/workstation/address-sync", { kind: "verify_delete_3locks", weaverId: w1.userId, weaverNo: w1.weaverNo });
        assert.equal(del3Res.json.data?.safeToDelete, false, `D4.del3: ${JSON.stringify(del3Res)}`);
        const lock1Addr = await s.cloudInvokeRaw("admin.upsertWeaverProfile", { userId: w1.userId, phone: w1.phone, realName: w1.realName, weaverNo: w1.weaverNo, pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", sendAddress: { province: w1.province, city: w1.city, district: w1.district, detail: "非法改址测试 999 号" } });
        const lock1Demote = await s.cloudInvokeRaw("admin.upsertWeaverProfile", { userId: w1.userId, phone: w1.phone, realName: w1.realName, weaverNo: w1.weaverNo, pool: "mp", sendAddress: { province: w1.province, city: w1.city, district: w1.district, detail: w1.detail } });
        assert(!lock1Addr.json.ok && !lock1Demote.json.ok, `D4.lock1: addr=${JSON.stringify(lock1Addr.json)} demote=${JSON.stringify(lock1Demote.json)}`);
        return { dupBlockedRpc: true, dupBlockedDom: true, capacityStatus: capItem.status, capacityReportedSlots: reportedSlots, prefillReadback: dryPrefill.readback, delete3LocksBlocked: true, lock1AddressMutateRejectedCode: lock1Addr.json.code, lock1PoolDemoteRejectedCode: lock1Demote.json.code };
      } finally {
        await s.chaosConfig({ duplicateAddressWeaverNo: null, extraDummyAddressCount: 0 });
        await s.wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: true });
        await s.cleanupCloudOrders([oidD4], "D4 fixture cleanup");
      }
    });

    // D5: Partial Batch Fail + Carrier Compliance Notice + Over-Budget Freight + RPC 500 Fail-Closed
    await run("D5", "Partial Batch Fail + Carrier Compliance Notice + Over-Budget Freight + RPC 500 Fail-Closed", async () => {
      const s = stack!;
      await s.chaosReset();
      const [w1, w2, w3, w4] = weavers;
      assert(w1 && w2 && w3 && w4);
      const [oidOk, oidFail, oidNotice, oidFreight, oidRpc500] = [1, 2, 3, 4, 5].map((i) => makeOrderId(5, i)) as [string, string, string, string, string];
      await s.wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: true, autopilotMode: "full_auto", maxFreightFen: 600 });
      try {
        await mkReady({ targetWeaver: w1, externalOrderId: oidOk, province: "浙江省", city: "杭州市" });
        await mkReady({ targetWeaver: w1, externalOrderId: oidFail, province: "江苏省", city: "苏州市" });
        await s.chaosSeed({ products: baseProducts, addresses: baseAddresses, orders: [sasaOrder(oidOk, { province: "浙江省", city: "杭州市" }), sasaOrder(oidFail, { province: "江苏省", city: "苏州市" })], aftersales: [], parcels: [], shippingBills: [] });
        await s.chaosConfig({ partialSubmitFailOrderIds: [oidFail] });
        assert((await s.wsApi("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: w1.userId })).json.ok);

        const bookedPart = new Set((await s.chaosState()).submittedOnlinePosts.flatMap((p) => p.orderIds));
        assert(bookedPart.has(oidOk) && !bookedPart.has(oidFail));
        const cardOk = await s.cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidOk });
        const cardFail = await s.cloudInvoke<{ trackingNo?: string; packageStatus?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidFail });
        assert(cardOk.trackingNo && !cardFail.trackingNo && cardFail.packageStatus === "ready_to_ship");

        await s.chaosConfig({ partialSubmitFailOrderIds: [] });
        assert((await s.wsApi("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: w1.userId })).json.ok);
        assert((await s.wsApi("POST", "/api/workstation/reconcile")).json.ok);
        const counts = new Map<string, number>();
        for (const p of (await s.chaosState()).submittedOnlinePosts) for (const o of p.orderIds) counts.set(o, (counts.get(o) ?? 0) + 1);
        assert.equal(counts.get(oidOk), 1);
        assert.equal(counts.get(oidFail), 1);
        assert.equal((await s.cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidOk })).trackingNo, cardOk.trackingNo);
        const cardFailRec = await s.cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidFail });
        assert(cardFailRec.trackingNo);
        const unfinishedWal = fs.existsSync(s.wsWalPath) ? (JSON.parse(fs.readFileSync(s.wsWalPath, "utf8")) as WalEntryRecord[]).filter((e) => e.status === "submitting" || e.status === "pending_waybill_upload").length : 0;
        assert.equal(unfinishedWal, 0);

        // Table-driven Fail-Closed checks: carrier notice, over-budget freight, RPC 500
        const blockCases = [
          { w: w2, oid: oidNotice, patch: { carrierMatchNoticeByOrderId: { [oidNotice]: "该订单承诺顺丰包邮，韵达不满足承诺" } }, clear: { carrierMatchNoticeByOrderId: null }, allowHttpErr: false },
          { w: w3, oid: oidFreight, patch: { carrierQuotes: { yunda: { name: "韵达快递", costFen: 950 }, zhongtong: { name: "中通快递", costFen: 980 }, jd: { name: "京东物流", costFen: 1200 } } }, clear: { carrierQuotes: null }, allowHttpErr: false },
          { w: w4, oid: oidRpc500, patch: { rpcErrorOnPath: "/api/order/get_online_send_express_info" }, clear: { rpcErrorOnPath: null }, allowHttpErr: true },
        ];
        for (const c of blockCases) {
          await mkReady({ targetWeaver: c.w, externalOrderId: c.oid });
          await s.chaosSeed({ mode: "merge", orders: [sasaOrder(c.oid)] });
          await s.chaosConfig(c.patch);
          const before = (await s.chaosState()).submittedOnlinePosts.length;
          const r = await s.wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: c.w.userId });
          if (!c.allowHttpErr || (r.ok && r.json.ok && r.json.data)) {
            assert(r.ok && r.json.data?.dispatchedWeavers === 0 && (r.json.data.blockedExceptions ?? 0) >= 1);
          }
          assert.equal((await s.chaosState()).submittedOnlinePosts.length, before);
          await s.chaosConfig(c.clear);
          await s.cleanupCloudOrders([c.oid], "D5 block-case cleanup");
        }
        return { partialOkTrackingNo: cardOk.trackingNo, partialFailNotShippedInitially: true, partialFailRecoveredTrackingNo: cardFailRec.trackingNo, oidOkBookedCount: 1, oidFailBookedCount: 1, unfinishedWalAfterNaturalRecovery: 0, carrierNoticeBlocked: true, overBudgetFreightBlocked: true, rpc500FailClosed: true };
      } finally {
        await s.chaosConfig({ partialSubmitFailOrderIds: [], carrierMatchNoticeByOrderId: null, carrierQuotes: null, rpcErrorOnPath: null });
        await s.cleanupCloudOrders([oidFail, oidNotice, oidFreight, oidRpc500], "D5 final cleanup");
      }
    });

    // D6: Clock/Timezone CST Daily Schedule & RiskPause Boundary Torture (In-Process)
    await run("D6", "Clock/Timezone CST Daily Schedule & RiskPause Boundary Torture", runD6ClockAndScheduleTorture);

    // D7: All-4-Jump Zero-Click Export + .crdownload/.tmp Safety + Cooldown + SHA-256 Dedup
    await run("D7", "All-4-Jump Zero-Click Export + .crdownload/.tmp Safety + Cooldown + SHA-256 Dedup", async () => {
      const s = stack!;
      await s.chaosReset();
      const d7Orders = Array.from({ length: 4 }, (_, i) => {
        const st = SIM_STYLES[i % SIM_STYLES.length]!;
        return makeTwinOrder({ orderId: makeOrderId(7, i + 1), skuCode: st.skuCode, productId: st.productId, productName: st.name, paidFen: st.priceFen });
      });
      const d7Track = "YD770070001001";
      await s.chaosSeed({
        products: baseProducts, addresses: baseAddresses, orders: d7Orders,
        aftersales: [
          makeTwinAftersale({ aftersaleId: "AS_D7_01", orderId: d7Orders[3]!.shop_order_id, statusCode: 6, statusText: "待商家处理" }),
          makeTwinAftersale({ aftersaleId: "AS_D7_02", orderId: d7Orders[2]!.shop_order_id, statusCode: 27, statusText: "商家已拒绝", reason: "已按要求制作" }),
        ],
        parcels: [makeTwinParcel({ orderId: d7Orders[0]!.shop_order_id, trackingNo: d7Track, pickedUp: true })],
        shippingBills: [makeTwinBill({ billId: "BILL_D7_01", trackingNo: d7Track, amountFen: 410 })],
      });
      const crdownloadPath = path.join(s.hotFolderDir, "orders_downloading.xlsx.crdownload");
      const tmpPartPath = path.join(s.hotFolderDir, "temp_part.tmp");
      fs.writeFileSync(crdownloadPath, Buffer.from("PK\x03\x04PARTIAL_INCOMPLETE_BYTES_NOT_FINISHED"));
      fs.writeFileSync(tmpPartPath, Buffer.from("incomplete csv line,123"));
      const processedDir = path.join(s.hotFolderDir, "processed");
      const readExported = (savedPath: string) => {
        const base = path.basename(savedPath);
        const real = fs.existsSync(savedPath) ? savedPath : path.join(processedDir, base);
        const bytes = fs.readFileSync(real);
        assert(bytes.length > 0);
        return { base, bytes };
      };
      const trigger = (reportKind: string) => s.wsApi<{ ok: boolean; status: string; verifyType?: string; savedPath?: string }>("POST", "/api/workstation/export/trigger", { reportKind, lookbackDays: 7 });

      try {
        await s.chaosConfig({ exportGate: { reportKind: "orders", cooldown: true, message: "导出操作过于频繁，3分钟内只能导出一次，请稍后再试" } });
        const auditBeforeCd = (await s.chaosState()).auditLog.length;
        const srvCd = (await trigger("orders")).json.data;
        assert(srvCd && srvCd.ok === false && srvCd.status === "cooldown" && srvCd.verifyType === "cooldown");
        assert((await s.chaosState()).auditLog.slice(auditBeforeCd).some((e) => e.pathname === "/order/torder/checkIsAllowExport" && e.note === "export_gate_blocked"));

        await terminateProcess(s.wsProc, `workstation :${WORKSTATION_PORT}`);
        if (fs.existsSync(s.wsStatePath)) {
          const stJson = JSON.parse(fs.readFileSync(s.wsStatePath, "utf8")) as Record<string, unknown>;
          delete stJson.exportCooldownUntil;
          fs.writeFileSync(s.wsStatePath, JSON.stringify(stJson, null, 2), "utf8");
        }
        await s.spawnWorkstationProcess();

        await s.chaosConfig({ dirtyExportFixtures: true, exportGate: { reportKind: "orders", asyncPolls: 2 } });
        const auditBeforeOrd = (await s.chaosState()).auditLog.length;
        const expOrders = (await trigger("orders")).json.data;
        assert(expOrders?.status === "downloaded" && expOrders.savedPath);
        const orderPolls = (await s.chaosState()).auditLog.slice(auditBeforeOrd).filter((e) => e.pathname === "/order/torder/queryDownloadStatus").length;
        assert(orderPolls >= 2);
        const stOrders = await s.wsStatus();
        assert(stOrders.lastHotFolderScan?.errors.length === 0 && (stOrders.lastHotFolderScan.deferredUnpairedOrders.length ?? 0) >= 1);

        const expAfter = (await trigger("aftersales")).json.data;
        assert(expAfter?.status === "downloaded" && expAfter.savedPath);
        const stPair = await s.wsStatus();
        assert(stPair.lastHotFolderScan?.errors.length === 0 && stPair.lastHotFolderScan.committedOrders >= 4 && stPair.lastHotFolderScan.committedRefunds >= 2);

        const localCd = (await trigger("aftersales")).json.data;
        assert(localCd && localCd.ok === false && localCd.status === "cooldown");

        const expParcels = (await trigger("parcels")).json.data;
        assert(expParcels?.status === "downloaded" && expParcels.savedPath);
        assert(((await s.wsStatus()).lastHotFolderScan?.committedLogistics ?? 0) >= 1);

        const expBills = (await trigger("shipping_bills")).json.data;
        assert(expBills?.status === "downloaded" && expBills.savedPath);
        assert(((await s.wsStatus()).lastHotFolderScan?.committedBills ?? 0) >= 1);

        const files = [expOrders.savedPath, expAfter.savedPath, expParcels.savedPath, expBills.savedPath].map(readExported);
        for (const f of files) fs.writeFileSync(path.join(s.hotFolderDir, f.base), f.bytes);
        const rescan = (await s.wsApi<{ errors: string[]; skippedDuplicateFiles: number; committedOrders: number; committedRefunds: number; committedLogistics: number; committedBills: number }>("POST", "/api/workstation/csv-hotfolder/scan")).json.data;
        assert(rescan && rescan.errors.length === 0 && rescan.skippedDuplicateFiles === 4 && rescan.committedOrders === 0 && rescan.committedRefunds === 0 && rescan.committedLogistics === 0 && rescan.committedBills === 0);
        assert(fs.existsSync(crdownloadPath) && fs.existsSync(tmpPartPath));

        return { exportedFiles: files.map((f) => f.base), serverCooldownVerified: true, serverCooldownVerifyType: srvCd.verifyType, dirtyExportFixturesEnabled: true, ordersAsyncStatusPolls: orderPolls, committedOrders: stPair.lastHotFolderScan.committedOrders, committedRefunds: stPair.lastHotFolderScan.committedRefunds, aftersalesLocalCooldownStatus: localCd.status, rescanSkippedDuplicateFiles: rescan.skippedDuplicateFiles, tempFilesIgnoredWithZeroErrors: true };
      } finally {
        await s.chaosConfig({ exportGate: null, dirtyExportFixtures: false }).catch(() => {});
        try { fs.rmSync(crdownloadPath, { force: true }); fs.rmSync(tmpPartPath, { force: true }); } catch {}
        await s.cleanupCloudOrders(d7Orders.map((o) => o.shop_order_id), "D7 export cleanup");
      }
    });

    // D8: Security & Boundary Attack Matrix
    await run("D8", "Security & Boundary Attack Matrix (Origin / Token / WS / MP-Isolation / Content-Type)", async () => {
      const s = stack!, w1 = weavers[0]!;
      const evilWsHttp = await s.wsApi("GET", "/api/workstation/status", undefined, { origin: "https://attacker.evil" });
      const evilWsPost = await s.wsApi("POST", "/api/workstation/config", { maxFreightFen: 99999 }, { origin: "https://attacker.evil" });
      const evilWsUpgrade = await sendRawWsUpgrade({ host: "127.0.0.1", port: WORKSTATION_PORT, origin: "https://attacker.evil", token: s.wsToken });
      const missingTok = await s.wsApi("GET", "/api/workstation/status", undefined, { token: null });
      const wrongTok = await s.wsApi("POST", "/api/workstation/dispatch", { mode: "full_auto" }, { token: "wrong_tok_0000" });
      const wrongWsUpgrade = await sendRawWsUpgrade({ host: "127.0.0.1", port: WORKSTATION_PORT, token: "wrong_tok_0000" });
      assert.equal(evilWsHttp.status, 403); assert.equal(evilWsPost.status, 403); assert.equal(evilWsUpgrade.statusCode, 403);
      assert.equal(missingTok.status, 401); assert.equal(wrongTok.status, 401); assert.equal(wrongWsUpgrade.statusCode, 401);

      assert.throws(() => resolveAllowedDoudianOrigin("https://evil.example.com"), /不允许的抖店来源地址/);
      assert.throws(() => resolveAllowedDoudianOrigin(`http://192.168.1.99:${TWIN_PORT}`), /不允许的抖店来源地址/);
      assert.equal(resolveAllowedDoudianOrigin("https://fxg.jinritemai.com"), "https://fxg.jinritemai.com");
      assert.equal(resolveAllowedDoudianOrigin(`http://127.0.0.1:${TWIN_PORT}`), `http://127.0.0.1:${TWIN_PORT}`);

      for (const act of ["webhook.wxpay", "cron.dispatchTick", "admin.overview"] as const) {
        const mp = await s.cloudInvokeRaw(act, act === "webhook.wxpay" ? { orderId: "ord_fake", wxTransactionId: "wx_fake" } : {}, { app: "mp-weaver", openid: w1.openid, skipAdminToken: true });
        assert(!mp.json.ok && mp.json.code === "FORBIDDEN");
      }
      const textPlain = await fetchJson<{ ok?: boolean }>(`${s.cloudOrigin}/wxtz-api`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ action: "buyer.listCatalog", payload: {} }) }, 15_000);
      const evilCloud = await fetchJson(`${s.cloudOrigin}/wxtz-api`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://attacker.evil" }, body: JSON.stringify({ action: "buyer.listCatalog", payload: {} }) }, 15_000);
      assert((textPlain.status === 415 || textPlain.status === 400) && textPlain.json.ok === false);
      assert.equal(evilCloud.status, 403);

      return { wsEvilOriginHttpStatus: 403, wsEvilOriginUpgradeStatus: 403, wsMissingTokenStatus: 401, wsWrongTokenStatus: 401, wsWrongTokenUpgradeStatus: 401, doudianOriginGuardThrows: true, mpForbiddenActionsVerified: ["webhook.wxpay", "cron.dispatchTick", "admin.overview"], cloudTextPlainStatus: textPlain.status, cloudEvilOriginStatus: 403 };
    });
  } finally {
    if (stack) await stack.cleanup();
  }

  const allResults = stack ? stack.results : results;
  const totalMs = Math.round(performance.now() - suiteStartedAt);
  const requestedIds = ALL_SCENARIO_IDS.filter((id) => selected.has(id));
  const passed = allResults.filter((r) => r.ok).length;
  const allPassed = requestedIds.every((id) => allResults.some((r) => r.id === id && r.ok));
  console.log("\n=== Hyper-Simulation Suite D Report ===\n| ID | Status | Duration | Scenario |\n|---|---|---|---|");
  for (const r of allResults) console.log(`| ${r.id} | ${r.ok ? "PASS" : "FAIL"} | ${r.ms}ms | ${r.name} |`);
  console.log(`\nPassed: ${passed}/${requestedIds.length} | Total duration: ${totalMs}ms`);
  console.log("\nJSON_REPORT:\n" + JSON.stringify({
    suite: "hyper-sim-d", ok: allPassed, passed, total: requestedIds.length, totalMs, results: allResults,
    ...(!allPassed && stack ? { tailCloudLogs: stack.cloudLogs.slice(-25), tailWorkstationLogs: stack.wsLogs.slice(-25) } : {}),
  }, null, 2));
  if (!allPassed) process.exitCode = 1;
}

await main();
