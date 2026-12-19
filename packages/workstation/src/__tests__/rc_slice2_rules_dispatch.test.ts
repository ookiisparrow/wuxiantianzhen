import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { toOutboundDoudianOrderId } from "@wxtz/shared";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { loadDispatchCheckpoints, removeDispatchCheckpoint, upsertDispatchCheckpoint } from "../stateStore.ts";
import { SHARED_DOUDIAN_RULES_JS } from "../ego/sharedRulesSnippet.ts";
import { createEgoCliTransport, evaluateCancelPickupAfterState } from "../egoDriver.ts";
import {
  failedOutcome,
  okOutcome,
  outcomeFromPostSubmitError,
  unknownOutcome,
  type Outcome,
} from "../outcome.ts";
import {
  DOUDIAN_AUTH_ERR_RE,
  DOUDIAN_CAPTCHA_ERR_RE,
  DOUDIAN_LOGIN_URL_RE,
  DOUDIAN_PICKED_UP_ROW_RE,
  DOUDIAN_WAYBILL_CANCELLED_ROW_RE,
} from "../rules/doudianRiskRules.ts";
import {
  DEFAULT_FALLBACK_CARRIER,
  DEFAULT_MAX_FREIGHT_FEN,
  DEFAULT_PRIMARY_CARRIER,
} from "../rules/shipDefaults.ts";
import { runDispatchWaveWriter } from "../writers/dispatchWriter.ts";
import { createFakeEgoBin, makeDispatchGroup, makeGoodSnap, makeTransport, withTempDir, withTestBrowserLock } from "./_helpers.ts";

void test("Outcome<T> helpers produce discriminated ok / failed / unknown shapes", () => {
  const ok: Outcome<number> = okOutcome(42);
  assert.deepEqual(ok, { status: "ok", value: 42 });

  const failed: Outcome<number> = failedOutcome("网络抖动", { retryable: true, faultCode: "NET_ERR" });
  assert.deepEqual(failed, { status: "failed", retryable: true, reason: "网络抖动", faultCode: "NET_ERR" });

  const failedDefault: Outcome<number> = failedOutcome("   ");
  assert.deepEqual(failedDefault, { status: "failed", retryable: false, reason: "unknown_failure" });

  const unk: Outcome<string> = unknownOutcome("Phase 3 timeout");
  assert.deepEqual(unk, { status: "unknown", reason: "Phase 3 timeout", reconcileRequired: true });

  const fromErr = outcomeFromPostSubmitError(new Error("CDP_EVAL_TIMEOUT: 95000ms"));
  assert.equal(fromErr.status, "unknown");
  assert.equal(fromErr.reconcileRequired, true);
  assert.equal(fromErr.reason, "CDP_EVAL_TIMEOUT: 95000ms");

  const fromEmpty = outcomeFromPostSubmitError("");
  assert.equal(fromEmpty.status, "unknown");
  assert.equal(fromEmpty.reconcileRequired, true);
  assert.equal(fromEmpty.reason, "post_submit_error");
});

void test("Single-source rules constants & shipDefaults export expected values", () => {
  assert.equal(DEFAULT_PRIMARY_CARRIER, "韵达快递");
  assert.equal(DEFAULT_FALLBACK_CARRIER, "中通快递");
  assert.equal(DEFAULT_MAX_FREIGHT_FEN, 600);

  assert.equal(DOUDIAN_LOGIN_URL_RE.test("https://fxg.jinritemai.com/login/common"), true);
  assert.equal(DOUDIAN_LOGIN_URL_RE.test("https://account.jinritemai.com/sso"), true);
  assert.equal(DOUDIAN_LOGIN_URL_RE.test("https://fxg.jinritemai.com/ffa/morder/logistics/online-post"), false);

  assert.equal(DOUDIAN_CAPTCHA_ERR_RE.test("CAPTCHA_REQUIRED: biz_code_400012"), true);
  assert.equal(DOUDIAN_AUTH_ERR_RE.test("AUTH_EXPIRED: http_401"), true);
  assert.equal(DOUDIAN_WAYBILL_CANCELLED_ROW_RE.test("状态：已取消寄件"), true);
  assert.equal(DOUDIAN_PICKED_UP_ROW_RE.test("运单状态：已取件"), true);
});

