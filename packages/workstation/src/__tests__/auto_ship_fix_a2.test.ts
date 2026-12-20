import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { isAuthExpiredError, toOutboundDoudianOrderId, type DoudianDeltaProbeSnapshot } from "@wxtz/shared";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import {
  createEgoCliTransport,
  parseDeltaProbeBodies,
  processRpcBookingResult,
} from "../egoDriver.ts";
import {
  DispatchWalStuckError,
  loadDispatchCheckpoints,
  removeDispatchCheckpoint,
  saveDispatchCheckpoints,
  upsertDispatchCheckpoint,
} from "../stateStore.ts";
import { runDispatchWaveWriter } from "../writers/dispatchWriter.ts";
import {
  createFakeEgoBin,
  makeAftersaleJson,
  makeCapture,
  makeCaptureByRoute,
  makeDispatchGroup,
  makeGoodSnap,
  makeMockCloud,
  makeOrderJson,
  makeParcelJson,
  makeSubmitRes,
  makeTransport,
  withTempDir,
  withTestBrowserLock,
} from "./_helpers.ts";

const LOCAL_DOUDIAN = "http://127.0.0.1:3905";
const LOCAL_CLOUD = "http://127.0.0.1:3880/wxtz-api";

test("[P0-01] processRpcBookingResult & dispatchWriter & isAuthExpiredError classify all auth/captcha signals accurately", async () => {
  // 1) bookRes.authRedirected / captchaDetected -> forced prefix & flags
  const authBook = processRpcBookingResult(
    ["6948000000000000001"],
    undefined,
    { ok: false, authRedirected: true, reason: "http_401" },
  );
  assert.equal(authBook.ok, false);
  assert.equal(authBook.submitted, false);
  assert.equal(authBook.ambiguous, true);
  assert.equal(authBook.authRedirected, true);
  assert.match(authBook.error ?? "", /^AUTH_EXPIRED:\s/);

  const capBook = processRpcBookingResult(
    ["6948000000000000001"],
    undefined,
    { ok: false, captchaDetected: true, reason: "vc_is_render_preflight" },
  );
  assert.equal(capBook.ok, false);
  assert.equal(capBook.submitted, false);
  assert.equal(capBook.ambiguous, false);
  assert.equal(capBook.outcome.status, "failed");
  assert.equal(capBook.captchaDetected, true);
  assert.match(capBook.error ?? "", /^CAPTCHA_REQUIRED:\s/);

  // 2) bookRes succeeded, verifyRes hit captcha/auth -> preserves submitted & waybills while forcing risk prefix & flag
  const verifyCap = processRpcBookingResult(
    ["6948000000000000001"],
    undefined,
    { ok: true, body: { code: 0, data: { success_deliver_list: [{ shop_order_id: "6948000000000000001", tracking_no: "YD1234567890" }] } } },
    { ok: false, captchaDetected: true, reason: "verify_data" },
  );
  assert.equal(verifyCap.ok, false);
  assert.equal(verifyCap.submitted, true);
  assert.equal(verifyCap.captchaDetected, true);
  assert.deepEqual(verifyCap.capturedTrackingNos, ["YD1234567890"]);
  assert.match(verifyCap.error ?? "", /^CAPTCHA_REQUIRED:\s/);

  const verifyAuth = processRpcBookingResult(
    ["6948000000000000001"],
    undefined,
    { ok: true, body: { code: 0, data: { success_deliver_list: [{ shop_order_id: "6948000000000000001", tracking_no: "YD1234567890" }] } } },
    { ok: false, authRedirected: true, reason: "biz_code_10008" },
  );
  assert.equal(verifyAuth.ok, false);
  assert.equal(verifyAuth.submitted, true);
  assert.equal(verifyAuth.authRedirected, true);
  assert.match(verifyAuth.error ?? "", /^AUTH_EXPIRED:\s/);

  // 3) isAuthExpiredError matches new auth signals and rejects captcha signals
  for (const sig of ["auth_login_page", "auth_redirected", "auth_html_response", "login_code_1", "biz_code_10005", "biz_code_10008", "biz_code_80200", "biz_code_80302", "http_401"]) {
    assert.equal(isAuthExpiredError(new Error(sig)), true, `expected isAuthExpiredError(${sig}) === true`);
  }
  for (const capSig of ["vc_is_render", "verify_data", "need_verify", "verify_type_slide", "captcha_html_response"]) {
    assert.equal(isAuthExpiredError(new Error(capSig)), false, `expected isAuthExpiredError(${capSig}) === false`);
  }

  // 4) dispatchWriter AUTH_SIGNAL_RE / CAPTCHA_SIGNAL_RE throw standardized prefixes
  const locators = loadEffectiveLocators();
  for (const [rawErr, expectedPrefix] of [
    ["vc_is_render_intercepted", /^CAPTCHA_REQUIRED:/],
    ["verify_data", /^CAPTCHA_REQUIRED:/],
    ["need_verify", /^CAPTCHA_REQUIRED:/],
    ["verify_type_2", /^CAPTCHA_REQUIRED:/],
    ["captcha_html_response", /^CAPTCHA_REQUIRED:/],
    ["auth_login_page", /^AUTH_EXPIRED:/],
    ["auth_redirected", /^AUTH_EXPIRED:/],
    ["auth_html_response", /^AUTH_EXPIRED:/],
    ["login_code_1", /^AUTH_EXPIRED:/],
    ["biz_code_10005", /^AUTH_EXPIRED:/],
    ["biz_code_10008", /^AUTH_EXPIRED:/],
    ["biz_code_80200", /^AUTH_EXPIRED:/],
    ["biz_code_80302", /^AUTH_EXPIRED:/],
    ["http_401", /^AUTH_EXPIRED:/],
  ] as const) {
    await assert.rejects(
      () =>
        withTestBrowserLock((lockToken) => runDispatchWaveWriter(
          {
            transport: makeTransport({
              async executeOnlinePostGroup({ input }) {
                const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
                return { ok: false, firstSnapshot: snap, secondSnapshot: snap, submitted: false, capturedTrackingNos: [], error: rawErr };
              },
            }),
            locators,
            lockToken,
            groups: [makeDispatchGroup()],
            liveRefundedOrderIds: [],
            primaryCarrier: "韵达快递",
            fallbackCarrier: "中通快递",
            maxFreightFen: 600,
          },
          { mode: "full_auto" },
        )),
      { message: expectedPrefix },
      `dispatchWriter should throw ${expectedPrefix} on ${rawErr}`,
    );
  }
});

