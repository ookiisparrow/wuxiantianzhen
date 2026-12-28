import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { AUTO_RESHIP_MAX_COUNT, evaluateFourDispatchGates } from "@wxtz/shared";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { DOM_HELPERS_JS } from "../ego/inPageSnippets.ts";
import { SHARED_DOUDIAN_RULES_JS } from "../ego/sharedRulesSnippet.ts";
import { WorkstationTaskQueue } from "../taskQueue.ts";
import {
  makeGoodSnap, makeMockAdapter, makeMockCloud, makeOkCap, makeSubmitRes, makeTransport, withTempDir,
} from "./_helpers.ts";

test("Wave 7 [PR-05 #11]: pickBestCarrier & Gate 3 enforce 1-primary + 1-fallback carrier tier and only allowlist fallback when both are unreachable (never shunfeng)", () => {
  const ctx = vm.createContext({ globalThis: {} });
  ctx.globalThis = ctx;
  vm.runInContext(`${SHARED_DOUDIAN_RULES_JS}\n${DOM_HELPERS_JS}\nglobalThis.__pickBestCarrier = pickBestCarrier;`, ctx);
  const pick = ctx.__pickBestCarrier as (items: any[], inp: any, fallbackRaw?: boolean) => any;
  const items = [
    { code: "yunda", priceFen: 800 },
    { code: "zhongtong", priceFen: 750 },
    { code: "jtexpress", priceFen: 450 },
    { code: "yuantong", priceFen: 520 },
  ];
  const chosenReachable = pick(items, { primaryCarrier: "yunda", fallbackCarrier: "zhongtong", maxFreightFen: 600, targetOrderIds: ["6957000000000700001"] }, true);
  assert.equal(chosenReachable?.code, "yunda", "must return primary desiredMatched[0] so Gate 4 flags freight_over_limit instead of scattering");

  const chosenBothDown = pick(
    [{ code: "jtexpress", priceFen: 450 }, { code: "yuantong", priceFen: 520 }, { code: "shunfeng", priceFen: 350 }],
    { primaryCarrier: "yunda", fallbackCarrier: "zhongtong", maxFreightFen: 600, targetOrderIds: ["6957000000000700001"] },
    true,
  );
  assert.equal(chosenBothDown?.code, "jtexpress", "only when both primary and fallback are unreachable may cheapest in-budget allowlist carrier be chosen");

  const gateRejectScatter = evaluateFourDispatchGates({
    targetOrderIds: ["6957000000000700001"], selectedOrderIds: ["6957000000000700001"],
    weaverNo: "ZJ26701", matchedAddressOptions: ["D1-ZJ26701-林姨 浙江省杭州市"], selectedAddressText: "D1-ZJ26701-林姨 浙江省杭州市",
    selectedCarrierText: "极兔速递", primaryCarrier: "yunda", fallbackCarrier: "zhongtong",
    estimatedFreightFen: 450, maxFreightFen: 600, blockingAlerts: [],
  });
  assert.equal(gateRejectScatter.allGreen, false, "Gate 3 must reject jtexpress while primary/fallback remain reachable");

  const gatePassBothDown = evaluateFourDispatchGates({
    targetOrderIds: ["6957000000000700001"], selectedOrderIds: ["6957000000000700001"],
    weaverNo: "ZJ26701", matchedAddressOptions: ["D1-ZJ26701-林姨 浙江省杭州市"], selectedAddressText: "D1-ZJ26701-林姨 浙江省杭州市",
    selectedCarrierText: "极兔速递", primaryCarrier: "yunda", fallbackCarrier: "zhongtong",
    unavailableCarriers: ["yunda", "zhongtong"],
    estimatedFreightFen: 450, maxFreightFen: 600, blockingAlerts: [],
  });
  assert.equal(gatePassBothDown.allGreen, true, "Gate 3 must pass in-budget allowlist jtexpress when both primary and fallback are unavailable");

  const gateRejectSf = evaluateFourDispatchGates({
    targetOrderIds: ["6957000000000700001"], selectedOrderIds: ["6957000000000700001"],
    weaverNo: "ZJ26701", matchedAddressOptions: ["D1-ZJ26701-林姨 浙江省杭州市"], selectedAddressText: "D1-ZJ26701-林姨 浙江省杭州市",
    selectedCarrierText: "顺丰速运", primaryCarrier: "yunda", fallbackCarrier: "zhongtong",
    unavailableCarriers: ["yunda", "zhongtong"],
    estimatedFreightFen: 450, maxFreightFen: 600, blockingAlerts: [],
  });
  assert.equal(gateRejectSf.allGreen, false, "Gate 3 must still reject non-allowlist shunfeng even when both primary and fallback are unavailable");
});