void test("RC5-a: 已取件/已收件/待自提 parity between in-page PICKED_UP_RE and evaluateCancelPickupAfterState", () => {
  const dispatchDomPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../ego/in-page/dispatchDom.ts");
  const src = fs.readFileSync(dispatchDomPath, "utf8");
  const m = src.match(/const PICKED_UP_RE\s*=\s*(\/[^/\n]+\/);/);
  assert.ok(m?.[1], "应能在 ego/in-page/dispatchDom.ts 中找到页面内 PICKED_UP_RE");
  const inPagePickedUpRe = new RegExp(m[1].slice(1, -1));

  for (const label of ["已揽收", "已取件", "已收件", "运输中", "派送中", "派件中", "待自提", "已签收", "已发出"]) {
    const rowText = `运单 YD1234567890 ${label}`;
    assert.equal(inPagePickedUpRe.test(rowText), true, `页面内 PICKED_UP_RE 必须命中 ${label}`);
    assert.equal(DOUDIAN_PICKED_UP_ROW_RE.test(rowText), true, `DOUDIAN_PICKED_UP_ROW_RE 必须命中 ${label}`);
    const verdict = evaluateCancelPickupAfterState({
      afterRowText: rowText,
      pageCancelledText: false,
      isLoading: false,
      hasExplicitEmptyState: false,
      renderedRowCount: 1,
    });
    assert.equal(verdict.outcome, "already_picked_up", `Node 端对「${label}」必须判为 already_picked_up`);
  }
});

void test("RC1-d (writer): post-submit CDP_EVAL_TIMEOUT fails closed and preserves submitting WAL", async () => {
  await withTempDir("wxtz-rc1d-wal-", async (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");
    let notSubmittedCalled = false;
    const locators = loadEffectiveLocators();
    const transport = makeTransport({
      async executeOnlinePostGroup() {
        throw new Error("CDP_EVAL_TIMEOUT: Phase 3 verify loop exceeded 95000ms after booking POST");
      },
    });

    const result = await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
      {
        transport,
        locators,
        lockToken,
        groups: [
          makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26108", orderIds: ["6948000000000003001"] }),
          makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26109", orderIds: ["6948000000000003002"] }),
        ],
        primaryCarrier: DEFAULT_PRIMARY_CARRIER,
        fallbackCarrier: DEFAULT_FALLBACK_CARRIER,
        maxFreightFen: DEFAULT_MAX_FREIGHT_FEN,
        liveRefundedOrderIds: [],
        onBeforeWeaverSubmit: ({ weaverId, weaverNo, targetOrderIds }) => {
          upsertDispatchCheckpoint(walPath, { weaverId, weaverNo, targetOrderIds, status: "submitting", updatedAt: Date.now() });
        },
        onWeaverNotSubmitted: ({ weaverId }) => {
          notSubmittedCalled = true;
          removeDispatchCheckpoint(walPath, weaverId);
        },
      },
      { mode: "full_auto", interWeaverDelayMs: 0 },
    ));

    assert.equal(result.haltedEarly, true);
    assert.equal(result.blockedExceptions, 1);
    assert.equal(result.details?.length, 1, "Fail-Closed 暂停本波，不得继续发下一组织女");
    assert.match(result.details?.[0]?.reason ?? "", /下单结果未确认.*CDP_EVAL_TIMEOUT/);
    assert.equal(notSubmittedCalled, false, "不确定态不得触发 onWeaverNotSubmitted 清掉 WAL");
    assert.equal(loadDispatchCheckpoints(walPath).find((c) => c.weaverId === "usr_w1")?.status, "submitting");
  });
});

void test("RC1-d (writer): rethrows CAPTCHA_REQUIRED, AUTH_EXPIRED, LIVE_DOUDIAN_WRITE_BLOCKED, and pre-submit CLOUD_UPLOAD_TIMEOUT", async () => {
  const locators = loadEffectiveLocators();
  const baseGroup = makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26108", orderIds: ["6948000000000003003"] });

  for (const errText of [
    "CAPTCHA_REQUIRED: 触发滑块验证",
    "AUTH_EXPIRED: 登录态已过期",
    "LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB: 禁止直连生产",
  ]) {
    await assert.rejects(
      () =>
        withTestBrowserLock((lockToken) => runDispatchWaveWriter(
          {
            transport: makeTransport({
              async executeOnlinePostGroup() {
                throw new Error(errText);
              },
            }),
            locators,
            lockToken,
            groups: [baseGroup],
            primaryCarrier: DEFAULT_PRIMARY_CARRIER,
            fallbackCarrier: DEFAULT_FALLBACK_CARRIER,
            maxFreightFen: DEFAULT_MAX_FREIGHT_FEN,
            liveRefundedOrderIds: [],
          },
          { mode: "full_auto", interWeaverDelayMs: 0 },
        )),
      new RegExp(errText.split(":")[0]!),
    );
  }

  await assert.rejects(
    () =>
      withTestBrowserLock((lockToken) => runDispatchWaveWriter(
        {
          transport: makeTransport({
            supportsPipelinedSubmitHook: true,
            async executeOnlinePostGroup({ beforeSubmitClick }) {
              await beforeSubmitClick?.();
              const snap = makeGoodSnap(["6948000000000003003"], "ZJ26108");
              return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true, capturedTrackingNos: ["YD123"] };
            },
          }),
          locators,
          lockToken,
          groups: [baseGroup],
          primaryCarrier: DEFAULT_PRIMARY_CARRIER,
          fallbackCarrier: DEFAULT_FALLBACK_CARRIER,
          maxFreightFen: DEFAULT_MAX_FREIGHT_FEN,
          liveRefundedOrderIds: [],
          onBeforeSubmitClick: () => {
            throw new Error("CLOUD_UPLOAD_TIMEOUT");
          },
        },
        { mode: "full_auto", interWeaverDelayMs: 0 },
      )),
    /CLOUD_UPLOAD_TIMEOUT/,
  );
});