test("[P0-01b & P1-02] Track B DOM phase3 polling & cancelOnlinePostPickup DOM fallback detect captcha/auth DOM", async () => {
  await withTempDir("wxtz-a2-dom-risk-", async (tmpDir) => {
    const fakeBin = createFakeEgoBin(
      tmpDir,
      "ego-dom-risk",
      `
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", async () => {
  const scenario = process.env.A2_DOM_SCENARIO || "phase3_captcha";
  globalThis.location = { href: scenario === "cancel_login" ? "https://fxg.jinritemai.com/login" : "http://127.0.0.1:3905/ffa/morder/logistics/online-post", origin: "http://127.0.0.1:3905" };
  globalThis.HTMLElement = class HTMLElement {};
  const vcEl = new globalThis.HTMLElement();
  vcEl.getBoundingClientRect = () => ({ width: 200, height: 200 });
  const submitBtn = {
    tagName: "BUTTON", disabled: false, textContent: "寄件并发货",
    getBoundingClientRect: () => ({ width: 100, height: 32 }),
    click() {},
  };
  const mockFetch = async (urlStr) => {
    const u = new URL(urlStr, "http://127.0.0.1:3905");
    if (u.pathname === "/api/order/searchPackageList") {
      return { ok: true, status: 200, url: u.href, redirected: false, headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ code: 0, data: [] }) };
    }
    return { ok: true, status: 200, url: u.href, redirected: false, headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ code: 0, data: {} }) };
  };
  globalThis.window = {
    __vc_is_render__: scenario === "phase3_captcha" || scenario === "cancel_captcha",
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    fetch: mockFetch,
    setInterval, clearInterval, setTimeout, clearTimeout,
  };
  globalThis.fetch = mockFetch;
  globalThis.document = {
    body: { innerText: scenario === "cancel_login" ? "扫码登录" : "" },
    querySelectorAll: (sel) => {
      if (String(sel).includes("captcha")) return (scenario === "phase3_captcha" || scenario === "cancel_captcha") ? [vcEl] : [];
      if (String(sel).includes("button")) return [submitBtn];
      return [];
    },
    querySelector: () => null,
  };
  const page = {
    url: async () => globalThis.location.href,
    goto: async () => {},
    cdp: async () => ({}),
    events: async () => [],
    evaluate: async (fn, arg) => fn(arg),
  };
  const sleep = async () => {};
  const space = { name: "wxtz-doudian-workstation", id: "sp1", pages: async () => [page], adopt: async () => page, finish: async () => {} };
  const listTaskSpaces = async () => [space];
  const taskSpace = async () => space;
  const claimTaskSpace = async () => space;
  const takeOverTaskSpace = async () => space;
  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
  // For phase3 only: bypass phase1 by checking if script is phase3 (contains "submitButtonRegex" and "cdpJsonBodies")
  await new AsyncFn("page", "sleep", "listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", s)(
    page, sleep, listTaskSpaces, taskSpace, claimTaskSpace, takeOverTaskSpace,
  );
});
`,
    );

    const transport = createEgoCliTransport({
      egoBinPath: fakeBin,
      persistentSession: false,
      doudianOrigin: LOCAL_DOUDIAN,
      getCloudEndpointUrl: () => LOCAL_CLOUD,
      rateBudget: { maxPer10s: 200, maxPer60s: 600, maxHeavyGoodsPer60s: 200 },
    });

    // Verify Track B phase3 script emits isVcDomActive + login URL check inside the waiting loop
    process.env.A2_DOM_SCENARIO = "cancel_captcha";
    const capCancel = await withTestBrowserLock((lockToken) => transport.cancelOnlinePostPickup!({
      externalOrderId: toOutboundDoudianOrderId("6948000000000000001"),
      weaverNo: "ZJ26108",
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
    }));
    assert.equal(capCancel.outcome, "cancel_failed");
    assert.match(capCancel.detail, /^CAPTCHA_REQUIRED:/);

    process.env.A2_DOM_SCENARIO = "cancel_login";
    const authCancel = await withTestBrowserLock((lockToken) => transport.cancelOnlinePostPickup!({
      externalOrderId: toOutboundDoudianOrderId("6948000000000000001"),
      weaverNo: "ZJ26108",
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
    }));
    assert.equal(authCancel.outcome, "cancel_failed");
    assert.match(authCancel.detail, /^AUTH_EXPIRED:/);

    // Also verify Track B phase3 execution directly when phase1 passes and phase3 loop detects captcha DOM
    const fakePhase3Bin = createFakeEgoBin(
      tmpDir,
      "ego-phase3-cap",
      `
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", async () => {
  const out = (s.match(/[^"'\\s]*wxtz-ego-res-[^"'\\s]*\\.json/) || [])[0];
  if (!out) return;
  if (!s.includes("cdpJsonBodies")) {
    const snap = {
      selectedOrderIds: ["6948000000000000001"],
      matchedAddressOptions: ["D1-ZJ26108-林姨 浙江省杭州市"],
      duplicateAddressDetected: false,
      verifiedUniqueAddressCount: 1,
      selectedAddressText: "D1-ZJ26108-林姨 浙江省杭州市",
      selectedCarrierText: "韵达快递",
      estimatedFreightFen: 420,
      perPackageFreightFen: [420],
      blockingAlerts: [],
      rowRefundedOrderIds: [],
    };
    fs.writeFileSync(out, JSON.stringify({ firstSnapshot: snap, secondSnapshot: snap, steps: ["ok"] }), "utf8");
    return;
  }
  globalThis.location = { href: "http://127.0.0.1:3905/ffa/morder/logistics/online-post", origin: "http://127.0.0.1:3905" };
  globalThis.HTMLElement = class HTMLElement {};
  const vcEl = new globalThis.HTMLElement();
  vcEl.getBoundingClientRect = () => ({ width: 200, height: 200 });
  const submitBtn = { tagName: "BUTTON", disabled: false, textContent: "寄件并发货", getBoundingClientRect: () => ({ width: 100, height: 32 }), click() {} };
  let evalCount = 0;
  globalThis.window = { __vc_is_render__: false, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) };
  globalThis.document = {
    body: { innerText: "6948000000000000001" },
    querySelectorAll: (sel) => {
      if (String(sel).includes("captcha")) return evalCount >= 2 ? [vcEl] : [];
      if (String(sel).includes("button")) return [submitBtn];
      return [];
    },
    querySelector: () => null,
  };
  const page = {
    cdp: async () => ({}),
    events: async () => [],
    evaluate: async (fn, arg) => {
      evalCount++;
      if (evalCount >= 2) globalThis.window.__vc_is_render__ = true;
      return fn(arg);
    },
  };
  const sleep = async () => {};
  const space = { name: "wxtz-doudian-workstation", id: "sp1", pages: async () => [page], adopt: async () => page, finish: async () => {} };
  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFn("page", "sleep", "listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", s)(
    page, sleep, async () => [space], async () => space, async () => space, async () => space,
  );
});
`,
    );
    const p3Transport = createEgoCliTransport({
      egoBinPath: fakePhase3Bin,
      persistentSession: false,
      doudianOrigin: LOCAL_DOUDIAN,
      getCloudEndpointUrl: () => LOCAL_CLOUD,
      rateBudget: { maxPer10s: 200, maxPer60s: 600, maxHeavyGoodsPer60s: 200 },
    });
    const domRes = await withTestBrowserLock((lockToken) => p3Transport.executeOnlinePostGroup({
      input: {
        weaverId: "usr_w1", weaverNo: "ZJ26108", doudianAddressAlias: "D1-ZJ26108-林姨",
        targetOrderIds: [toOutboundDoudianOrderId("6948000000000000001")], primaryCarrier: "韵达快递", fallbackCarrier: "中通快递",
        maxFreightFen: 600, knownRefundedOrderIds: [], mode: "full_auto", preferDirectRpc: false,
      },
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
    }));
    assert.equal(domRes.ok, false);
    assert.equal(domRes.submitted, false);
    assert.equal(domRes.captchaDetected, true);
    assert.match(domRes.error ?? "", /^CAPTCHA_REQUIRED:/);
    delete process.env.A2_DOM_SCENARIO;
  });
});

test("[P0-02] processRpcBookingResult reads fail_fetch_tracking_no_list and fails closed on empty code=0 response", () => {
  const failTrackList = processRpcBookingResult(
    ["6948000000000000001"],
    undefined,
    {
      ok: true,
      body: {
        code: 0,
        data: {
          fail_fetch_tracking_no_list: [{ shop_order_id: "6948000000000000001", fail_msg: "电子面单余额不足" }],
        },
      },
    },
  );
  assert.equal(failTrackList.ok, false);
  assert.equal(failTrackList.submitted, false);
  assert.equal(failTrackList.ambiguous, false);
  assert.deepEqual(failTrackList.failedOrderIds, ["6948000000000000001"]);
  assert.match(failTrackList.error ?? "", /电子面单余额不足/);

  const emptyCode0 = processRpcBookingResult(
    ["6948000000000000001"],
    undefined,
    { ok: true, body: { code: 0, data: {} } },
  );
  assert.equal(emptyCode0.ok, false);
  assert.equal(emptyCode0.submitted, false);
  assert.equal(emptyCode0.ambiguous, true);
});