test("Wave 7 [M4-06 D8c]: AUTO_RESHIP_MAX_COUNT=2 and executeAutoReshipTasks pre-quotes with expectedSenderAddress BEFORE cancelling live waybill", async () => {
  assert.equal(AUTO_RESHIP_MAX_COUNT, 2);
  let cancelCount = 0;
  let capturedExpectedAddr: any = null;
  const cloud = makeMockCloud({
    "admin.getCopilotStateSnapshot": () => ({
      autoReshipTasks: [{
        packageId: "pkg_w7_pq", externalOrderIds: ["6957000000000700002"],
        weaverId: "usr_w7", weaverNo: "ZJ26702", doudianAddressAlias: "D1-ZJ26702-林姨",
        expectedSenderAddress: { province: "浙江省", city: "杭州市", contactPhoneLast4: "7002" },
        trackingNo: "YD_LIVE_KEEP", failedCarrierCode: "yunda", excludedCarriers: ["yunda"], blockedCarriers: [],
        preferJdUrgentRelay: false, reason: "超 6 小时未揽收",
      }],
    }),
    "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
  });
  const transport = makeTransport({
    queryAftersalesByOrderIds: async () => makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", { data: { total: 0, items: [] } }),
    cancelOnlinePostPickup: async () => { cancelCount++; return { outcome: "cancelled", detail: "should not cancel" }; },
    executeOnlinePostGroup: async ({ input }) => {
      capturedExpectedAddr = input.expectedSenderAddress;
      assert.equal(input.dryRunReset, true, "pre-quote must run with dryRunReset: true before cancel");
      const overBudgetSnap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递", { estimatedFreightFen: 990 });
      return { ok: true, firstSnapshot: overBudgetSnap, secondSnapshot: overBudgetSnap, submitted: false, resetDone: true, capturedTrackingNos: [] };
    },
  });
  const driver = new DoudianEgoCdpDriver({ transport, cloud });
  const res = await driver.executeAutoReshipTasks();
  assert.deepEqual(capturedExpectedAddr, { province: "浙江省", city: "杭州市", contactPhoneLast4: "7002" });
  assert.equal(cancelCount, 0, "failed pre-quote must NEVER cancel the existing live waybill");
  assert.equal(res.failed, 1);
  assert.match(res.details[0]?.reason ?? "", /预检|运费|上限/);
});

test("Wave 7 [M5-07 & M6-04 & M6-05]: per-package cancel cooldown, cold-start cruise-before-dispatch, scheduled_csv captcha pause & dead_letter alert", async () => {
  // 1) M5-07: per-package cancel cooldown does not suppress a brand-new pending package
  let cancelRuns = 0;
  const nowMs = Date.parse("2026-12-16T15:35:00+08:00");
  const cloud = makeMockCloud({
    "admin.workstationHeartbeat": () => ({
      pendingCancelPickupCount: 1,
      pendingCancelPickupPackageIds: ["pkg_new_refund_2"],
    }),
    "admin.overview": () => ({ aftersaleCases: [] }),
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" }, dispatch: { douyinHorizonDays: 5 } }),
    "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
  });
  const events: string[] = [];
  const adapter = makeMockAdapter({
    async pullOrdersAndAftersales() {
      events.push("pull");
      return { driver: "ego_cdp", ordersCount: 0, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [] };
    },
    async executeDispatchWave() {
      events.push("dispatch");
      return { driver: "ego_cdp", dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 0, details: [] };
    },
  });
  const engine = new WorkstationAutopilotEngine({
    adapter: adapter as never,
    egoDriver: new DoudianEgoCdpDriver({ transport: makeTransport() }),
    cloud: cloud as never,
    nowFn: () => nowMs,
    deferAutostart: true,
    initialConfig: {
      autopilotEnabled: true, autopilotMode: "full_auto",
      cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "tok",
    },
  });
  try {
    // Seed 1 unrelated old package in cooldown; heartbeat reports pkg_new_refund_2 -> must STILL trigger auto-cancel!
    (engine as any).st.cancelPickupCooldownUntil.set("pkg_old_cooldown_1", nowMs + 60_000);
    (engine as any).runPendingAutoCancelsExclusive = async () => { cancelRuns++; };
    await engine.sendCloudHeartbeat();
    assert.equal(cancelRuns, 1, "cooldown on pkg_old_cooldown_1 must NOT suppress wakeup for pkg_new_refund_2");

    // 2) M6-04: cold-start requireInitialCruise runs pullOrdersAndAftersales BEFORE dispatch!
    const tick = await (engine as any).tickDailySchedule(nowMs, { requireInitialCruise: true });
    assert.equal(tick.triggered, "dispatch");
    assert.deepEqual(events.slice(0, 2), ["pull", "dispatch"], "cold start must pull orders BEFORE firing dispatch slot");
  } finally {
    engine.dispose();
  }

  // 3) M6-05: scheduled_csv needs_human_verify throws CAPTCHA_REQUIRED so taskQueue pauses instead of succeeded, and dead_letter triggers onDeadLetter
  await withTempDir("wxtz-w7-q-", async () => {
    const deadLetters: string[] = [];
    let syncAttempt = 0;
    const q = new WorkstationTaskQueue({
      queuePath: null,
      retryBackoffMs: [1],
      onDeadLetter: (task) => deadLetters.push(task.id),
      executor: async (task) => {
        if (task.kind === "sync_orders") {
          syncAttempt++;
          if (syncAttempt === 1) throw new Error("CAPTCHA_REQUIRED: 导出中心需要滑块验证");
          return { ok: true };
        }
        throw new Error("VALIDATION_ERROR: 永久性参数错误");
      },
    });
    const tCap = q.enqueue({ kind: "sync_orders", payload: {}, idempotencyKey: "w7-cap" });
    await q.drain();
    assert.equal(q.getSnapshot().tasks.find((t) => t.id === tCap.task.id)?.status, "paused_captcha");
    q.resume();
    const tDead = q.enqueue({ kind: "create_product", payload: {}, idempotencyKey: "w7-dead" });
    await q.drain();
    assert.equal(q.getSnapshot().tasks.find((t) => t.id === tDead.task.id)?.status, "dead_letter");
    assert.deepEqual(deadLetters, [tDead.task.id], "dead_letter transition must invoke onDeadLetter callback");
  });
});