void test("RC1-d (egoDriver): Track A rpcPhase3 and Track B domPhase3 timeout fail closed with ambiguous=true, while CAPTCHA rethrows", async () => {
  await withTempDir("wxtz-rc1d-ego-", async (dir) => {
    const locators = loadEffectiveLocators();
    const goodSnap = makeGoodSnap(["6948000000000004001"], "ZJ26108");
    const callCounterFile = path.join(dir, "calls.txt");

    const mkPhaseFakeBin = (name: string, phase3Behavior: "timeout" | "captcha", track: "rpc" | "dom") =>
      createFakeEgoBin(
        dir,
        name,
        `
import fs from "node:fs";
let src = "";
for await (const chunk of process.stdin) src += chunk.toString("utf8");
const outMatch = src.match(/fs\\.writeFileSync\\(("[^"]+")/);
const outFile = outMatch ? JSON.parse(outMatch[1]) : null;
const countFile = ${JSON.stringify(callCounterFile)};
const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0;
const step = prev + 1;
fs.writeFileSync(countFile, String(step), "utf8");
if (step === 1) {
  const payload = ${JSON.stringify(
    track === "rpc"
      ? {
          rpcReady: true,
          firstSnapshot: goodSnap,
          secondSnapshot: goodSnap,
          bookingPayload: {
            address: { user_name: "D1-ZJ26108-林姨" },
            logistics_company_code: "yunda",
            shop_order_list: [{ shop_order_id: "6948000000000004001" }],
            matchedShopOrderIds: ["6948000000000004001"],
          },
          steps: ["phase1 ok"],
        }
      : {
          firstSnapshot: goodSnap,
          secondSnapshot: goodSnap,
          steps: ["dom phase1 ok"],
        },
  )};
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(payload), "utf8");
  process.exit(0);
}
if (step === 2) {
  if (${JSON.stringify(phase3Behavior)} === "captcha") {
    process.stderr.write("CAPTCHA_REQUIRED: verify_center triggered\\n");
    process.exit(1);
  }
  process.stderr.write("CDP_EVAL_TIMEOUT: Phase 3 verify loop exceeded 95000ms\\n");
  process.exit(1);
}
if (outFile) fs.writeFileSync(outFile, JSON.stringify({ ok: true }), "utf8");
process.exit(0);
`,
      );

    // 1. Track A rpcPhase3 timeout -> ambiguous=true
    const rpcTimeoutBin = mkPhaseFakeBin("fake-rpc-timeout.mjs", "timeout", "rpc");
    const rpcTransport = createEgoCliTransport({
      egoBinPath: rpcTimeoutBin,
      doudianOrigin: "http://127.0.0.1:3905",
      getCloudEndpointUrl: () => "http://127.0.0.1:3880/wxtz-api",
    });
    const rpcRes = await withTestBrowserLock((lockToken) => rpcTransport.executeOnlinePostGroup({
      input: {
        weaverId: "usr_w1",
        weaverNo: "ZJ26108",
        doudianAddressAlias: "D1-ZJ26108-林姨",
        targetOrderIds: [toOutboundDoudianOrderId("6948000000000004001")],
        primaryCarrier: DEFAULT_PRIMARY_CARRIER,
        fallbackCarrier: DEFAULT_FALLBACK_CARRIER,
        maxFreightFen: DEFAULT_MAX_FREIGHT_FEN,
        knownRefundedOrderIds: [],
        mode: "full_auto",
        preferDirectRpc: true,
      },
      locators: locators.writers.onlinePost,
      lockToken,
    }));
    assert.equal(rpcRes.ok, false);
    assert.equal(rpcRes.submitted, false);
    assert.equal(rpcRes.ambiguous, true);
    assert.deepEqual(rpcRes.capturedTrackingNos, []);
    assert.match(rpcRes.error ?? "", /Phase 3 下单结果未确认/);

    // 2. Track A rpcPhase3 CAPTCHA -> rethrows
    fs.unlinkSync(callCounterFile);
    const rpcCaptchaBin = mkPhaseFakeBin("fake-rpc-captcha.mjs", "captcha", "rpc");
    const rpcCaptchaTransport = createEgoCliTransport({
      egoBinPath: rpcCaptchaBin,
      doudianOrigin: "http://127.0.0.1:3905",
      getCloudEndpointUrl: () => "http://127.0.0.1:3880/wxtz-api",
    });
    await assert.rejects(
      () =>
        withTestBrowserLock((lockToken) => rpcCaptchaTransport.executeOnlinePostGroup({
          input: {
            weaverId: "usr_w1",
            weaverNo: "ZJ26108",
            doudianAddressAlias: "D1-ZJ26108-林姨",
            targetOrderIds: [toOutboundDoudianOrderId("6948000000000004001")],
            primaryCarrier: DEFAULT_PRIMARY_CARRIER,
            fallbackCarrier: DEFAULT_FALLBACK_CARRIER,
            maxFreightFen: DEFAULT_MAX_FREIGHT_FEN,
            knownRefundedOrderIds: [],
            mode: "full_auto",
            preferDirectRpc: true,
          },
          locators: locators.writers.onlinePost,
          lockToken,
        })),
      /CAPTCHA_REQUIRED|verify_center/,
    );

    // 3. Track B DOM phase3 timeout -> ambiguous=true
    fs.unlinkSync(callCounterFile);
    const domTimeoutBin = mkPhaseFakeBin("fake-dom-timeout.mjs", "timeout", "dom");
    const domTransport = createEgoCliTransport({
      egoBinPath: domTimeoutBin,
      doudianOrigin: "http://127.0.0.1:3905",
      getCloudEndpointUrl: () => "http://127.0.0.1:3880/wxtz-api",
    });
    const domRes = await withTestBrowserLock((lockToken) => domTransport.executeOnlinePostGroup({
      input: {
        weaverId: "usr_w1",
        weaverNo: "ZJ26108",
        doudianAddressAlias: "D1-ZJ26108-林姨",
        targetOrderIds: [toOutboundDoudianOrderId("6948000000000004001")],
        primaryCarrier: DEFAULT_PRIMARY_CARRIER,
        fallbackCarrier: DEFAULT_FALLBACK_CARRIER,
        maxFreightFen: DEFAULT_MAX_FREIGHT_FEN,
        knownRefundedOrderIds: [],
        mode: "full_auto",
        preferDirectRpc: false,
      },
      locators: locators.writers.onlinePost,
      lockToken,
    }));
    assert.equal(domRes.ok, false);
    assert.equal(domRes.submitted, false);
    assert.equal(domRes.ambiguous, true);
    assert.deepEqual(domRes.capturedTrackingNos, []);
    assert.match(domRes.error ?? "", /Phase 3 下单结果未确认/);
  });
});