test("[P0-03 & P1-04] dispatchWriter: humanConfirmed collision_high_risk, confirm_once accumulation, assist_fill break, and 2x failure circuit breaker", async () => {
  const locators = loadEffectiveLocators();
  const seen: Array<{ weaverId: string; mode: string }> = [];

  // 1) collision_high_risk with single-weaver humanConfirmed=true runs full_auto
  const resConfirmed = await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
    {
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) {
          seen.push({ weaverId: input.weaverId, mode: input.mode });
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, [`YD_${input.weaverNo}`]);
        },
      }),
      locators,
      lockToken,
      groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", riskLevel: "collision_high_risk" })],
      liveRefundedOrderIds: [],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
    },
    { mode: "full_auto", singleWeaverId: "usr_w1", humanConfirmed: true, interWeaverDelayMs: 0 },
  ));
  assert.deepEqual(seen, [{ weaverId: "usr_w1", mode: "full_auto" }]);
  assert.equal(resConfirmed.dispatchedWeavers, 1);

  // 2) confirm_once accumulates awaitingConfirmWeaverIds without breaking
  seen.length = 0;
  const resConfirm = await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
    {
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) {
          seen.push({ weaverId: input.weaverId, mode: input.mode });
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
          return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, awaitingHumanConfirm: true, capturedTrackingNos: [] };
        },
      }),
      locators,
      lockToken,
      groups: [
        makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948000000000000001"] }),
        makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: ["6948000000000000002"] }),
      ],
      liveRefundedOrderIds: [],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
    },
    { mode: "confirm_once", interWeaverDelayMs: 0 },
  ));
  assert.equal(resConfirm.awaitingConfirmWeaverId, "usr_w1");
  assert.deepEqual(resConfirm.awaitingConfirmWeaverIds, ["usr_w1", "usr_w2"]);
  assert.equal(seen.length, 2);

  // 3) assist_fill breaks after the 1st weaver
  seen.length = 0;
  const resAssist = await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
    {
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) {
          seen.push({ weaverId: input.weaverId, mode: input.mode });
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
          return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, capturedTrackingNos: [] };
        },
      }),
      locators,
      lockToken,
      groups: [
        makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948000000000000001"] }),
        makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: ["6948000000000000002"] }),
      ],
      liveRefundedOrderIds: [],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
    },
    { mode: "assist_fill", interWeaverDelayMs: 0 },
  ));
  assert.equal(seen.length, 1);
  assert.deepEqual(resAssist.details?.map((d) => d.outcome), ["assist_filled"]);

  // 4) Consecutive non-risk failure threshold (default 2): cloud blockedReason & freight_over_limit do NOT trip systemic breaker; success resets counter; 2nd consecutive systemic failure breaks
  seen.length = 0;
  const resBreaker = await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
    {
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) {
          seen.push({ weaverId: input.weaverId, mode: input.mode });
          if (input.weaverId === "usr_ok") return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD_OK"]);
          if (input.weaverId === "usr_f1") {
            const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递", { estimatedFreightFen: 950, perPackageFreightFen: [950] });
            return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, capturedTrackingNos: [] };
          }
          // Systemic address-mismatch / non-risk gate failure
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递", { matchedAddressOptions: [] });
          return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, capturedTrackingNos: [] };
        },
      }),
      locators,
      lockToken,
      groups: [
        makeDispatchGroup({ weaverId: "usr_cloud_blk", weaverNo: "ZJ26100", blockedReason: "not_synced" }),
        makeDispatchGroup({ weaverId: "usr_f1", weaverNo: "ZJ26101", orderIds: ["6948000000000000001"] }),
        makeDispatchGroup({ weaverId: "usr_ok", weaverNo: "ZJ26102", orderIds: ["6948000000000000002"] }),
        makeDispatchGroup({ weaverId: "usr_f2", weaverNo: "ZJ26103", orderIds: ["6948000000000000003"] }),
        makeDispatchGroup({ weaverId: "usr_f3", weaverNo: "ZJ26104", orderIds: ["6948000000000000004"] }),
        makeDispatchGroup({ weaverId: "usr_never", weaverNo: "ZJ26105", orderIds: ["6948000000000000005"] }),
      ],
      liveRefundedOrderIds: [],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
    },
    { mode: "full_auto", interWeaverDelayMs: 0 },
  ));
  assert.deepEqual(seen.map((s) => s.weaverId), ["usr_f1", "usr_ok", "usr_f2", "usr_f3"]);
  assert.equal(resBreaker.dispatchedWeavers, 1);
  assert.equal(resBreaker.blockedExceptions, 4);
  const f1Detail = resBreaker.details?.find((d) => d.weaverId === "usr_f1");
  assert.equal(f1Detail?.blockKind, "freight_over_limit");
  assert.equal(f1Detail?.suggestedFreightFen, 950);
});

test("[P0-04] onWeaverNotSubmitted cleans submitting WAL on explicit non-submit/abort without touching pending_waybill_upload", async () => {
  await withTempDir("wxtz-a2-p004-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal.json");
    upsertDispatchCheckpoint(walPath, {
      weaverId: "usr_keep", weaverNo: "ZJ26100", targetOrderIds: ["6948000000000000099"],
      status: "submitted", updatedAt: Date.now(),
    });
    // Guard test (SHOULD-1): pending_waybill_upload must NOT be deleted when DoudianEgoCdpDriver.onWeaverNotSubmitted runs
    const walGuard = path.join(tmpDir, "wal-guard.json");
    const driverGuard = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walGuard,
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_pending", weaverNo: "ZJ26105", orderIds: ["6948000000000000095"] })],
        }),
      }),
      transport: makeTransport({
        supportsPipelinedSubmitHook: true,
        capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          await beforeSubmitClick?.();
          assert.equal(loadDispatchCheckpoints(walGuard).find((c) => c.weaverId === "usr_pending")?.status, "submitting");
          // Simulate checkpoint already transitioned to pending_waybill_upload before explicit non-submit return
          upsertDispatchCheckpoint(walGuard, {
            weaverId: "usr_pending", weaverNo: "ZJ26105", targetOrderIds: ["6948000000000000095"],
            status: "pending_waybill_upload", updatedAt: Date.now(),
          });
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
          return { ok: false, firstSnapshot: snap, secondSnapshot: snap, submitted: false, ambiguous: false, capturedTrackingNos: [], error: "直连下单失败，错误码 100" };
        },
      }),
    });
    await driverGuard.executeDispatchWave({ mode: "full_auto" });
    assert.equal(loadDispatchCheckpoints(walGuard).find((c) => c.weaverId === "usr_pending")?.status, "pending_waybill_upload");

    const driver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948000000000000001"] })],
        }),
      }),
      transport: makeTransport({
        supportsPipelinedSubmitHook: true,
        capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          await beforeSubmitClick?.();
          assert.equal(loadDispatchCheckpoints(walPath).find((c) => c.weaverId === "usr_w1")?.status, "submitting");
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
          return { ok: false, firstSnapshot: snap, secondSnapshot: snap, submitted: false, ambiguous: false, capturedTrackingNos: [], error: "直连下单失败，错误码 100" };
        },
      }),
    });

    const res = await driver.executeDispatchWave({ mode: "full_auto" });
    assert.equal(res.blockedExceptions, 1);
    assert.equal(loadDispatchCheckpoints(walPath).some((c) => c.weaverId === "usr_w1"), false);
    assert.equal(loadDispatchCheckpoints(walPath).find((c) => c.weaverId === "usr_keep")?.status, "submitted");
    assert.equal(removeDispatchCheckpoint(walPath, "usr_nonexistent"), false);

    // Ambiguous failure must preserve submitting WAL
    const driverAmb = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_amb", weaverNo: "ZJ26102", orderIds: ["6948000000000000002"] })],
        }),
      }),
      transport: makeTransport({
        supportsPipelinedSubmitHook: true,
        capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          await beforeSubmitClick?.();
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
          return { ok: false, firstSnapshot: snap, secondSnapshot: snap, submitted: false, ambiguous: true, capturedTrackingNos: [], error: "结果未确认" };
        },
      }),
    });
    await driverAmb.executeDispatchWave({ mode: "full_auto" });
    assert.equal(loadDispatchCheckpoints(walPath).find((c) => c.weaverId === "usr_amb")?.status, "submitting");
  });
});

