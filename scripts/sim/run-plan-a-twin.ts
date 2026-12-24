#!/usr/bin/env node
/**
 * Plan A High-Fidelity Live Simulation Runner (A1–A7).
 * Drives real workstation (:3889) + ego-browser + isolated dev-server (:3899)
 * against the Local Doudian Digital Twin (:3895).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DEFAULT_HOT_FOLDER_STABILITY_MS } from "../../packages/workstation/src/engine/cruiseAndStockOps.ts";
import { sleep, waitForCondition } from "./_lib/cloudSim.ts";
import {
  SIM_STYLES,
  makeOrderId,
  makeSimWeavers,
  makeTwinAddress,
  makeTwinAftersale,
  makeTwinBill,
  makeTwinOrder,
  makeTwinParcel,
  makeTwinProduct,
} from "./_lib/twinFixtures.ts";
import { bootstrapTwinStack } from "./_lib/twinStack.ts";

const TWIN_PORT = Number(process.env.WXTZ_PLAN_A_TWIN_PORT || 3895);
const CLOUD_PORT = Number(process.env.WXTZ_PLAN_A_CLOUD_PORT || 3899);
const WORKSTATION_PORT = Number(process.env.WXTZ_PLAN_A_WS_PORT || 3889);

type DispatchWaveApiData = {
  dispatchedWeavers: number;
  capturedWaybills: number;
  blockedExceptions: number;
  details?: Array<{ weaverId: string; weaverNo: string; outcome: string; trackingNos?: string[]; reason?: string }>;
};

async function main(): Promise<void> {
  const suiteStartedAt = performance.now();
  const stack = await bootstrapTwinStack({
    tag: "plan-a",
    twinPort: TWIN_PORT,
    cloudPort: CLOUD_PORT,
    workstationPort: WORKSTATION_PORT,
    egoSpaceName: "wxtz-digital-twin-sim",
    egoSessionId: "wxtz-digital-twin-sim",
    adminPasscode: "wxtz-plan-a-passcode-2026",
    operatorId: "usr_admin_plan_a",
    startWorkstation: false,
  });

  const weavers = makeSimWeavers({ idPrefix: "sim", noBase: 26100, phonePrefix: "1381100", addrPrefix: "addr_twin", streetBase: 100 });
  const baseProducts = SIM_STYLES.map((st) => makeTwinProduct({ productId: st.productId, skuId: st.skuId, skuCode: st.skuCode, title: st.name, priceFen: st.priceFen, stockNum: 30 }));
  const baseAddresses = weavers.map((w, i) => makeTwinAddress(w, i === 0));
  const sasaOrder = (orderId: string) => makeTwinOrder({ orderId, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件" });

  try {
    await stack.seedMomoStyleAndBind();
    await stack.seedWeavers(weavers, { dailyCapacityMin: 480, stickerQty: 8 });
    await stack.spawnWorkstationProcess();

    const { cloudInvoke, cleanupCloudOrders, wsApi, wsStatus, chaosReset, chaosSeed, chaosConfig, chaosCaptchaSolve, chaosWsPush, chaosState, runScenario, wsWalPath } = stack;
    const mkReady = (targetWeaver: (typeof weavers)[number], externalOrderId: string) =>
      stack.createReadyToShipPackageForWeaver(weavers, { targetWeaver, externalOrderId });

    // A1: Multiplexed Sweep + Delta Short-Circuit + Frontier WS & Reconnect Swap
    await runScenario("A1", "Multiplexed Sweep + Delta Short-Circuit + Frontier WS & Reconnect Swap", async () => {
      await chaosReset();
      const a1Orders = Array.from({ length: 15 }, (_, i) => {
        const st = SIM_STYLES[i % SIM_STYLES.length]!;
        return makeTwinOrder({ orderId: makeOrderId(1, i + 1), skuCode: st.skuCode, productId: st.productId, productName: st.name, paidFen: st.priceFen, createdAgoSec: 600 + i * 60 });
      });
      const a1Parcels = [
        makeTwinParcel({ orderId: makeOrderId(1, 901), trackingNo: "YD770010001001", pickedUp: false }),
        makeTwinParcel({ orderId: makeOrderId(1, 902), trackingNo: "YD770010001002", pickedUp: true }),
      ];
      const a1Bills = [
        makeTwinBill({ billId: "BILL_A1_01", trackingNo: "YD770010001001", amountFen: 380 }),
        makeTwinBill({ billId: "BILL_A1_02", trackingNo: "YD770010001002", amountFen: 420 }),
      ];
      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses.slice(0, 3),
        orders: a1Orders,
        aftersales: [
          makeTwinAftersale({ aftersaleId: "AS_A1_01", orderId: makeOrderId(1, 14), statusCode: 6, statusText: "待商家处理" }),
          makeTwinAftersale({ aftersaleId: "AS_A1_02", orderId: makeOrderId(1, 15), statusCode: 11, statusText: "待商家收货" }),
        ],
        parcels: a1Parcels,
        shippingBills: a1Bills,
      });

      const sweepRes = await wsApi<{ products: unknown[]; ordersCount: number; aftersalesCount: number; parcelsCount: number; billsCount: number; addressBook: { addresses: unknown[] }; authRedirectedPages: string[]; captchaPages: string[] }>("POST", "/api/workstation/sync-readonly");
      assert(sweepRes.ok && sweepRes.json.ok && sweepRes.json.data, `sync-readonly failed: ${sweepRes.rawText}`);
      const sweep = sweepRes.json.data;
      assert(sweep.products.length >= 3 && sweep.ordersCount >= 15 && sweep.aftersalesCount >= 2 && sweep.parcelsCount >= 2 && sweep.billsCount >= 2 && sweep.addressBook.addresses.length >= 3);
      assert.equal(sweep.authRedirectedPages.length, 0);
      assert.equal(sweep.captchaPages.length, 0);

      const sync1 = await wsApi<{ orders: { ordersCount: number; committedSummary?: { createdPackages: number } } }>("POST", "/api/workstation/sync-orders", { pullOnly: true });
      assert(sync1.ok && sync1.json.ok && sync1.json.data && sync1.json.data.orders.ordersCount >= 15 && (sync1.json.data.orders.committedSummary?.createdPackages ?? 0) >= 1);

      await chaosSeed({ products: baseProducts, addresses: baseAddresses, orders: [], aftersales: [], parcels: a1Parcels, shippingBills: a1Bills });
      const anchor = await wsApi<{ ok: boolean }>("POST", "/api/workstation/delta-probe");
      assert(anchor.ok && anchor.json.ok && anchor.json.data?.ok);
      const syncBaseline = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
      assert(syncBaseline.ok && syncBaseline.json.ok);

      const tDelta = performance.now();
      const sync2 = await wsApi<{ orders: { captureMetrics?: { deltaProbeShortCircuited?: boolean } } }>("POST", "/api/workstation/sync-orders", { pullOnly: true });
      const deltaElapsedMs = Math.round(performance.now() - tDelta);
      assert(sync2.ok && sync2.json.ok && sync2.json.data?.orders.captureMetrics?.deltaProbeShortCircuited === true);
      assert(deltaElapsedMs < 1500, `delta short-circuit took ${deltaElapsedMs}ms`);

      assert((await wsApi("POST", "/api/workstation/config", { autopilotEnabled: true, enableFrontierPush: true, enableAutoStockCruise: false })).json.ok);
      try {
        const installed = await waitForCondition(async () => {
          const st = await wsApi<{ installed: boolean; wsReadyState: number | null }>("GET", "/api/workstation/frontier/status");
          const cs = await chaosState();
          return st.ok && st.json.data?.installed && st.json.data.wsReadyState === 1 && cs.wsClientsCount >= 1 ? { wsClientsCount: cs.wsClientsCount } : null;
        }, { timeoutMs: 45_000, pollMs: 400, label: "Frontier listener installed" });

        const pushOrderId = makeOrderId(1, 501);
        const beforeLogsCount = (await wsStatus()).recentLogs.filter((l) => l.text.includes("Frontier")).length;
        await chaosWsPush({ payload: { web_floating_notices: [{ notice_id: `notice_ref_${pushOrderId}`, title: "买家退款申请提醒", content: `订单 ${pushOrderId} 买家申请售后退款`, template_code: "aftersale_apply", jump_url: "/ffa/maftersale/aftersale/list" }] } });

        const refundDrained = await waitForCondition(async () => {
          const snap = await wsStatus();
          const ev = (snap.frontierStatus?.recentEvents ?? []).find((e) => e.kind === "aftersale_alert" || e.summary.includes(pushOrderId) || /退款|售后/.test(e.summary));
          const woke = snap.recentLogs.some((l) => /收到抖店 Frontier (?:实时|售后高优)推送/.test(l.text)) || snap.recentLogs.filter((l) => l.text.includes("Frontier")).length > beforeLogsCount;
          return ev && woke ? ev : null;
        }, { timeoutMs: 45_000, pollMs: 400, label: "Frontier refund_notice drained" });

        await waitForCondition(async () => ((await wsStatus()).running ? null : true), { timeoutMs: 35_000, pollMs: 400, label: "Frontier wake pull settled" });
        await chaosWsPush({ cmd: "reconnect_swap" });
        await sleep(11_500);
        const postSwapDesc = "加急售后待处理提醒";
        await chaosWsPush({ payload: { "230001": [{ id: "todo_post_swap_01", content_struct: JSON.stringify({ todo_reminder: { todo_desc: postSwapDesc, todo_num: 7, jump_url: "/ffa/maftersale/aftersale/list" } }) }] } });

        const postSwapHit = await waitForCondition(async () => {
          const st = await wsApi<{ recentEvents: Array<{ summary: string; todoNum?: number }> }>("GET", "/api/workstation/frontier/status");
          return (st.json.data?.recentEvents ?? []).find((e) => e.summary.includes(postSwapDesc) || e.todoNum === 7) ?? null;
        }, { timeoutMs: 45_000, pollMs: 400, label: "Post-reconnect_swap todo_reminder" });

        return {
          sweepProducts: sweep.products.length, sweepOrders: sweep.ordersCount, sweepAftersales: sweep.aftersalesCount,
          sweepParcels: sweep.parcelsCount, sweepBills: sweep.billsCount, deltaShortCircuitMs: deltaElapsedMs,
          wsClientsCount: installed.wsClientsCount, refundEventKind: refundDrained.kind, postSwapSummary: postSwapHit.summary,
        };
      } finally {
        await wsApi("POST", "/api/workstation/config", { autopilotEnabled: false });
        await cleanupCloudOrders(a1Orders.map((o) => o.shop_order_id), "A1 fixture cleanup");
      }
    });

    // A2: Direct RPC Dispatch + 500ms Snapshot 2 Ambush + assist_fill DOM Dry-Run
    await runScenario("A2", "Direct RPC Dispatch + 500ms Snapshot 2 Ambush + assist_fill DOM Dry-Run", async () => {
      await chaosReset();
      const [oidControl, oidAmbushRefund, oidAmbushFreight, oidAmbushXinjiang, oidDryRun] = [1, 2, 3, 4, 5].map((i) => makeOrderId(2, i));
      const [w1, w2, w3, w4, w5] = weavers;
      assert(w1 && w2 && w3 && w4 && w5);
      for (const [w, oid] of [[w1, oidControl!], [w2, oidAmbushRefund!], [w3, oidAmbushFreight!], [w4, oidAmbushXinjiang!]] as const) {
        await mkReady(w, oid);
      }
      await chaosSeed({ products: baseProducts, addresses: baseAddresses, orders: [oidControl!, oidAmbushRefund!, oidAmbushFreight!, oidAmbushXinjiang!, oidDryRun!].map(sasaOrder), aftersales: [], parcels: [], shippingBills: [] });
      await wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: true, autopilotMode: "full_auto", maxFreightFen: 600 });

      await chaosConfig({ snapshot2Ambush: null });
      const fmtResp = (r: { status: number; json: { data?: unknown; message?: string }; rawText?: string }) =>
        JSON.stringify({ status: r.status, data: r.json.data, message: r.json.message, raw: r.rawText?.slice(0, 1500) });
      try {
        const ctrlRes = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: w1.userId });
        assert(ctrlRes.ok && ctrlRes.json.data?.dispatchedWeavers === 1 && ctrlRes.json.data.capturedWaybills === 1, `A2 ctrlRes failed: ${fmtResp(ctrlRes)}`);
        const controlTrackingNo = ctrlRes.json.data.details?.find((d) => d.weaverId === w1.userId)?.trackingNos?.[0];
        assert(controlTrackingNo, "control weaver missing trackingNo");
        assert.equal((await cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidControl })).trackingNo, controlTrackingNo);

        // 3 Ambush cases: refund, freight_jump (Snapshot 2), address_changed (Snapshot 2)
        await chaosConfig({ snapshot2Ambush: { orderId: oidAmbushRefund, kind: "refund" } });
        const amb1 = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: w2.userId });
        assert(amb1.ok && amb1.json.data?.dispatchedWeavers === 0 && amb1.json.data.blockedExceptions === 1, `A2 amb1 failed: ${fmtResp(amb1)}`);

        const auditBeforeFreight = (await chaosState()).auditLog.length;
        await chaosConfig({ snapshot2Ambush: { orderId: oidAmbushFreight, kind: "freight_jump", freightFen: 850, onSecondCallOnly: true } });
        const amb2 = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: w3.userId });
        assert(amb2.ok && amb2.json.data?.dispatchedWeavers === 0 && amb2.json.data.blockedExceptions === 1, `A2 amb2 failed: ${fmtResp(amb2)}`);
        const freightHits = (await chaosState()).auditLog.slice(auditBeforeFreight).filter((e) => e.pathname === "/api/order/get_online_send_express_info");
        assert(freightHits.length >= 2 && !freightHits[0]?.note?.includes("freight_jump") && freightHits.slice(1).some((e) => e.note?.includes("freight_jump=850")));

        const auditBeforeAddr = (await chaosState()).auditLog.length;
        await chaosConfig({ snapshot2Ambush: { orderId: oidAmbushXinjiang, kind: "address_changed" } });
        const amb3 = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: w4.userId });
        assert(amb3.ok && amb3.json.data?.dispatchedWeavers === 0 && amb3.json.data.blockedExceptions === 1, `A2 amb3 failed: ${fmtResp(amb3)}`);
        assert((await chaosState()).auditLog.slice(auditBeforeAddr).filter((e) => e.pathname === "/api/order/searchlist" && e.query.includes(oidAmbushXinjiang!)).length >= 2);
        assert.equal((await chaosState()).submittedOnlinePosts.length, 1);

        await chaosConfig({ snapshot2Ambush: null });
        await cleanupCloudOrders([oidAmbushRefund!, oidAmbushFreight!, oidAmbushXinjiang!], "A2 ambush cleanup");

        await mkReady(w5, oidDryRun!);
        await wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: false });
        const assistRes = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "assist_fill", singleWeaverId: w5.userId });
        assert(assistRes.ok && assistRes.json.data?.dispatchedWeavers === 0, `A2 assistRes failed: ${fmtResp(assistRes)}`);
        assert.equal(assistRes.json.data.details?.find((d) => d.weaverId === w5.userId)?.outcome, "assist_filled");

        const sc = await wsApi<{ dryRunReadback?: { allGatesGreen: boolean; submitted: boolean; resetDone: boolean; selectedCarrierText: string; estimatedFreightFen: number | null } }>("POST", "/api/workstation/self-check", { mode: "full", force: true });
        const drill = sc.json.data?.dryRunReadback;
        assert(drill && drill.allGatesGreen && !drill.submitted && drill.resetDone);
        assert.equal((await chaosState()).submittedOnlinePosts.length, 1);

        return { controlTrackingNo, blockedAmbushCount: 3, submittedOnlinePosts: 1, dryRunCarrier: drill.selectedCarrierText, dryRunFreightFen: drill.estimatedFreightFen, dryRunResetDone: drill.resetDone };
      } finally {
        await chaosConfig({ snapshot2Ambush: null }).catch(() => {});
        await wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: true }).catch(() => {});
        await cleanupCloudOrders([oidAmbushRefund!, oidAmbushFreight!, oidAmbushXinjiang!, oidDryRun!], "A2 cleanup").catch(() => {});
      }
    });

    // A3: Real SIGKILL (kill -9) Mid-Dispatch Crash & WAL Recovery
    await runScenario("A3", "Real SIGKILL (kill -9) Mid-Dispatch Crash & WAL Recovery", async () => {
      await chaosReset();
      const oidCrash = makeOrderId(3, 1);
      const w1 = weavers[0]!;
      await mkReady(w1, oidCrash);
      await chaosSeed({ products: baseProducts, addresses: baseAddresses, orders: [sasaOrder(oidCrash)], aftersales: [], parcels: [], shippingBills: [] });
      await wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: true, autopilotMode: "full_auto" });

      const beforePosts = (await chaosState()).submittedOnlinePosts.length;
      let sigkillSent = false;
      let killDone: Promise<void> = Promise.resolve();
      assert(stack.cloudProxy, "cloudProxy missing");
      const importHitsBefore = stack.cloudProxy.getActionHitCount("admin.importDouyinLogistics");
      stack.cloudProxy.armIntercept({
        action: "admin.importDouyinLogistics",
        onHit: () => {
          sigkillSent = true;
          const victim = stack.wsProc;
          if (victim && victim.exitCode === null) {
            killDone = new Promise<void>((r) => { victim.once("exit", () => r()); victim.kill("SIGKILL"); });
          }
        },
      });
      let dispatchErrored = false;
      let dispRes: unknown = null;
      try {
        const r = await wsApi("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: w1.userId });
        dispRes = { status: r.status, ok: r.ok, data: r.json.data, message: r.json.message, raw: r.rawText?.slice(0, 800) };
      } catch (err) {
        dispatchErrored = true;
        dispRes = { thrown: err instanceof Error ? err.message : String(err) };
      }
      stack.cloudProxy.disarm();
      const importHitsAfter = stack.cloudProxy.getActionHitCount("admin.importDouyinLogistics");
      const postsAfterCrashAttempt = (await chaosState()).submittedOnlinePosts.length;
      assert(
        sigkillSent && dispatchErrored,
        `A3 sigkill assertion failed: ${JSON.stringify({ sigkillSent, dispatchErrored, importHitsBefore, importHitsAfter, submittedOnlinePosts: postsAfterCrashAttempt, dispRes })}`,
      );
      await killDone;

      const postCrashTwin = await chaosState();
      assert.equal(postCrashTwin.submittedOnlinePosts.length, beforePosts + 1);
      const bookedTrackingNo = postCrashTwin.submittedOnlinePosts[beforePosts]?.trackingNos?.[0];
      assert(bookedTrackingNo);

      assert(fs.existsSync(wsWalPath));
      const walEntries = JSON.parse(fs.readFileSync(wsWalPath, "utf8")) as Array<{ weaverId: string; status: string }>;
      const pendingWal = walEntries.find((e) => e.weaverId === w1.userId && (e.status === "submitting" || e.status === "pending_waybill_upload"));
      assert(pendingWal);
      assert(!(await cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidCrash })).trackingNo);

      await stack.spawnWorkstationProcess();
      const recRes = await wsApi("POST", "/api/workstation/dispatch", { mode: "full_auto", singleWeaverId: w1.userId });
      assert(recRes.ok && recRes.json.ok);
      assert.equal((await chaosState()).submittedOnlinePosts.length, beforePosts + 1);
      const recCard = await cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidCrash });
      assert.equal(recCard.trackingNo, bookedTrackingNo);
      const stillPending = (JSON.parse(fs.readFileSync(wsWalPath, "utf8")) as Array<{ status: string }>).filter((e) => e.status === "submitting" || e.status === "pending_waybill_upload");
      assert.equal(stillPending.length, 0);
      return { walStatusAtCrash: pendingWal.status, recoveredTrackingNo: recCard.trackingNo, submittedOnlinePostsAfterRecovery: beforePosts + 1 };
    });

    // A4: Real TTGCaptcha Hanging fetch + Sentinel + riskPaused + Resume
    await runScenario("A4", "Real TTGCaptcha Hanging fetch + Sentinel + riskPaused + Resume", async () => {
      await chaosReset();
      await chaosSeed({ products: baseProducts, addresses: baseAddresses, orders: [sasaOrder(makeOrderId(4, 1))], aftersales: [], parcels: [], shippingBills: [] });
      assert((await wsApi("POST", "/api/workstation/delta-probe")).json.ok);
      await sleep(11_000);
      const pageGotoBefore = (await chaosState()).pageGotoCount;
      await chaosConfig({ captchaOnPath: "/api/order/searchlist", captchaSolved: false });

      try {
        const auditBeforeCap = (await chaosState()).auditLog.length;
        const capSentAt = Date.now();
        const tCap = performance.now();
        const cap1 = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
        const capDoneAt = Date.now();
        const capElapsedMs = Math.round(performance.now() - tCap);
        assert((!cap1.ok || !cap1.json.ok) && /CAPTCHA_REQUIRED|安全验证|滑块/i.test(cap1.json.message ?? cap1.rawText));
        const newAudit = (await chaosState()).auditLog.slice(auditBeforeCap).map((e) => ({ pathname: e.pathname, note: e.note, ts: e.ts }));
        const capTriggerHit = newAudit.find((e) => e.note === "captcha_triggered" || e.pathname.includes("/api/order/searchlist"));
        const sentinelDetectMs = capTriggerHit && typeof capTriggerHit.ts === "number" ? Math.max(0, capDoneAt - capTriggerHit.ts) : capElapsedMs;
        if (!(sentinelDetectMs < 10_000 && capElapsedMs < 40_000)) {
          const recentLogs = (await wsStatus()).recentLogs.slice(-15);
          assert.fail(`A4 captcha detection took sentinel=${sentinelDetectMs}ms total=${capElapsedMs}ms (sentAt=${capSentAt}): ${JSON.stringify({ msg: cap1.json.message ?? cap1.rawText?.slice(0, 300), newAudit, recentLogs })}`);
        }
        assert.equal((await wsStatus()).riskPaused?.kind, "captcha");

        const st1 = await chaosState();
        assert.equal(st1.pageGotoCount, pageGotoBefore);
        assert(st1.captchaTriggeredCount >= 1);

        const hitsBefore2 = st1.auditLog.filter((e) => e.pathname.includes("/api/order/searchlist")).length;
        const cap2 = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
        assert((!cap2.ok || !cap2.json.ok) && /CAPTCHA_REQUIRED|安全验证|滑块/i.test(cap2.json.message ?? cap2.rawText));
        const st2 = await chaosState();
        assert.equal(st2.auditLog.filter((e) => e.pathname.includes("/api/order/searchlist")).length, hitsBefore2);
        assert.equal(st2.pageGotoCount, pageGotoBefore);

        await chaosConfig({ captchaOnPath: null, captchaSolved: true });
        await chaosCaptchaSolve();
        await sleep(350);
        assert((await wsApi("POST", "/api/workstation/risk-pause/resume")).json.ok);
        assert(!(await wsStatus()).riskPaused);
        assert((await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true })).json.ok);
        return { sentinelDetectMs, totalElapsedMs: capElapsedMs, pageGotoBefore, pageGotoAfter: st2.pageGotoCount, captchaTriggeredCount: st1.captchaTriggeredCount, searchListHitsBlockedOn2ndCall: 0 };
      } finally {
        await chaosConfig({ captchaOnPath: null, captchaSolved: true }).catch(() => {});
        await chaosCaptchaSolve().catch(() => {});
        await wsApi("POST", "/api/workstation/risk-pause/resume").catch(() => {});
      }
    });

    // A5: Direct Cancel Pickup + Direct Stock Async 30001 & 400012 Halt
    await runScenario("A5", "Direct Cancel Pickup + Direct Stock Async 30001 & 400012 Halt", async () => {
      await chaosReset();
      const [oidUnpicked, oidPickedUp] = [makeOrderId(5, 1), makeOrderId(5, 2)];
      const [trackUnpicked, trackPickedUp] = ["YD770050001001", "YD770050001002"];
      await mkReady(weavers[0]!, oidUnpicked);
      await mkReady(weavers[1]!, oidPickedUp);
      await cloudInvoke("admin.importDouyinLogistics", { rows: [{ externalOrderId: oidUnpicked, trackingNo: trackUnpicked, carrierCode: "yunda" }, { externalOrderId: oidPickedUp, trackingNo: trackPickedUp, carrierCode: "yunda" }] });

      await chaosSeed({
        products: baseProducts, addresses: baseAddresses, orders: [], shippingBills: [],
        aftersales: [
          makeTwinAftersale({ aftersaleId: "AS_A5_01", orderId: oidUnpicked, statusCode: 12, statusText: "退款成功" }),
          makeTwinAftersale({ aftersaleId: "AS_A5_02", orderId: oidPickedUp, statusCode: 12, statusText: "退款成功" }),
        ],
        parcels: [
          makeTwinParcel({ orderId: oidUnpicked, trackingNo: trackUnpicked, pickedUp: false, onlineSendTrackStatus: "wait_collect", buttons: ["cancel_online_send"] }),
          makeTwinParcel({ orderId: oidPickedUp, trackingNo: trackPickedUp, pickedUp: true, onlineSendTrackStatus: "collected", buttons: ["view_detail"] }),
        ],
      });
      assert((await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true })).json.ok);
      const twinCancel = await chaosState();
      assert(twinCancel.cancelledTrackingNos.includes(trackUnpicked) && !twinCancel.cancelledTrackingNos.includes(trackPickedUp));
      const cardUn = await cloudInvoke<{ packageStatus?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidUnpicked });
      const cardPk = await cloudInvoke<{ packageStatus?: string; aftersaleState?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidPickedUp });
      assert.equal(cardUn.packageStatus, "cancelled_made");
      assert(cardPk.packageStatus === "shipped" || cardPk.aftersaleState === "in_transit_intercept");

      const plan = await cloudInvoke<Record<string, { totalSafeQty: number }>>("admin.liveSafeStockPlan", { doudianShopId: "D1" });
      const safe = (sku: string) => plan[sku]?.totalSafeQty ?? 10;
      const seedStocks = (sasaDelta: number, papaDelta: number) => chaosSeed({
        products: SIM_STYLES.map((st, idx) => makeTwinProduct({ productId: st.productId, skuId: st.skuId, skuCode: st.skuCode, title: st.name, priceFen: st.priceFen, stockNum: safe(st.skuCode) + (idx === 0 ? sasaDelta : idx === 1 ? papaDelta : 0) })),
      });

      await seedStocks(25, 0);
      await chaosConfig({ stockBehavior: "async_30001" });
      const stockAsync = await wsApi<{ updated: number; readbackMismatches: string[] }>("POST", "/api/workstation/sync-stock", {});
      assert(stockAsync.ok && stockAsync.json.data?.updated === 1 && stockAsync.json.data.readbackMismatches.length === 0);
      const twinAsync = await chaosState();
      assert(twinAsync.stockUpdates.some((u) => u.productId === "3700000001" && u.async && u.targetStock === safe("TZ-SASA-01")));
      assert(twinAsync.auditLog.some((e) => e.pathname === "/product/tproduct/checkReqComplete"));

      await seedStocks(0, 25);
      await chaosConfig({ stockBehavior: "rate_limit_400012" });
      const stock400 = await wsApi("POST", "/api/workstation/sync-stock", {});
      assert((!stock400.ok || !stock400.json.ok) && /CAPTCHA_REQUIRED|安全验证|400012/i.test(stock400.json.message ?? stock400.rawText));
      assert.equal((await wsStatus()).riskPaused?.kind, "captcha");

      await chaosConfig({ stockBehavior: "ok" });
      await wsApi("POST", "/api/workstation/risk-pause/resume");
      return { cancelledTrackingNos: twinCancel.cancelledTrackingNos, unpickedCloudStatus: cardUn.packageStatus, pickedUpCloudAftersaleState: cardPk.aftersaleState, sku1Async30001TargetStock: safe("TZ-SASA-01"), checkReqCompletePolled: true, sku2HaltedOn400012: true };
    });

    // A6: Zero-Click Export Center + Hot-Folder Atomic Ingest + sms Fail-Closed
    await runScenario("A6", "Zero-Click Export Center + Hot-Folder Atomic Ingest + sms Fail-Closed", async () => {
      await chaosReset();
      const a6Orders = Array.from({ length: 6 }, (_, i) => {
        const st = SIM_STYLES[i % SIM_STYLES.length]!;
        return makeTwinOrder({ orderId: makeOrderId(6, i + 1), skuCode: st.skuCode, productId: st.productId, productName: st.name, paidFen: st.priceFen });
      });
      await chaosSeed({ products: baseProducts, addresses: baseAddresses, orders: a6Orders, aftersales: [], parcels: [makeTwinParcel({ orderId: makeOrderId(6, 1), trackingNo: "YD770060001001", pickedUp: true })], shippingBills: [] });

      const backdatePastStability = (filePath: string) => {
        if (!fs.existsSync(filePath)) return;
        const past = new Date(Date.now() - DEFAULT_HOT_FOLDER_STABILITY_MS - 1_000);
        fs.utimesSync(filePath, past, past);
      };
      const expOrders = (await wsApi<{ status: string; savedPath?: string }>("POST", "/api/workstation/export/trigger", { reportKind: "orders", lookbackDays: 7 })).json.data;
      assert(expOrders?.status === "downloaded" && expOrders.savedPath);
      const scopedHotDir = path.dirname(expOrders.savedPath);
      const processedDir = path.join(scopedHotDir, "processed");
      const resolveExported = (savedPath: string) => (fs.existsSync(savedPath) ? savedPath : path.join(processedDir, path.basename(savedPath)));
      const ordersBytes = fs.readFileSync(resolveExported(expOrders.savedPath));
      assert(ordersBytes.length > 0);

      const expParcels = (await wsApi<{ status: string; savedPath?: string }>("POST", "/api/workstation/export/trigger", { reportKind: "parcels", lookbackDays: 7 })).json.data;
      assert(expParcels?.status === "downloaded" && expParcels.savedPath);
      const parcelsBytes = fs.readFileSync(resolveExported(expParcels.savedPath));
      const isDeflateXlsx = parcelsBytes.length >= 4 && parcelsBytes[0] === 0x50 && parcelsBytes[1] === 0x4b && parcelsBytes[2] === 0x03 && parcelsBytes[3] === 0x04;
      assert(isDeflateXlsx, "Expected PK header on parcels .xlsx");

      const pairCsvPath = path.join(scopedHotDir, "aftersales_pair_a6.csv");
      const pairCsvContent = `\uFEFF售后单号,子订单编号,售后状态,退款原因\nAS_A6_PAIR_01,${makeOrderId(6, 999)},售后关闭,配对核验\n`;
      fs.writeFileSync(pairCsvPath, pairCsvContent, "utf8");
      backdatePastStability(expOrders.savedPath);
      backdatePastStability(expParcels.savedPath);
      backdatePastStability(pairCsvPath);
      const scan1 = (await wsApi<{ committedOrders: number; committedLogistics: number; errors: string[] }>("POST", "/api/workstation/csv-hotfolder/scan")).json.data;
      assert(scan1 && scan1.errors.length === 0 && scan1.committedOrders >= 6, `A6 scan1 unexpected: ${JSON.stringify(scan1)}`);

      const dupOrdersPath = path.join(scopedHotDir, path.basename(expOrders.savedPath));
      const dupParcelsPath = path.join(scopedHotDir, path.basename(expParcels.savedPath));
      fs.writeFileSync(dupOrdersPath, ordersBytes);
      fs.writeFileSync(pairCsvPath, pairCsvContent, "utf8");
      fs.writeFileSync(dupParcelsPath, parcelsBytes);
      backdatePastStability(dupOrdersPath);
      backdatePastStability(pairCsvPath);
      backdatePastStability(dupParcelsPath);
      const scan2 = (await wsApi<{ skippedDuplicateFiles: number; committedOrders: number; committedLogistics: number }>("POST", "/api/workstation/csv-hotfolder/scan")).json.data;
      assert(scan2 && scan2.skippedDuplicateFiles >= 3 && scan2.committedOrders === 0 && scan2.committedLogistics === 0, `A6 scan2 unexpected: ${JSON.stringify(scan2)}`);

      await chaosConfig({ exportGate: { reportKind: "aftersales", verifyType: "sms", message: "需要短信验证" } });
      const auditBeforeSms = (await chaosState()).auditLog.length;
      const expAfter = (await wsApi<{ ok: boolean; status: string; verifyType?: string }>("POST", "/api/workstation/export/trigger", { reportKind: "aftersales", lookbackDays: 7 })).json.data;
      assert(expAfter && expAfter.ok === false && expAfter.status === "needs_human_verify" && expAfter.verifyType === "sms");
      const smsHits = (await chaosState()).auditLog.slice(auditBeforeSms).filter((e) => e.pathname.includes("/shopuser/aftersale/export")).length;
      assert(smsHits <= 2);

      await chaosConfig({ exportGate: null });
      await wsApi("POST", "/api/workstation/risk-pause/resume");
      return { ordersExportFile: path.basename(expOrders.savedPath), parcelsXlsxFile: path.basename(expParcels.savedPath), parcelsIsDeflateXlsx: isDeflateXlsx, committedOrders: scan1.committedOrders, dedupSkippedFiles: scan2.skippedDuplicateFiles, smsGateStatus: expAfter.status, smsGateVerifyType: expAfter.verifyType, smsGateHits: smsHits };
    });

    // A7: CSRF 10010 Auto-Refresh + 10008 AUTH_EXPIRED Halt
    await runScenario("A7", "CSRF 10010 Auto-Refresh + 10008 AUTH_EXPIRED Halt", async () => {
      await chaosReset();
      await chaosSeed({ products: baseProducts, addresses: baseAddresses, orders: [sasaOrder(makeOrderId(7, 1))], aftersales: [], parcels: [], shippingBills: [] });

      const stBefore = await chaosState();
      await chaosConfig({ csrfRotateOnce: true, authExpired: false });
      assert((await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true })).json.ok);
      const stAfter = await chaosState();
      const slice = stAfter.auditLog.slice(stBefore.auditLog.length);
      const saw10010 = slice.some((e) => String(e.note ?? "").startsWith("csrf_rotate_once_10010"));
      const idxRotate = slice.findIndex((e) => e.pathname === "/common/index/index");
      const postRotate = idxRotate >= 0 ? slice.slice(idxRotate + 1) : [];
      const postRetrySucceeded = idxRotate >= 0 && !postRotate.some((e) => String(e.note ?? "").startsWith("csrf_strict_reject_10010")) && postRotate.some((e) => e.method === "POST" && e.status === 200 && !String(e.note ?? "").includes("csrf"));
      assert(saw10010 && idxRotate >= 0 && stAfter.csrfToken !== stBefore.csrfToken && postRetrySucceeded);

      const auditBeforeAuth = stAfter.auditLog.length;
      await chaosConfig({ authExpired: true, csrfRotateOnce: false });
      const authSync = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
      assert((!authSync.ok || !authSync.json.ok) && /AUTH_EXPIRED|登录已失效|登录失效/i.test(authSync.json.message ?? authSync.rawText));
      assert.equal((await wsStatus()).riskPaused?.kind, "auth_expired");

      const pathCounts = new Map<string, number>();
      for (const e of (await chaosState()).auditLog.slice(auditBeforeAuth)) {
        if (e.pathname) pathCounts.set(e.pathname, (pathCounts.get(e.pathname) ?? 0) + 1);
      }
      const maxHitsPerPath = Math.max(0, ...pathCounts.values());
      assert(maxHitsPerPath <= 2);

      await chaosConfig({ authExpired: false });
      await wsApi("POST", "/api/workstation/risk-pause/resume");
      return { saw10010, strictCsrfValidation: true, csrfRefreshedViaCommonIndex: true, csrfRetryPostSucceeded: postRetrySucceeded, csrfTokenBefore: stBefore.csrfToken, csrfTokenAfter: stAfter.csrfToken, authExpiredRiskPaused: "auth_expired", maxHitsPerPathOnAuthExpired: maxHitsPerPath };
    });
  } finally {
    await stack.cleanup();
  }

  const totalMs = Math.round(performance.now() - suiteStartedAt);
  const passed = stack.results.filter((r) => r.ok).length;
  const allPassed = ["A1", "A2", "A3", "A4", "A5", "A6", "A7"].every((id) => stack.results.some((r) => r.id === id && r.ok));
  console.log("\n=== Plan A High-Fidelity Digital Twin Simulation Report ===");
  console.log("| ID | Status | Duration | Scenario |\n|---|---|---|---|");
  for (const r of stack.results) console.log(`| ${r.id} | ${r.ok ? "PASS" : "FAIL"} | ${r.ms}ms | ${r.name} |`);
  console.log(`\nTotal: ${passed}/${stack.results.length} passed in ${totalMs}ms (overall=${allPassed ? "PASS" : "FAIL"})\n`);
  console.log(JSON.stringify({ suite: "plan-a-doudian-digital-twin", ok: allPassed, passed, total: stack.results.length, totalMs, results: stack.results }, null, 2));
  if (!allPassed) {
    if (stack.wsLogs.length) console.error("\n--- Recent Workstation Logs ---\n" + stack.wsLogs.slice(-25).join("\n"));
    if (stack.cloudLogs.length) console.error("\n--- Recent Cloud Logs ---\n" + stack.cloudLogs.slice(-25).join("\n"));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("[plan-a] Fatal runner error:", err);
  process.exitCode = 1;
});