void test("RC8: SHARED_DOUDIAN_RULES_JS overwrites stale or unversioned globalThis[Symbol.for('app.rules.v1')] and skips same version", () => {
  const rk = Symbol.for("app.rules.v1");
  const fakeGlobal: Record<PropertyKey, unknown> = {};
  fakeGlobal.globalThis = fakeGlobal;
  Object.defineProperty(fakeGlobal, rk, {
    value: { __version: "stale0000000", normalizeCarrierCode: () => "stale_carrier" },
    enumerable: false,
    configurable: true,
  });

  const ctx = vm.createContext(fakeGlobal);
  vm.runInContext(SHARED_DOUDIAN_RULES_JS, ctx);

  const installed = fakeGlobal[rk] as { __version?: string; normalizeCarrierCode?: (v: string) => string };
  assert.ok(installed, "应注入规则对象到 Symbol.for('app.rules.v1')");
  assert.equal(typeof installed.__version, "string");
  assert.equal(installed.__version?.length, 12);
  assert.notEqual(installed.__version, "stale0000000");
  assert.equal(installed.normalizeCarrierCode?.("韵达快递"), "yunda");

  // Re-running same version should early-return and keep exact reference
  vm.runInContext(SHARED_DOUDIAN_RULES_JS, ctx);
  assert.strictEqual(fakeGlobal[rk], installed, "同版本重复注入应直接跳过并保留原引用");

  // Also verify unversioned legacy global gets overwritten
  const legacyGlobal: Record<PropertyKey, unknown> = {};
  legacyGlobal.globalThis = legacyGlobal;
  legacyGlobal[rk] = { legacy: true };
  vm.runInContext(SHARED_DOUDIAN_RULES_JS, vm.createContext(legacyGlobal));
  const upgraded = legacyGlobal[rk] as { __version?: string; legacy?: boolean };
  assert.equal(upgraded.__version, installed.__version);
  assert.equal(upgraded.legacy, undefined);
});