test("[P0-05 & P1-05] partial failure tracks failedOrderIds, avoids WAL deadlock, and unresolved parcelCenter backfill emits unresolvedWaybillOrderIds", async () => {
  // 1) processRpcBookingResult extracts failedOrderIds from product_item / shop_order_id
  const parsedPartial = processRpcBookingResult(
    ["6948000000000000001_1", "6948000000000000001_2"],
    { "6948000000000000001": ["6948000000000000001_1", "6948000000000000001_2"] },
    {
      ok: true,
      body: {
        code: 0,
        data: {
          success_deliver_list: [{ tracking_no: "YD1111111111", shop_order_list: [{ shop_order_id: "6948000000000000001", product_item: [{ item_order_id: "6948000000000000001_1" }] }] }],
          fail_deliver_list: [{ shop_order_id: "6948000000000000001", product_item: [{ item_order_id: "6948000000000000001_2" }], fail_msg: "地址超区" }],
        },
      },
    },
  );
  assert.equal(parsedPartial.ok, false);
  assert.equal(parsedPartial.submitted, true);
  assert.deepEqual(parsedPartial.failedOrderIds, ["6948000000000000001_2"]);
  assert.deepEqual(parsedPartial.capturedWaybills, [{ externalOrderId: "6948000000000000001_1", trackingNo: "YD1111111111" }]);

  // 2) Partial failure with failedOrderIds strips failed order from WAL and adds blocked detail
  await withTempDir("wxtz-a2-p005-", async (tmpDir) => {
    const wal1 = path.join(tmpDir, "wal1.json");
    const driver1 = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: wal1,
      waybillRetryDelaysMs: [0],
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948000000000000011", "6948000000000000012"] })],
        }),
        "admin.importDouyinLogistics": () => ({ shippedUpdated: 1 }),
      }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } } }),
        async executeOnlinePostGroup({ input }) {
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD111"], "韵达快递", {
            ok: false,
            capturedWaybills: [{ externalOrderId: "6948000000000000011", trackingNo: "YD111" }],
            failedOrderIds: ["6948000000000000012"],
            error: "本批次部分下单失败：超区",
          });
        },
      }),
    });
    const res1 = await driver1.executeDispatchWave({ mode: "full_auto" });
    assert.equal(res1.dispatchedWeavers, 1);
    assert.equal(res1.blockedExceptions, 1);
    assert.deepEqual(res1.details?.find((d) => d.outcome === "blocked")?.failedOrderIds, ["6948000000000000012"]);
    assert.equal(res1.unresolvedWaybillOrderIds, undefined);
    const cp1 = loadDispatchCheckpoints(wal1).find((c) => c.weaverId === "usr_w1");
    assert.equal(cp1?.status, "submitted");
    assert.deepEqual(cp1?.targetOrderIds, ["6948000000000000011"]);

    // 3) Partial failure WITHOUT failedOrderIds + truncated parcelCenter backfill -> stays pending_waybill_upload & reports unresolvedWaybillOrderIds
    const wal2 = path.join(tmpDir, "wal2.json");
    const driver2 = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: wal2,
      waybillRetryDelaysMs: [0],
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: ["6948000000000000021", "6948000000000000022"] })],
        }),
        "admin.importDouyinLogistics": () => ({ shippedUpdated: 1 }),
      }),
      transport: makeTransport({
        async capturePassiveJson({ pageUrl, directFetchKind }) {
          if (directFetchKind === "aftersaleList" || pageUrl.includes("aftersale")) {
            return makeCapture(pageUrl, [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { total: 0, data: { items: [] } } }]);
          }
          if (directFetchKind === "parcelCenter" || pageUrl.includes("parcel")) {
            return makeCapture(
              pageUrl,
              [{ url: "https://fxg.jinritemai.com/shopuser/power/getPackageList", status: 200, body: { data: { list: [makeParcelJson("YD222", ["6948000000000000022"])] } } }],
              { truncated: true, stopReason: "max_pages_reached" },
            );
          }
          return makeCapture(pageUrl);
        },
        async executeOnlinePostGroup({ input }) {
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD221"], "韵达快递", {
            ok: false,
            capturedWaybills: [{ externalOrderId: "6948000000000000021", trackingNo: "YD221" }],
            error: "本批次部分下单失败：未知原因",
          });
        },
      }),
    });
    const res2 = await driver2.executeDispatchWave({ mode: "full_auto" });
    assert.deepEqual(res2.unresolvedWaybillOrderIds, ["6948000000000000022"]);
    assert.equal(loadDispatchCheckpoints(wal2).find((c) => c.weaverId === "usr_w2")?.status, "pending_waybill_upload");
  });
});

test("[P0-06 & P0-10] fixed 30d aftersale window, >160 queryAftersalesByOrderIds chunking, parentExternalOrderId, and missing SKU Fail-Closed", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const queryChunks: string[][] = [];
  let fullScanCalled = 0;

  // 1) >160 orderIds chunked by 160 in executeDispatchWave
  const bigOrderIds = Array.from({ length: 205 }, (_, i) => `6948900000000000${String(i + 1).padStart(3, "0")}`);
  const drv = new DoudianEgoCdpDriver({
    initialSyncCursors: { aftersaleWatermarkSec: nowSec - 60 },
    cloud: makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({
        groups: [makeDispatchGroup({ weaverId: "usr_big", weaverNo: "ZJ26199", orderIds: bigOrderIds })],
      }),
    }),
    transport: makeTransport({
      async capturePassiveJson({ pageUrl, directFetchKind }) {
        if (directFetchKind === "aftersaleList") fullScanCalled++;
        return makeCapture(pageUrl);
      },
      async queryAftersalesByOrderIds(ids) {
        queryChunks.push([...ids]);
        return makeCapture("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list", [{
          url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200,
          body: { total: 0, data: { items: [] } },
        }]);
      },
      async executeOnlinePostGroup({ input }) {
        const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
        return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, capturedTrackingNos: [] };
      },
    }),
  });
  await drv.executeDispatchWave({ mode: "assist_fill" });
  assert.equal(fullScanCalled, 0);
  assert.deepEqual(queryChunks.map((c) => c.length), [160, 45]);

  // 2) runFullAftersaleScan uses 30d window and includes parentExternalOrderId
  let capturedAfterParams: { applyTimeStartSec?: number; stopBeforeEpochSec?: number } | undefined;
  let seenKnownRefunds: string[] = [];
  const drvNoQuery = new DoudianEgoCdpDriver({
    initialSyncCursors: { aftersaleWatermarkSec: nowSec - 60 },
    cloud: makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({
        groups: [makeDispatchGroup({ weaverId: "usr_p", weaverNo: "ZJ26101", orderIds: ["6948000000000000500_1"] })],
      }),
    }),
    transport: makeTransport({
      async capturePassiveJson(p) {
        if (p.directFetchKind === "aftersaleList") {
          capturedAfterParams = { applyTimeStartSec: p.applyTimeStartSec, stopBeforeEpochSec: p.stopBeforeEpochSec };
          return makeCapture(p.pageUrl, [{
            url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200,
            body: { total: 1, data: { items: [makeAftersaleJson("6948000000000000500", 6, {}, { sku_order_id: "6948000000000000500_1" })] } },
          }]);
        }
        return makeCapture(p.pageUrl);
      },
      async executeOnlinePostGroup({ input }) {
        seenKnownRefunds = [...input.knownRefundedOrderIds];
        const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
        return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, capturedTrackingNos: [] };
      },
    }),
  });
  await drvNoQuery.executeDispatchWave({ mode: "assist_fill" });
  assert.ok(Math.abs((capturedAfterParams?.applyTimeStartSec ?? 0) - (nowSec - 30 * 86400)) <= 5);
  assert.ok(Math.abs((capturedAfterParams?.stopBeforeEpochSec ?? 0) - (nowSec - 30 * 86400)) <= 5);
  assert.ok(seenKnownRefunds.includes("6948000000000000500"));
  assert.ok(seenKnownRefunds.includes("6948000000000000500_1"));

  // 3) P0-10: pullOrdersAndAftersales fails closed when skippedMissingSkuCount > 0
  let cloudCommitted = false;
  const drvMissingSku = new DoudianEgoCdpDriver({
    cloud: makeMockCloud({ "admin.commitDouyinCsv": () => { cloudCommitted = true; return {}; } }),
    transport: makeTransport({
      capturePassiveJson: makeCaptureByRoute({
        orders: { total: 1, data: [{ shop_order_id: "6948999000000000001", order_status: 2, pay_amount: 5800, product_item: [{ combo_num: 1, product_name: "无编码手工挂件" }] }] },
        aftersales: { data: { items: [] } },
      }),
    }),
  });
  const missingRes = await drvMissingSku.pullOrdersAndAftersales();
  assert.equal(missingRes.ordersCount, 0);
  assert.deepEqual(missingRes.missingSkuOrderIds, ["6948999000000000001"]);
  assert.equal(cloudCommitted, false);
});

test("[P0-07] delta probe runs without priorDeltaProbe, separates onDeltaProbe vs onSyncedDeltaProbe, checks biz codes & top-5 aftersale items", async () => {
  // 1) parseDeltaProbeBodies rejects non-zero biz codes and encodes top-5 items in latestAftersaleId
  const badCodeSnap = parseDeltaProbeBodies({
    bodies: {
      tabCnt: { ok: true, body: { code: 0, data: { stock_up: 0 } } },
      afCnt: { ok: true, body: { err_no: 10001, data: {} } },
      fastTag: { ok: true, body: { code: 0, data: { Total: 0 } } },
      afPeek: { ok: true, body: { code: 0, data: { items: [] } } },
    },
  }, Date.now());
  assert.equal(badCodeSnap.ok, false);

  const mkAfBody = (items: unknown[]) => ({
    code: 0,
    total: items.length,
    data: {
      items: items.map((x) => x),
    },
  });
  const snapA = parseDeltaProbeBodies({
    bodies: {
      tabCnt: { ok: true, body: { code: 0, data: { stock_up: 0 } } },
      afCnt: { ok: true, body: { code: 0, data: { wait_shop_audit_aggregate_count: 0 } } },
      fastTag: { ok: true, body: { code: 0, data: { Total: 0 } } },
      afPeek: {
        ok: true,
        body: mkAfBody([
          { after_sale_info: { after_sale_id: "AS_1", after_sale_status: 6, update_time: 100 } },
          { after_sale_info: { after_sale_id: "AS_2", after_sale_status: 6, update_time: 90 } },
        ]),
      },
    },
  }, Date.now());
  const snapB = parseDeltaProbeBodies({
    bodies: {
      tabCnt: { ok: true, body: { code: 0, data: { stock_up: 0 } } },
      afCnt: { ok: true, body: { code: 0, data: { wait_shop_audit_aggregate_count: 0 } } },
      fastTag: { ok: true, body: { code: 0, data: { Total: 0 } } },
      afPeek: {
        ok: true,
        body: mkAfBody([
          { after_sale_info: { after_sale_id: "AS_1", after_sale_status: 6, update_time: 100 } },
          { after_sale_info: { after_sale_id: "AS_2", after_sale_status: 12, update_time: 105 } },
        ]),
      },
    },
  }, Date.now());
  assert.equal(snapA.ok, true);
  assert.notEqual(snapA.latestAftersaleId, snapB.latestAftersaleId);

  // 2) pullOrdersAndAftersales runs probe without priorDeltaProbe and only calls onSyncedDeltaProbe after cloud commit succeeds
  let probeCalls = 0, liveSeen: DoudianDeltaProbeSnapshot | undefined, syncedSeen: DoudianDeltaProbeSnapshot | undefined;
  let failCloud = true;
  const driver = new DoudianEgoCdpDriver({
    cloud: makeMockCloud({
      "admin.commitDouyinCsv": () => {
        if (failCloud) throw new Error("CLOUD_COMMIT_FAIL");
        return { createdPackages: 1, mergedOrders: 0, cancelledPreMake: 0 };
      },
    }),
    transport: makeTransport({
      async runDeltaProbe() {
        probeCalls++;
        return { ok: true, checkedAt: Date.now(), stockUpOrders: 1, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 0, aftersaleAggregateTotal: 0, aftersaleListTotal: 0, latestAftersaleId: "" };
      },
      capturePassiveJson: makeCaptureByRoute({
        orders: { total: 1, data: [makeOrderJson("6948000000000000777")] },
        aftersales: { data: { items: [] } },
      }),
    }),
  });

  await assert.rejects(
    () => driver.pullOrdersAndAftersales({ onDeltaProbe: (s) => { liveSeen = s; }, onSyncedDeltaProbe: (s) => { syncedSeen = s; } }),
    /CLOUD_COMMIT_FAIL/,
  );
  assert.equal(probeCalls, 1);
  assert.ok(liveSeen);
  assert.equal(syncedSeen, undefined);

  failCloud = false;
  await driver.pullOrdersAndAftersales({ onDeltaProbe: (s) => { liveSeen = s; }, onSyncedDeltaProbe: (s) => { syncedSeen = s; } });
  assert.equal(probeCalls, 2);
  assert.ok(syncedSeen);
});

test("[P0-11 & P0-12] passive_cdp maxTotal=0 pagination/aftersale watermark disable + fetchAllAddresses keyword/normal_address_count", async () => {
  await withTempDir("wxtz-a2-p011-p012-", async (tmpDir) => {
    const fakeBin = createFakeEgoBin(
      tmpDir,
      "ego-p011-p012",
      `
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", async () => {
  const mode = process.env.A2_P11_MODE || "passive_hasmore";
  if (mode === "passive_hasmore" || mode === "passive_aftersale_nowm") {
    let pageIdx = -1;
    const mkBody = (idx) => mode === "passive_hasmore"
      ? { code: 0, data: { list: [{ id: idx + 1 }], has_more: true } }
      : { code: 0, data: { items: [{ after_sale_info: { after_sale_status: 6, update_time: 1000 }, order_info: { shop_order_id: "694800000000000000" + idx } }], total: 2 } };
    let clicked = 0;
    globalThis.location = { href: "http://127.0.0.1:3905/ffa/morder/order/list", origin: "http://127.0.0.1:3905" };
    globalThis.HTMLElement = class HTMLElement {};
    const nextBtn = {
      tagName: "BUTTON", disabled: false, textContent: "下一页",
      getBoundingClientRect: () => ({ width: 60, height: 24 }),
      querySelector: () => null,
      click() { clicked++; pageIdx++; },
    };
    globalThis.window = { __vc_is_render__: false, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) };
    globalThis.document = {
      body: { innerText: "" },
      querySelectorAll: (sel) => String(sel).includes("pagination-next") ? [nextBtn] : [],
      querySelector: () => null,
    };
    let evSentForPage = -1;
    const page = {
      goto: async () => { pageIdx = 0; },
      cdp: async (method, params) => {
        if (method === "Network.getResponseBody") {
          const idx = Number(String(params.requestId).replace("req_", ""));
          return { body: JSON.stringify(mkBody(idx)) };
        }
        return {};
      },
      events: async () => {
        if (pageIdx < 0 || evSentForPage === pageIdx) return [];
        evSentForPage = pageIdx;
        const reqId = "req_" + pageIdx;
        const url = mode === "passive_hasmore" ? "http://127.0.0.1:3905/api/order/searchlist?p=" + pageIdx : "http://127.0.0.1:3905/after_sale/pc/list?p=" + pageIdx;
        return [
          { method: "Network.responseReceived", params: { requestId: reqId, response: { url, status: 200 } } },
          { method: "Network.loadingFinished", params: { requestId: reqId } },
        ];
      },
      evaluate: async (fn, arg) => fn(arg),
    };
    const sleep = async () => {};
    const space = { name: "wxtz-doudian-workstation", id: "sp1", pages: async () => [page], adopt: async () => page, finish: async () => {} };
    const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
    await new AsyncFn("page", "sleep", "listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", s)(
      page, sleep, async () => [space], async () => space, async () => space, async () => space,
    );
    return;
  }

  // fetchAllAddresses keyword + abnormal_address_count test
  const mockFetch = async (urlStr) => {
    const u = new URL(urlStr, "http://127.0.0.1:3905");
    const jsonRes = (body) => ({
      ok: true, status: 200, url: u.href, redirected: false,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => JSON.stringify(body),
      json: async () => body,
    });
    if (u.pathname === "/api/order/getPackageConfig") return jsonRes({ code: 0, data: { package_config: { config_value: JSON.stringify({ auto_combine: false }) } } });
    if (u.pathname === "/api/order/searchlist") return jsonRes({ code: 0, data: [{ shop_order_id: "6948100000000000001", order_status: 2, receiver_info: { post_receiver: "A*", post_tel: "138****0000", post_addr: { province: "浙江省", city: "杭州市" } }, product_item: [{ item_order_id: "6948100000000000001" }] }], total: 1 });
    if (u.pathname === "/shopuser/tshopuser/getAfterSaleList") {
      const kw = u.searchParams.get("keyword") || "";
      if (kw) {
        // Keyword returns 1 matching row, but global normal_address_count=50! Must NOT mark truncated=true!
        return jsonRes({ code: 0, data: { normal_address_count: 50, abnormal_address_count: 5, address_list: [{ address_id: "1", user_name: "D1-ZJ26108-林姨", mobile: "13800000001" }] } });
      }
      // No keyword: 1 normal address + 5 abnormal addresses -> normal_address_count=1 must match rows.length=1 without truncation!
      return jsonRes({ code: 0, data: { normal_address_count: 1, abnormal_address_count: 5, address_list: [{ address_id: "1", user_name: "D1-OTHER-甲", mobile: "13800000001" }] } });
    }
    return jsonRes({ code: 0, data: {} });
  };
  globalThis.location = { href: "http://127.0.0.1:3905/ffa/morder/logistics/online-post", origin: "http://127.0.0.1:3905" };
  globalThis.window = { __vc_is_render__: false, setInterval, clearInterval, setTimeout, clearTimeout, fetch: mockFetch };
  globalThis.document = { querySelectorAll: () => [], querySelector: () => null, body: { innerText: "" } };
  globalThis.fetch = mockFetch;
  const page = { goto: async () => {}, evaluate: async (fn, arg) => fn(arg) };
  const space = { name: "wxtz-doudian-workstation", id: "sp1", pages: async () => [page], adopt: async () => page, finish: async () => {} };
  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFn("page", "sleep", "listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", s)(
    page, async () => {}, async () => [space], async () => space, async () => space, async () => space,
  );
});
`,
    );

    const transport = createEgoCliTransport({
      egoBinPath: fakeBin,
      persistentSession: false,
      doudianOrigin: LOCAL_DOUDIAN,
      getCloudEndpointUrl: () => LOCAL_CLOUD,
      rateBudget: { maxPer10s: 200, maxPer60s: 600, maxHeavyGoodsPer60s: 200 },
    });

    process.env.A2_P11_MODE = "passive_hasmore";
    const capHasMore = await transport.capturePassiveJson({
      pageUrl: "http://127.0.0.1:3905/ffa/morder/order/list",
      urlPatterns: ["/api/order/searchlist"],
      paginate: true,
      maxPages: 2,
      waitMs: 2500,
    });
    assert.equal(capHasMore.pagesCaptured, 2);
    assert.equal(capHasMore.truncated, true);
    assert.equal(capHasMore.stopReason, "max_pages_reached");

    process.env.A2_P11_MODE = "passive_aftersale_nowm";
    const capAf = await transport.capturePassiveJson({
      pageUrl: "http://127.0.0.1:3905/ffa/maftersale/aftersale/list",
      urlPatterns: ["/after_sale/pc/list"],
      paginate: true,
      maxPages: 2,
      stopBeforeEpochSec: 999999,
      waitMs: 2500,
    });
    assert.equal(capAf.pagesCaptured, 2, `capAf=${JSON.stringify(capAf)}`);
    assert.notEqual(capAf.stopReason, "watermark_reached");

    process.env.A2_P11_MODE = "fetch_addr";
    const addrRes = await withTestBrowserLock((lockToken) => transport.executeOnlinePostGroup({
      input: {
        weaverId: "usr_w1", weaverNo: "ZJ26108", doudianAddressAlias: "D1-ZJ26108-林姨",
        targetOrderIds: [toOutboundDoudianOrderId("6948100000000000001")], primaryCarrier: "韵达快递", fallbackCarrier: "中通快递",
        maxFreightFen: 600, knownRefundedOrderIds: [], mode: "assist_fill", dryRunReset: true,
      },
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
    }));
    assert.equal(addrRes.firstSnapshot.blockingAlerts.some((a) => /发件地址分页/.test(a)), false);
    assert.equal(addrRes.firstSnapshot.verifiedUniqueAddressCount, 1);
    delete process.env.A2_P11_MODE;
  });
});

test("[P0-13 & Crash Recovery & P1-06 & P2-01] saveDispatchCheckpoints throws on write error, DispatchWalStuckError, dynamic lookback, and parentExternalOrderId match", async () => {
  await withTempDir("wxtz-a2-wal-", async (tmpDir) => {
    // 1) saveDispatchCheckpoints throws when path is unwritable (parent is a file)
    const fileAsParent = path.join(tmpDir, "not-a-dir");
    fs.writeFileSync(fileAsParent, "x");
    assert.throws(() => saveDispatchCheckpoints(path.join(fileAsParent, "wal.json"), []));

    // 2) Crash recovery dynamic lookback & DispatchWalStuckError
    const walPath = path.join(tmpDir, "stuck-wal.json");
    const fourDaysAgoMs = Date.now() - 4 * 86400 * 1000;
    saveDispatchCheckpoints(walPath, [{
      weaverId: "usr_stuck", weaverNo: "ZJ26108",
      targetOrderIds: ["6948000000000000901", "6948000000000000902"],
      status: "submitting", updatedAt: fourDaysAgoMs,
    }]);
    let observedStopSec: number | undefined;
    const stuckDriver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      cloud: makeMockCloud({ "admin.listDoudianDispatchQueue": () => ({ groups: [] }) }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          onCall: (p) => { if (p.directFetchKind === "parcelCenter") observedStopSec = p.stopBeforeEpochSec; },
          parcels: { data: { list: [makeParcelJson("YD901", ["6948000000000000901"])] } },
          aftersales: { data: { items: [] } },
        }),
      }),
    });
    await assert.rejects(
      () => stuckDriver.executeDispatchWave({ mode: "full_auto" }),
      (err: unknown) => {
        assert.ok(err instanceof DispatchWalStuckError);
        assert.match(err.message, /^DISPATCH_WAL_STUCK:/);
        assert.deepEqual(err.entries, [{
          weaverId: "usr_stuck",
          weaverNo: "ZJ26108",
          orderIds: ["6948000000000000902"],
          checkpointKey: "dispatch:usr_stuck:6948000000000000901,6948000000000000902",
        }]);
        return true;
      },
    );
    const expectedStopSec = Math.floor(fourDaysAgoMs / 1000) - 3600;
    assert.ok(observedStopSec !== undefined && Math.abs(observedStopSec - expectedStopSec) <= 5);

    // 3) P2-01: parentExternalOrderId matches in both crash recovery and post-dispatch backfill
    const walParent = path.join(tmpDir, "parent-wal.json");
    saveDispatchCheckpoints(walParent, [{
      weaverId: "usr_p", weaverNo: "ZJ26109",
      targetOrderIds: ["6948000000000000950"],
      status: "submitting", updatedAt: Date.now() - 1000,
    }]);
    const recDriver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walParent,
      cloud: makeMockCloud({ "admin.listDoudianDispatchQueue": () => ({ groups: [] }) }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          parcels: { data: { list: [{ trackNo: "YD950", express: "yunda", collectTime: 1764210000, orderList: [{ shop_order_id: "6948000000000000950", skuOrderInfoList: [{ skuOrderId: "6948000000000000950_1" }] }] }] } },
          aftersales: { data: { items: [] } },
        }),
      }),
    });
    await recDriver.executeDispatchWave({ mode: "full_auto" });
    assert.equal(loadDispatchCheckpoints(walParent).length, 0);
  });
});

test("[P1-05b] Track A executeOnlinePostGroup harvests tracking numbers from rpcPhase3Raw", async () => {
  await withTempDir("wxtz-a2-p105-raw-", async (tmpDir) => {
    const fakeBin = createFakeEgoBin(
      tmpDir,
      "ego-p105",
      `
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", async () => {
  const out = (s.match(/[^"'\\s]*wxtz-ego-res-[^"'\\s]*\\.json/) || [])[0];
  if (!out) return;
  if (s.includes("rpcPhase1") || s.includes("get_online_send_express_info")) {
    const snap = {
      selectedOrderIds: ["6948000000000000888"],
      matchedAddressOptions: ["D1-ZJ26108-林姨 浙江省杭州市"],
      duplicateAddressDetected: false,
      verifiedUniqueAddressCount: 1,
      selectedAddressText: "D1-ZJ26108-林姨 浙江省杭州市",
      selectedCarrierText: "韵达快递",
      estimatedFreightFen: 420,
      perPackageFreightFen: [420],
      blockingAlerts: [],
      rowRefundedOrderIds: [],
    };
    fs.writeFileSync(out, JSON.stringify({
      rpcReady: true, firstSnapshot: snap, secondSnapshot: snap, steps: ["ok"],
      bookingPayload: { address: {}, logistics_company_code: "yunda", shop_order_list: [], matchedShopOrderIds: ["6948000000000000888"], shopOrderToTargetIds: { "6948000000000000888": ["6948000000000000888"] } },
    }), "utf8");
    return;
  }
  // Phase 3 returns tracking number in custom nested key mail_no harvested only from raw rpcPhase3Raw!
  fs.writeFileSync(out, JSON.stringify({
    bookRes: { ok: true, body: { code: 0, data: { success_deliver_list: [{ shop_order_id: "6948000000000000888", mail_no: "YD8888888888" }] } } },
    verifyRes: { ok: true, body: { code: 0, data: [] } },
  }), "utf8");
});
`,
    );
    const transport = createEgoCliTransport({
      egoBinPath: fakeBin,
      persistentSession: false,
      doudianOrigin: LOCAL_DOUDIAN,
      getCloudEndpointUrl: () => LOCAL_CLOUD,
      rateBudget: { maxPer10s: 200, maxPer60s: 600, maxHeavyGoodsPer60s: 200 },
    });
    const res = await withTestBrowserLock((lockToken) => transport.executeOnlinePostGroup({
      input: {
        weaverId: "usr_w1", weaverNo: "ZJ26108", doudianAddressAlias: "D1-ZJ26108-林姨",
        targetOrderIds: [toOutboundDoudianOrderId("6948000000000000888")], primaryCarrier: "韵达快递", fallbackCarrier: "中通快递",
        maxFreightFen: 600, knownRefundedOrderIds: [], mode: "full_auto",
      },
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
    }));
    assert.equal(res.submitted, true);
    assert.deepEqual(res.capturedTrackingNos, ["YD8888888888"]);
  });
});

test("[P1-06 & P1-07] reconcileParcelsAndBills enforces assertMatchedJson, >=14d parcel lookback, trackingNo grouping, and CAS conflict cursor freeze", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  // 1) Missing bill JSON fails closed without advancing cursors
  let savedCursors: unknown;
  const badBillDriver = new DoudianEgoCdpDriver({
    initialSyncCursors: { parcelWatermarkSec: nowSec - 300, shippingBillWatermarkSec: nowSec - 300 },
    onSyncCursors: (next) => { savedCursors = next; },
    transport: makeTransport({
      capturePassiveJson: makeCaptureByRoute({ parcels: { data: { list: [] } } }),
    }),
  });
  await assert.rejects(() => badBillDriver.reconcileParcelsAndBills(), /未捕获到有效的运费账单列表/);
  assert.equal(savedCursors, undefined);

  // 2) >=14d lookback, non-splitting trackingNo bill chunks, and CAS conflict prevents advancing shippingBillWatermarkSec
  const billBatches: Array<Array<{ trackingNo: string }>> = [];
  let parcelStopSec: number | undefined;
  const manyBills = [
    ...Array.from({ length: 249 }, (_, i) => ({ id: `b_${i}`, logisticsNo: `TRK_IND_${i}`, settlementAmount: "3.00" })),
    { id: "b_same_1", logisticsNo: "TRK_SHARED", settlementAmount: "3.00" },
    { id: "b_same_2", logisticsNo: "TRK_SHARED", settlementAmount: "0.80" },
  ];
  let updatedCursors: { parcelWatermarkSec?: number; shippingBillWatermarkSec?: number } | undefined;
  const casDriver = new DoudianEgoCdpDriver({
    initialSyncCursors: { parcelWatermarkSec: nowSec - 600, shippingBillWatermarkSec: nowSec - 600 },
    onSyncCursors: (next) => { updatedCursors = next; },
    cloud: makeMockCloud({
      "admin.importDouyinLogistics": () => ({ shippedUpdated: 0, signedUpdated: 0 }),
      "admin.reportDoudianAnomalies": () => ({ ticketsCreated: 0 }),
      "admin.reconcileDouyinShippingBills": (p) => {
        const bills = (p.bills ?? []) as Array<{ trackingNo: string }>;
        billBatches.push(bills);
        return { updatedCount: bills.length, casConflictTrackingNos: bills.some((b) => b.trackingNo === "TRK_SHARED") ? ["TRK_SHARED"] : [] };
      },
    }),
    transport: makeTransport({
      capturePassiveJson: makeCaptureByRoute({
        onCall: (p) => { if (p.directFetchKind === "parcelCenter" && !p.packageState) parcelStopSec = p.stopBeforeEpochSec; },
        parcels: { data: { list: [] } },
        bills: { code: 0, data: { list: manyBills } },
        extra: { newestItemEpochSec: nowSec - 10 },
      }),
    }),
  });
  await casDriver.reconcileParcelsAndBills();
  assert.ok(parcelStopSec !== undefined && Math.abs(parcelStopSec - (nowSec - 14 * 86400)) <= 5);
  assert.equal(billBatches.length, 2);
  assert.equal(billBatches[0]!.length, 249);
  assert.deepEqual(billBatches[1]!.map((b) => b.trackingNo), ["TRK_SHARED", "TRK_SHARED"]);
  assert.equal(updatedCursors?.parcelWatermarkSec, nowSec - 10);
  assert.equal(updatedCursors?.shippingBillWatermarkSec, nowSec - 600);
});

test("[P0-09] triggerExportReport accepts and forwards resumeTaskId", async () => {
  let seenTaskId: string | undefined;
  const driver = new DoudianEgoCdpDriver({
    transport: makeTransport({
      async triggerExportReport(params) {
        seenTaskId = params.resumeTaskId;
        return { ok: true, reportKind: params.reportKind, status: "downloaded", taskId: params.resumeTaskId };
      },
    }),
  });
  const res = await driver.triggerExportReport({
    reportKind: "orders", startSec: 1000, endSec: 2000, saveDir: "/tmp", resumeTaskId: "task_resume_123",
  });
  assert.equal(seenTaskId, "task_resume_123");
  assert.equal(res.taskId, "task_resume_123");
});

test("[MUST-1] processRpcBookingResult marks ambiguous=true when verifyRes hits risk and any target order is unaccounted, preserving submitting WAL", async () => {
  await withTempDir("wxtz-a2-must1-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal.json");
    const rpcRes = processRpcBookingResult(
      ["690000000000000001", "690000000000000002"],
      undefined,
      { ok: true, body: { code: 0, data: { success_fetch_tracking_no_list: [], fail_fetch_list: [{ shop_order_id: "690000000000000001", fail_msg: "超区" }] } } },
      { ok: false, captchaDetected: true, reason: "vc_is_render" },
    );
    assert.equal(rpcRes.ambiguous, true);
    assert.match(rpcRes.error ?? "", /CAPTCHA_REQUIRED/);

    const rpcPartialVerify = processRpcBookingResult(
      ["690000000000000001", "690000000000000002"],
      undefined,
      { ok: true, body: { code: 0, data: { success_fetch_tracking_no_list: [{ shop_order_id: "690000000000000001", tracking_no: "SF1234567890111" }], fail_fetch_list: [] } } },
      { ok: false, authRedirected: true, reason: "auth_redirected" },
    );
    assert.equal(rpcPartialVerify.submitted, true);
    assert.equal(rpcPartialVerify.ambiguous, true);

    let rolledBack = false;
    await assert.rejects(
      () =>
        withTestBrowserLock((lockToken) => runDispatchWaveWriter(
          {
            transport: makeTransport({
              async executeOnlinePostGroup({ input }) {
                const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
                return {
                  ok: rpcRes.ok, firstSnapshot: snap, secondSnapshot: snap, submitted: rpcRes.submitted,
                  ...(rpcRes.ambiguous ? { ambiguous: true } : {}),
                  ...(rpcRes.captchaDetected ? { captchaDetected: true } : {}),
                  capturedTrackingNos: rpcRes.capturedTrackingNos, error: rpcRes.error,
                };
              },
            }),
            locators: loadEffectiveLocators(),
            lockToken,
            groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ001", orderIds: ["690000000000000001", "690000000000000002"] })],
            liveRefundedOrderIds: [], primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", maxFreightFen: 600,
            onBeforeWeaverSubmit: ({ weaverId, weaverNo, targetOrderIds }) => {
              upsertDispatchCheckpoint(walPath, { weaverId, weaverNo, targetOrderIds, status: "submitting", updatedAt: Date.now() });
            },
            onWeaverNotSubmitted: ({ weaverId }) => { rolledBack = removeDispatchCheckpoint(walPath, weaverId); },
          },
          { mode: "full_auto", interWeaverDelayMs: 0 },
        )),
      /CAPTCHA_REQUIRED/,
    );
    assert.equal(rolledBack, false);
    assert.equal(loadDispatchCheckpoints(walPath).find((c) => c.weaverId === "usr_w1")?.status, "submitting");
  });
});

test("[MUST-2] processRpcBookingResult parent mapping never overwrites explicitly failed child order or wipes failedOrderIds", () => {
  const res = processRpcBookingResult(
    ["690000000000000010_1", "690000000000000010_2"],
    { "690000000000000010": ["690000000000000010_1", "690000000000000010_2"] },
    {
      ok: true,
      body: {
        code: 0,
        data: {
          success_fetch_tracking_no_list: [{ item_order_id: "690000000000000010_1", shop_order_id: "690000000000000010", tracking_no: "SF1234567890123" }],
          fail_fetch_tracking_no_list: [{ item_order_id: "690000000000000010_2", shop_order_id: "690000000000000010", fail_msg: "单子超区" }],
        },
      },
    },
    {
      ok: true,
      body: {
        code: 0,
        data: [{ tracking_no: "SF1234567890123", online_send_track_status: "wait_collect", order_list: [{ shop_order_id: "690000000000000010" }] }],
      },
    },
  );
  assert.equal(res.ok, false);
  assert.equal(res.submitted, true);
  assert.deepEqual(res.failedOrderIds, ["690000000000000010_2"]);
  assert.deepEqual(res.capturedWaybills, [{ externalOrderId: "690000000000000010_1", trackingNo: "SF1234567890123" }]);
});

test("[MUST-3 & SHOULD-2a] postal code 400012 does not trip CAPTCHA_REQUIRED and removeDispatchCheckpoint never removes submitted WAL", async () => {
  const resZip = await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
    {
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) {
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
          return { ok: false, firstSnapshot: snap, secondSnapshot: snap, submitted: false, ambiguous: false, capturedTrackingNos: [], error: "直连下单失败：收件地址邮编 400012 超区不可发" };
        },
      }),
      locators: loadEffectiveLocators(),
      lockToken,
      groups: [makeDispatchGroup({ weaverId: "usr_zip", weaverNo: "ZJ26199", orderIds: ["6948000000000000199"] })],
      liveRefundedOrderIds: [], primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", maxFreightFen: 600,
    },
    { mode: "full_auto", interWeaverDelayMs: 0 },
  ));
  assert.equal(resZip.blockedExceptions, 1);
  assert.equal(resZip.haltedEarly, undefined);

  await assert.rejects(
    () =>
      withTestBrowserLock((lockToken) => runDispatchWaveWriter(
        {
          transport: makeTransport({
            async executeOnlinePostGroup({ input }) {
              const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
              return { ok: false, firstSnapshot: snap, secondSnapshot: snap, submitted: false, ambiguous: true, capturedTrackingNos: [], error: "直连下单响应异常：biz_code_400012" };
            },
          }),
          locators: loadEffectiveLocators(),
          lockToken,
          groups: [makeDispatchGroup({ weaverId: "usr_biz", weaverNo: "ZJ26198", orderIds: ["6948000000000000198"] })],
          liveRefundedOrderIds: [], primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", maxFreightFen: 600,
        },
        { mode: "full_auto", interWeaverDelayMs: 0 },
      )),
    /CAPTCHA_REQUIRED/,
  );

  await withTempDir("wxtz-a2-should2-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal.json");
    upsertDispatchCheckpoint(walPath, { weaverId: "usr_sub", weaverNo: "ZJ1", targetOrderIds: ["O1"], status: "submitted", updatedAt: Date.now() });
    upsertDispatchCheckpoint(walPath, { weaverId: "usr_pend", weaverNo: "ZJ2", targetOrderIds: ["O2"], status: "pending_waybill_upload", updatedAt: Date.now() });
    assert.equal(removeDispatchCheckpoint(walPath, "usr_sub"), false);
    assert.equal(loadDispatchCheckpoints(walPath).find((c) => c.weaverId === "usr_sub")?.status, "submitted");
    assert.equal(removeDispatchCheckpoint(walPath, "usr_pend"), true);
    assert.equal(loadDispatchCheckpoints(walPath).some((c) => c.weaverId === "usr_pend"), false);
  });
});
