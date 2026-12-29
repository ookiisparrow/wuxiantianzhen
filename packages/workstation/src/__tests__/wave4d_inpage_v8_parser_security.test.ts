import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { DOUDIAN_API_ENDPOINTS, WorkstationFaultError, assertOutboundDoudianOrderId, classifyWorkstationFault } from "@wxtz/shared";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { BrowserSession } from "../browserSession.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import {
  decodeStructuredEgoParams,
  decodeStructuredEgoParamsFromScript,
  encodeStructuredEgoParams,
  runEgoNodeScript,
} from "../ego/egoScriptRunner.ts";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";
import { buildFrontierInstallAndDrainSnippet } from "../ego/frontierListener.ts";
import { evalCancelOnlinePostPickupDom } from "../ego/in-page/dispatchDom.ts";
import { evalProbeSubmitOutcome } from "../ego/in-page/onlinePostDom.ts";
import {
  evalCheckLoginAndVc,
  evalCheckPageRiskDom,
  evalForensicsDrain,
  evalInPage,
  evalInPageWithPreamble,
  evalSnippetResult,
  serializeSafeEvalArg,
} from "../ego/in-page/pageCommon.ts";
import { evalClickNextPage } from "../ego/in-page/passiveCaptureDom.ts";
import { DOM_HELPERS_JS } from "../ego/inPageSnippets.ts";
import {
  buildForensicsDrainAndScreenshotSnippet,
  buildForensicsDrainParams,
  type ForensicsCaptchaDetectMode,
} from "../ego/riskForensics.ts";
import { STEALTH_PAGE_STATE_SYMBOL_KEY, buildInPageRiskFetchSnippet } from "../ego/riskGuard.ts";
import { createEgoCliTransport, isBrowserNetworkHangError, type EgoBrowserTransport } from "../egoDriver.ts";
import { createFakeEgoBin, makeCapture, withTempDir } from "./_helpers.ts";

test("T18.1 (R3B-01): evalInPageWithPreamble and evalSnippetResult enforce V8 grammar validation against regex/division desync RCE and exotic breakouts while preserving real production snippets", () => {
  const okDomRisk = evalCheckPageRiskDom(DOM_HELPERS_JS);
  assert.match(okDomRisk, /^page\.evaluate\(/);

  const okFrontier = evalSnippetResult(buildFrontierInstallAndDrainSnippet());
  assert.match(okFrontier, /^page\.evaluate\(/);

  const okExportTrigger = evalSnippetResult(
    buildExportTriggerScriptSnippet({
      reportKind: "orders",
      startSec: 1,
      endSec: 2,
      saveDir: "/tmp",
    }),
  );
  assert.match(okExportTrigger, /^page\.evaluate\(/);

  Reflect.deleteProperty(globalThis, "__r3PreambleRce");
  Reflect.deleteProperty(globalThis, "__r3SnippetRce");
  Reflect.deleteProperty(globalThis, "__x");

  assert.throws(
    () =>
      evalInPageWithPreamble(
        'if (1) {} /"/; }); (globalThis.__r3PreambleRce = 1); void (() => { if (1) {} /"/+1',
        () => {
          return 1;
        },
      ),
    (err: unknown) => err instanceof TypeError,
    "evalInPageWithPreamble must reject block-close regex/division desync breakout with TypeError",
  );
  assert.equal(
    Reflect.get(globalThis, "__r3PreambleRce"),
    undefined,
    "evalInPageWithPreamble grammar validation must never execute injected code",
  );

  assert.throws(
    () =>
      evalSnippetResult(
        "((of) => of / 1)(1)); }); (globalThis.__r3SnippetRce = 1); void (() => { const __snippetResult = (((of) => of / 1)(1)",
      ),
    (err: unknown) => err instanceof TypeError,
    "evalSnippetResult must reject contextual-of regex/division desync breakout with TypeError",
  );
  assert.equal(
    Reflect.get(globalThis, "__r3SnippetRce"),
    undefined,
    "evalSnippetResult grammar validation must never execute injected code",
  );

  const exoticPreambleBreakouts = [
    "}+async function() {",
    "} else {",
    "/* unclosed",
  ];
  for (const badPreamble of exoticPreambleBreakouts) {
    assert.throws(
      () =>
        evalInPageWithPreamble(badPreamble, () => {
          return 1;
        }),
      (err: unknown) => err instanceof TypeError,
      `evalInPageWithPreamble must reject exotic breakout [${badPreamble}] with TypeError`,
    );
  }

  const exoticSnippetBreakouts = [
    "1, 2",
    "() => {}, (globalThis.__x = 1)",
    "1); (2",
    "1]; [2",
    "1; 2",
  ];
  for (const badSnippet of exoticSnippetBreakouts) {
    assert.throws(
      () => evalSnippetResult(badSnippet),
      (err: unknown) => err instanceof TypeError,
      `evalSnippetResult must reject exotic breakout [${badSnippet}] with TypeError`,
    );
  }
  assert.equal(Reflect.get(globalThis, "__x"), undefined);
});

test("T18.2 (R3B-03): DoudianEgoCdpDriver({ transport }) binds transport unconditionally to this.browserSession across microtask turns when opts.browserSession is omitted", async () => {
  await withTempDir("wxtz-t18-r3b03-", async (dir) => {
    const fakeBin = createFakeEgoBin(
      dir,
      "fake-ego",
      'process.stderr.write("FAKE_EGO_REACHED\\n"); process.exit(1);\n',
    );
    const transport = createEgoCliTransport({
      egoBinPath: fakeBin,
      doudianOrigin: "http://127.0.0.1:3905",
      persistentSession: false,
    });
    await Promise.resolve();
    const driver = new DoudianEgoCdpDriver({ transport });

    const locators = loadEffectiveLocators();
    const rogueSession = new BrowserSession();
    await assert.rejects(
      async () => {
        await rogueSession.runExclusive("r3b03_idle_hijack", async (rogueTok) => {
          await transport.executeStockDrawerUpdate({
            skuCode: "TZ-R3B03",
            targetStock: 2,
            locators: locators.writers.stockDrawer,
            lockToken: rogueTok,
          });
        });
      },
      /BROWSER_SESSION_SPLIT_OWNER/,
      "Rogue BrowserSession during idle window must fail with BROWSER_SESSION_SPLIT_OWNER even when DoudianEgoCdpDriver omitted opts.browserSession",
    );

    await assert.rejects(
      async () => {
        await driver.getBrowserSession().runExclusive("r3b03_legit_op", async (realTok) => {
          await transport.executeStockDrawerUpdate({
            skuCode: "TZ-R3B03",
            targetStock: 2,
            locators: locators.writers.stockDrawer,
            lockToken: realTok,
          });
        });
      },
      (err: unknown) => {
        const msg = String(err);
        assert.doesNotMatch(
          msg,
          /BROWSER_SESSION_SPLIT_OWNER/,
          "driver.getBrowserSession() must remain bound and not locked out",
        );
        return /FAKE_EGO_REACHED/.test(msg);
      },
    );
  });
});

test("T18.3 (PR-21b): structured params round-trip quotes, newlines, U+2028/U+2029, backslashes, Chinese, null/undefined, sentinel keys, and survive doudianOrigin rewriting", async () => {
  const nastyPayload = {
    spaceName: "织女'工作站\"`line1\nline2\rline3\u2028ls\u2029ps\\${process.exit(99)}",
    addressText: "江苏省苏州市姑苏区「织女3号」C:\\路径\\备注*/</script>",
    urlText: "https://fxg.jinritemai.com/custom-note?a='1'&b=\"2\"",
    nullVal: null,
    undefVal: undefined,
    mixedArr: [null, undefined, "", 0, false, "中文\\`'\""],
    nested: { u: undefined, n: null, deep: [{ k: "\u2028\u2029\r\n" }] },
    sentinelU: { $__u: 1 },
    sentinelEObj: { $__e: { $__u: 1, inner: undefined } },
    sentinelEArr: { $__e: [1, undefined, null] },
    sentinelBoth: { $__u: undefined, $__e: undefined },
  };

  const decodedHost = decodeStructuredEgoParams<typeof nastyPayload>(encodeStructuredEgoParams(nastyPayload));
  assert.deepEqual(decodedHost, nastyPayload);
  assert.equal("undefVal" in decodedHost, true);
  assert.equal(decodedHost.undefVal, undefined);
  assert.equal(decodedHost.mixedArr[1], undefined);
  assert.equal(decodedHost.mixedArr[0], null);

  const evalArgExpr = serializeSafeEvalArg({
    q: "'\"`\\${process.exit(1)}",
    nl: "a\nb\rc\u2028d\u2029e",
    zh: "织女备注*/</script>",
    empty: null,
  });
  assert.equal(evalArgExpr.includes("\u2028"), false, "serializeSafeEvalArg must escape U+2028");
  assert.equal(evalArgExpr.includes("\u2029"), false, "serializeSafeEvalArg must escape U+2029");
  const evalCode = evalInPage((x: unknown) => x, evalArgExpr);
  const evalOut = vm.runInNewContext(evalCode, {
    page: { evaluate: (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg) },
  });
  assert.deepEqual(structuredClone(evalOut), {
    q: "'\"`\\${process.exit(1)}",
    nl: "a\nb\rc\u2028d\u2029e",
    zh: "织女备注*/</script>",
    empty: null,
  });

  await withTempDir("wxtz-pr21b-roundtrip-", async (dir) => {
    const execFakeBin = createFakeEgoBin(
      dir,
      "fake-ego-exec",
      `const fs = require("node:fs");
const script = fs.readFileSync(0, "utf8");
const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
(async () => {
  const fn = new AsyncFn(script);
  await fn();
})().catch((e) => { console.error(e); process.exit(1); });
`,
    );
    const roundTripped = await runEgoNodeScript<{
      payload: typeof nastyPayload;
      hasUndefKey: boolean;
      arrSlot1IsUndef: boolean;
      arrSlot0IsNull: boolean;
    }>(
      (outFile) => `const fs = await import("node:fs");
const out = {
  payload: __P,
  hasUndefKey: Object.prototype.hasOwnProperty.call(__P, "undefVal") && __P.undefVal === undefined,
  arrSlot1IsUndef: __P.mixedArr[1] === undefined && 1 in __P.mixedArr,
  arrSlot0IsNull: __P.mixedArr[0] === null,
};
fs.writeFileSync(${serializeSafeEvalArg(outFile)}, JSON.stringify(out), "utf8");`,
      { egoBin: execFakeBin, params: nastyPayload, label: "pr21b_roundtrip" },
    );
    assert.equal(roundTripped.hasUndefKey, true);
    assert.equal(roundTripped.arrSlot1IsUndef, true);
    assert.equal(roundTripped.arrSlot0IsNull, true);
    assert.equal(roundTripped.payload.spaceName, nastyPayload.spaceName);
    assert.equal(roundTripped.payload.addressText, nastyPayload.addressText);
    assert.equal(roundTripped.payload.urlText, nastyPayload.urlText);
    assert.equal(roundTripped.payload.nullVal, null);
    assert.deepEqual(roundTripped.payload.sentinelU, { $__u: 1 });
    assert.deepEqual(roundTripped.payload.sentinelEArr, { $__e: [1, null, null] });

    const captureScriptBin = createFakeEgoBin(
      dir,
      "fake-ego-capture",
      `const fs = require("node:fs");
const script = fs.readFileSync(0, "utf8");
const m = script.match(/writeFileSync\\("([^"]*wxtz-ego-res-[^"]*\\.json)"/);
const capturedPath = ${JSON.stringify(`${dir}/captured-script.js`)};
fs.writeFileSync(capturedPath, script, "utf8");
if (m) fs.writeFileSync(m[1], JSON.stringify({ ok: true, prefilled: true, readback: { senderName: "", mobile: "", province: "", city: "", district: "", detail: "" }, steps: [] }), "utf8");
`,
    );
    const session = new BrowserSession();
    const transport = createEgoCliTransport({
      egoBinPath: captureScriptBin,
      doudianOrigin: "http://127.0.0.1:3905",
      spaceName: "space'\"`\n\u2028\\中文",
      persistentSession: false,
      browserSession: session,
      getCloudEnvStage: () => "local",
    });
    const locators = loadEffectiveLocators();
    await session.runExclusive("pr21b_origin_isolation", async (lockToken) => {
      await transport.executeAddressModalPrefill({
        input: {
          alias: "织女'\"`\\https://fxg.jinritemai.com/raw-user-text",
          contactPhone: "13800138000",
          province: "江苏省",
          city: "苏州市",
          district: "姑苏区",
          detail: "平江路\n第1行\u2028第2行 https://fxg.jinritemai.com/keep-verbatim",
          smartFillLine: "织女 13800138000 江苏省苏州市姑苏区平江路",
        },
        locators: locators.writers.addressModal,
        lockToken,
      });
    });
    const capturedSrc = fs.readFileSync(`${dir}/captured-script.js`, "utf8");
    const decodedParams = decodeStructuredEgoParamsFromScript<{
      input: { alias: string; detail: string };
      locators: { pageUrl: string };
      _sys: { spaceName: string; doudianOrigin: string };
    }>(capturedSrc);
    assert.ok(decodedParams, "must decode structured params from generated script");
    assert.equal(decodedParams._sys.spaceName, "space'\"`\n\u2028\\中文");
    assert.equal(decodedParams._sys.doudianOrigin, "http://127.0.0.1:3905");
    assert.match(decodedParams.locators.pageUrl, /^http:\/\/127\.0\.0\.1:3905\//);
    assert.equal(
      decodedParams.input.alias,
      "织女'\"`\\https://fxg.jinritemai.com/raw-user-text",
      "doudianOrigin rewrite must never corrupt user text inside structured __P payload",
    );
    assert.equal(
      decodedParams.input.detail,
      "平江路\n第1行\u2028第2行 https://fxg.jinritemai.com/keep-verbatim",
    );
  });
});

test("T18.4 (PR-21b): error stack, exit code/signal, labeled timeout, and forensics captchaMode guard are traceable and fail-closed", async () => {
  await withTempDir("wxtz-pr21b-errors-", async (dir) => {
    const persistentThrowBin = createFakeEgoBin(
      dir,
      "fake-ego-throw",
      `const fs = require("node:fs");
const script = fs.readFileSync(0, "utf8");
const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
(async () => {
  const fn = new AsyncFn("listTaskSpaces", "taskSpace", script);
  const fakePage = {
    label: "p0",
    url: async () => "http://127.0.0.1:3905/ffa/morder/order/list",
    evaluate: async (f) => {
      const src = String(f);
      if (src.length < 80 && src.includes("location.href")) return "http://127.0.0.1:3905/ffa/morder/order/list";
      throw new TypeError("simulated_remote_dom_boom");
    },
    goto: async () => {},
  };
  const fakeTask = { pages: async () => [fakePage], tabs: async () => [{ page: fakePage }], finish: async () => {} };
  await fn(async () => [{ id: "sp1", name: "sp", ownership: "agent" }], async () => fakeTask);
  if (process.exitCode && process.exitCode !== 0) {
    process.stderr.write("POISONED_SESSION_EXIT_CODE=" + process.exitCode + "\\n");
  }
})().catch((e) => { console.error(e); process.exit(1); });
`,
    );
    const transport = createEgoCliTransport({
      egoBinPath: persistentThrowBin,
      doudianOrigin: "http://127.0.0.1:3905",
      spaceName: "sp",
      persistentSession: true,
    });
    await assert.rejects(
      () => transport.fetchProductSkuPreview!("123456"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.name, "TypeError");
        assert.match(err.message, /\[fetchProductSkuPreview\]/);
        assert.match(err.message, /simulated_remote_dom_boom/);
        assert.match(err.stack ?? "", /--- remote ego-browser stack ---/);
        assert.match(err.stack ?? "", /--- host stack ---/);
        return true;
      },
    );

    const exitCodeBin = createFakeEgoBin(
      dir,
      "fake-ego-exit23",
      `const longLine = "STDERR_TRACE_" + "X".repeat(650) + "_TAIL_MARKER";
process.stderr.write(longLine + "\\n");
process.exit(23);
`,
    );
    await assert.rejects(
      () =>
        runEgoNodeScript((out) => `void ${serializeSafeEvalArg(out)};`, {
          egoBin: exitCodeBin,
          label: "exit23_op",
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /退出码 23/);
        assert.match(msg, /\[exit23_op\]/);
        assert.match(msg, /_TAIL_MARKER/, "stderr >400 chars must be preserved up to 2000 chars");
        return true;
      },
    );

    const signalBin = createFakeEgoBin(
      dir,
      "fake-ego-sigkill",
      `process.stderr.write("CRASH_BEFORE_SIGKILL\\n");
process.kill(process.pid, "SIGKILL");
`,
    );
    await assert.rejects(
      () =>
        runEgoNodeScript((out) => `void ${serializeSafeEvalArg(out)};`, {
          egoBin: signalBin,
          label: "sigkill_op",
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /信号 SIGKILL/);
        assert.match(msg, /\[sigkill_op\]/);
        return true;
      },
    );

    const hangBin = path.join(dir, "fake-ego-hang");
    fs.writeFileSync(
      hangBin,
      `#!/bin/sh
printf 'HANG_STDERR_DETAIL\\n' >&2
exec sleep 60
`,
      { encoding: "utf8", mode: 0o755 },
    );
    let fakeNow = 10_000;
    let ticks = 0;
    await assert.rejects(
      () =>
        runEgoNodeScript((out) => `void ${serializeSafeEvalArg(out)};`, {
          egoBin: hangBin,
          timeoutMs: 1000,
          label: "hang_op",
          clock: {
            now: () => {
              ticks++;
              fakeNow += ticks <= 20 ? 25 : 2500;
              return fakeNow;
            },
            tickMs: 60,
            sleepJumpThresholdMs: 10_000,
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof WorkstationFaultError);
        assert.equal(err.faultCode, "CDP_EVAL_TIMEOUT");
        assert.match(err.message, /\[hang_op\]/);
        assert.match(err.message, /HANG_STDERR_DETAIL/);
        return true;
      },
    );
  });

  for (const badMode of ["process.exit(1)", "true || 1", "Boolean(_out.ok)"]) {
    assert.throws(
      () => buildForensicsDrainAndScreenshotSnippet("/tmp/inc", badMode as ForensicsCaptchaDetectMode),
      (err: unknown) => err instanceof TypeError,
      `buildForensicsDrainAndScreenshotSnippet must reject arbitrary JS captchaMode: ${badMode}`,
    );
  }
});

test("T18.5 (PR-21b): all 5 previously unlocked DoudianEgoCdpDriver entries enforce BrowserSession mutex + re-entrancy and preserve old-page DOM compatibility", async () => {
  let transportCalls = 0;
  const mockTransport: EgoBrowserTransport = {
    capturePassiveJson: async ({ pageUrl }) => {
      transportCalls++;
      if (pageUrl.includes("address")) {
        return makeCapture(pageUrl, [{ url: DOUDIAN_API_ENDPOINTS.addressAfterSaleList, status: 200, body: { code: 0, data: { address_list: [], normal_address_count: 0 } } }]);
      }
      if (pageUrl.includes("aftersale")) {
        return makeCapture(pageUrl, [{ url: DOUDIAN_API_ENDPOINTS.aftersaleList, status: 200, body: { code: 0, data: { items: [] } } }]);
      }
      return makeCapture(pageUrl, [{ url: DOUDIAN_API_ENDPOINTS.productList, status: 200, body: { code: 0, data: [] } }]);
    },
    drainFrontierEvents: async () => {
      transportCalls++;
      return { installed: true, wsReadyState: 1, events: [] };
    },
    probeOnlinePostDom: async ({ locators }) => {
      transportCalls++;
      return {
        ok: true,
        finalUrl: locators.pageUrl ?? "https://fxg.jinritemai.com/ffa/morder/logistics/online-post",
        authRedirected: false,
        captchaDetected: false,
        foundSelectors: [],
        missingSelectors: [],
        visibleRowCount: 0,
      };
    },
    executeCloneListing: async () => { throw new Error("unused"); },
    executeStockDrawerUpdate: async () => { throw new Error("unused"); },
    executeOnlinePostGroup: async () => { throw new Error("unused"); },
    executeAddressModalPrefill: async () => { throw new Error("unused"); },
    cancelOnlinePostPickup: async () => { throw new Error("unused"); },
  };
  const session = new BrowserSession();
  const driver = new DoudianEgoCdpDriver({ transport: mockTransport, browserSession: session });

  let releaseHolder!: () => void;
  const holderReady = new Promise<void>((resolve) => {
    void session.runExclusive("busy_holder", async () => {
      resolve();
      await new Promise<void>((r) => { releaseHolder = r; });
    });
  });
  await holderReady;

  const busyOps: Array<[string, () => Promise<unknown>]> = [
    ["drainFrontierEvents", () => driver.drainFrontierEvents()],
    ["fetchCurrentShelfProducts", () => driver.fetchCurrentShelfProducts()],
    ["probeSessionAndAddressBook", () => driver.probeSessionAndAddressBook()],
    ["probeActiveAftersalesFast", () => driver.probeActiveAftersalesFast()],
    ["probeOnlinePostDomContract", () => driver.probeOnlinePostDomContract()],
  ];
  for (const [name, op] of busyOps) {
    await assert.rejects(
      op,
      /BROWSER_BUSY/,
      `${name} must reject with BROWSER_BUSY while another task holds BrowserSession lock`,
    );
  }
  assert.equal(transportCalls, 0, "busy mutex rejections must not invoke underlying browser transport");
  releaseHolder();
  await new Promise((r) => setTimeout(r, 10));

  await session.runExclusive("reentrant_parent", async (lockToken) => {
    const fr = await driver.drainFrontierEvents();
    assert.equal(fr.installed, true);
    const shelf = await driver.fetchCurrentShelfProducts({ lockToken });
    assert.deepEqual(shelf, []);
    const addr = await driver.probeSessionAndAddressBook();
    assert.equal(addr.authRedirected, false);
    const af = await driver.probeActiveAftersalesFast({ lockToken });
    assert.deepEqual(af.activeRefundOrderIds, []);
    const probe = await driver.probeOnlinePostDomContract();
    assert.equal(probe?.ok, true);
  });
  assert.equal(transportCalls, 5, "all 5 driver methods must succeed re-entrantly under BrowserSession lock");

  const runInPage = <R>(evalExpr: string, sandbox: Record<string, unknown>): R =>
    structuredClone(
      vm.runInNewContext(evalExpr, {
        page: { evaluate: (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg) },
        ...sandbox,
      }),
    ) as R;

  const loginOut = runInPage<{ authNow: boolean; vcActive: boolean }>(
    evalCheckLoginAndVc(DOM_HELPERS_JS, serializeSafeEvalArg({ loginUrlRe: "/passport\\.jinritemai\\.com/i", auth: "authNow", captcha: "vcActive" })),
    {
      location: { href: "https://passport.jinritemai.com/login" },
      document: { querySelectorAll: () => [], body: { innerText: "" } },
      window: { innerWidth: 1280, innerHeight: 800 },
    },
  );
  assert.deepEqual(loginOut, { authNow: true, vcActive: false });

  const legacyWin: Record<PropertyKey, unknown> = {
    ["__wx" + "tzFlightLog"]: [{ riskKind: "captcha", path: "/api/test", verifyType: "slide" }],
    ["__wx" + "tzRateLimiterDelta"]: { timestamps: [101], heavyTimestamps: [202] },
  };
  const legacyDrainCfg = buildForensicsDrainParams("", "none", "/captcha/i", false).drain;
  const legacyDrained = runInPage<{
    flightLog: unknown[];
    rateDelta: { timestamps: number[]; heavyTimestamps: number[] };
    triggerPath: string;
    verifyType: string;
  }>(evalForensicsDrain(serializeSafeEvalArg(legacyDrainCfg)), {
    window: legacyWin,
    location: { href: "https://fxg.jinritemai.com/ffa/morder/order/list" },
  });
  assert.equal(legacyDrained.flightLog.length, 1);
  assert.deepEqual(legacyDrained.rateDelta, { timestamps: [101], heavyTimestamps: [202] });
  assert.equal(legacyDrained.triggerPath, "/api/test");
  assert.equal(legacyDrained.verifyType, "slide");

  const stealthWin: Record<PropertyKey, unknown> = {
    [Symbol.for(STEALTH_PAGE_STATE_SYMBOL_KEY)]: {
      flightLog: [{ riskKind: "auth_expired", path: "/api/orders", verifyType: "auth" }],
      rateLimiterDelta: { timestamps: [303], heavyTimestamps: [] },
    },
  };
  const stealthDrainCfg = buildForensicsDrainParams("", "none", "/captcha/i", true).drain;
  const stealthDrained = runInPage<{ triggerPath: string; rateDelta: { timestamps: number[] } }>(
    evalForensicsDrain(serializeSafeEvalArg(stealthDrainCfg)),
    { window: stealthWin, location: { href: "https://fxg.jinritemai.com/ffa/morder/order/list" } },
  );
  assert.equal(stealthDrained.triggerPath, "/api/orders");
  assert.deepEqual(stealthDrained.rateDelta.timestamps, [303]);

  const legacyNextBtn = {
    tagName: "LI",
    disabled: false,
    clicked: false,
    getAttribute: (k: string) => (k === "title" ? "下一页" : null),
    getBoundingClientRect: () => ({ width: 32, height: 32, left: 10, top: 10, right: 42, bottom: 42 }),
    className: "auxo-pagination-next",
    textContent: "",
    querySelector: () => null,
    scrollIntoView() {},
    click() { this.clicked = true; },
  };
  const nextRes = runInPage<{ clicked: boolean; authRedirected: boolean; captchaDetected: boolean }>(
    evalClickNextPage(DOM_HELPERS_JS, serializeSafeEvalArg({ loginUrlRe: "/passport/i" })),
    {
      HTMLElement: Object,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      location: { href: "https://fxg.jinritemai.com/ffa/morder/order/list" },
      document: {
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel.includes("pagination-next") ? [legacyNextBtn] : []),
        body: { innerText: "" },
      },
      window: { innerWidth: 1280, innerHeight: 800, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
    },
  );
  assert.equal(nextRes.clicked, true);
  assert.equal(legacyNextBtn.clicked, true);

  const probeAuth = runInPage<{ state: string; reason: string } | null>(
    evalProbeSubmitOutcome(
      DOM_HELPERS_JS,
      serializeSafeEvalArg({
        loc: loadEffectiveLocators().writers.onlinePost,
        targetIds: ["7001"],
        parentMap: {},
        loginUrlRe: "/passport\\.jinritemai\\.com/i",
        authErrRe: "/登录失效/i",
        captchaErrRe: "/安全验证/i",
      }),
    ),
    {
      location: { href: "https://passport.jinritemai.com/login" },
      document: { querySelectorAll: () => [], body: { innerText: "" } },
      window: { innerWidth: 1280, innerHeight: 800 },
    },
  );
  assert.equal(probeAuth?.state, "auth");

  const cancelDomCode = evalCancelOnlinePostPickupDom(
    DOM_HELPERS_JS,
    serializeSafeEvalArg({
      loc: loadEffectiveLocators().writers.onlinePost,
      oid: "7001",
      track: "YT1234567890",
      loginUrlRe: "/passport\\.jinritemai\\.com/i",
    }),
  );
  assert.match(cancelDomCode, /^page\.evaluate\(/);
});

test("T18.6 (PR-21b interrogate regressions): fault classification, export origin rewrite, codec Date/sparse/__proto__, standalone forensics, argExpr validation, anchored decoder, heavyPrefixes, and RPC bizCode", async () => {
  const sparse = new Array<unknown>(3);
  sparse[0] = 1;
  sparse[2] = 3;
  const protoInput: Record<string, unknown> = { ok: true };
  Object.defineProperty(protoInput, "__proto__", {
    value: { polluted: true },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const codecOut = decodeStructuredEgoParams<{
    sparse: unknown[];
    createdAt: string;
    link: string;
    buf: { type: string; data: number[] };
    proto: Record<string, unknown>;
  }>(
    encodeStructuredEgoParams({
      sparse,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      link: new URL("https://example.com/a"),
      buf: Buffer.from("hi"),
      proto: protoInput,
    }),
  );
  assert.equal(codecOut.sparse[1], undefined);
  assert.equal(codecOut.createdAt, "2026-01-01T00:00:00.000Z");
  assert.equal(codecOut.link, "https://example.com/a");
  assert.deepEqual(codecOut.buf, { type: "Buffer", data: [104, 105] });
  assert.equal(Object.prototype.hasOwnProperty.call(codecOut.proto, "__proto__"), true);
  assert.equal((codecOut.proto as { polluted?: unknown }).polluted, undefined);

  for (const badArg of ["return", "await", "import.meta", "{ a: return }"]) {
    assert.throws(
      () => evalInPage((x: unknown) => x, badArg),
      (err: unknown) => err instanceof TypeError,
      `evalInPage must reject keyword/invalid argExpr: ${badArg}`,
    );
  }
  assert.match(evalInPage((x: unknown) => x, "{ ids: [1, 2], loc: LOC }"), /^page\.evaluate\(/);
  assert.throws(
    () => serializeSafeEvalArg(protoInput),
    (err: unknown) => err instanceof TypeError,
    "serializeSafeEvalArg must reject own __proto__ key",
  );

  const forgedB64 = encodeStructuredEgoParams({ fake: true });
  assert.equal(
    decodeStructuredEgoParamsFromScript(`;{\nconst msg = 'const __P = (x => x)("${forgedB64}");\n';\n}\n`),
    null,
  );
  const crlfB64 = encodeStructuredEgoParams({ ok: 1 });
  assert.deepEqual(
    decodeStructuredEgoParamsFromScript(`;{\r\nconst __P = ((b)=>b)("${crlfB64}");\r\n}\r\n`),
    { ok: 1 },
  );

  const riskSnippet = buildInPageRiskFetchSnippet({
    heavyPathPrefixes: ["https://fxg.jinritemai.com/custom/heavy", "/path/with\u2028ls"],
  });
  assert.equal(riskSnippet.includes("\u2028"), false);
  const rewrittenRisk = riskSnippet.replaceAll("https://fxg.jinritemai.com", "http://127.0.0.1:3905");
  const parsedHeavy = vm.runInNewContext(`${rewrittenRisk}\n_NET_RATE_CFG.heavyPathPrefixes;`, {
    window: {},
    location: { origin: "http://127.0.0.1:3905" },
  });
  assert.deepEqual(structuredClone(parsedHeavy), ["https://fxg.jinritemai.com/custom/heavy", "/path/with\u2028ls"]);

  await withTempDir("wxtz-pr21b-interrogate-", async (dir) => {
    const standaloneSnippet = buildForensicsDrainAndScreenshotSnippet(dir, "error_text", true, "/CAPTCHA_REQUIRED/i");
    const AsyncFn = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (...vals: unknown[]) => Promise<{ screenshotPath?: string }>;
    const snap = await new AsyncFn("fs", "page", "_out", `${standaloneSnippet}\nreturn _forensicsSnap;`)(
      fs,
      {
        evaluate: async () => ({ flightLog: [], rateDelta: { timestamps: [], heavyTimestamps: [] }, pageUrl: "", triggerPath: "", verifyType: "" }),
        screenshot: async ({ path: p }: { path: string }) => { fs.writeFileSync(p, "png"); },
      },
      { error: "CAPTCHA_REQUIRED: slider" },
    );
    assert.ok(snap.screenshotPath && fs.existsSync(snap.screenshotPath));

    const makeExecBin = (name: string, gotoThrowCode: string) =>
      createFakeEgoBin(
        dir,
        name,
        `const fs = require("node:fs");
const script = fs.readFileSync(0, "utf8");
const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
const fakePage = {
  label: "p0", url: async () => "about:blank", cdp: async () => {}, events: async () => [], evaluate: async () => "about:blank",
  goto: async () => { ${gotoThrowCode} },
};
const fakeTask = { pages: async () => [fakePage], tabs: async () => [{ page: fakePage }], finish: async () => {} };
(async () => {
  await new AsyncFn("listTaskSpaces", "taskSpace", script)(async () => [{ id: "sp1", name: "sp", ownership: "agent" }], async () => fakeTask);
})().catch((e) => { console.error(e); process.exit(1); });
`,
      );

    const timeoutTransport = createEgoCliTransport({
      egoBinPath: makeExecBin("ego-goto-timeout", 'const e = new Error("page.goto: Timeout 35000ms exceeded."); e.name = "TimeoutError"; throw e;'),
      doudianOrigin: "http://127.0.0.1:3905",
      persistentSession: false,
    });
    await assert.rejects(
      () => timeoutTransport.capturePassiveJson({ pageUrl: "https://fxg.jinritemai.com/ffa/morder/order/list", urlPatterns: ["/api/order/searchlist"], noAutoRecover: true }),
      (err: unknown) => {
        assert.equal(classifyWorkstationFault(err).code, "CDP_EVAL_TIMEOUT");
        assert.equal(isBrowserNetworkHangError(err), true);
        return true;
      },
    );

    const crashTransport = createEgoCliTransport({
      egoBinPath: makeExecBin("ego-page-crash", 'throw new Error("Page crashed");'),
      doudianOrigin: "http://127.0.0.1:3905",
      persistentSession: false,
    });
    await assert.rejects(
      () => crashTransport.capturePassiveJson({ pageUrl: "https://fxg.jinritemai.com/ffa/morder/order/list", urlPatterns: ["/api/order/searchlist"], noAutoRecover: true }),
      (err: unknown) => {
        assert.equal(classifyWorkstationFault(err).code, "CDP_BROWSER_DISCONNECTED");
        assert.equal(isBrowserNetworkHangError(err), true);
        return true;
      },
    );

    const selMissBin = createFakeEgoBin(dir, "ego-selmiss", 'process.stderr.write("Error: waitForSelector(#x) timeout\\n"); process.exit(1);\n');
    await assert.rejects(
      () => runEgoNodeScript(() => "", { egoBin: selMissBin, label: "executeCloneListing" }),
      (err: unknown) => {
        assert.equal(classifyWorkstationFault(err).code, "TRANSIENT_OR_UNKNOWN");
        assert.equal(isBrowserNetworkHangError(err), false);
        return true;
      },
    );

    const navTimeoutBin = createFakeEgoBin(dir, "ego-navtimeout", 'process.stderr.write("PageNavigationTimeoutError: Timeout 35000ms exceeded\\n"); process.exit(1);\n');
    await assert.rejects(
      () => runEgoNodeScript(() => "", { egoBin: navTimeoutBin, label: "capturePassiveJson:orderList" }),
      (err: unknown) => {
        assert.equal(classifyWorkstationFault(err).code, "CDP_EVAL_TIMEOUT");
        assert.equal(isBrowserNetworkHangError(err), true);
        return true;
      },
    );

    const sigkillBin = createFakeEgoBin(dir, "ego-sigkill-cls", 'process.kill(process.pid, "SIGKILL");\n');
    await assert.rejects(
      () => runEgoNodeScript(() => "", { egoBin: sigkillBin, label: "runDeltaProbe" }),
      (err: unknown) => {
        assert.equal(classifyWorkstationFault(err).code, "CDP_BROWSER_DISCONNECTED");
        assert.equal(isBrowserNetworkHangError(err), true);
        return true;
      },
    );

    const exportCapturePath = `${dir}/export-captured.js`;
    const exportBin = createFakeEgoBin(
      dir,
      "ego-export-origin",
      `const fs = require("node:fs");
const script = fs.readFileSync(0, "utf8");
fs.writeFileSync(${JSON.stringify(exportCapturePath)}, script, "utf8");
const m = script.match(/writeFileSync\\("([^"]*wxtz-ego-res-[^"]*\\.json)"/);
if (m) fs.writeFileSync(m[1], JSON.stringify({ ok: false, reportKind: "orders", status: "failed", reason: "mock" }), "utf8");
`,
    );
    const expSession = new BrowserSession();
    const expTransport = createEgoCliTransport({
      egoBinPath: exportBin,
      doudianOrigin: "http://127.0.0.1:3905",
      persistentSession: false,
      browserSession: expSession,
      getCloudEnvStage: () => "local",
    });
    await expSession.runExclusive("export_origin_test", (lockToken) =>
      expTransport.triggerExportReport!({ reportKind: "orders", startSec: 1700000000, endSec: 1700003600, saveDir: dir, lockToken }),
    );
    const decodedExp = decodeStructuredEgoParamsFromScript<{ exportCfg: { exportPageUrl: string } }>(
      fs.readFileSync(exportCapturePath, "utf8"),
    );
    assert.equal(decodedExp?.exportCfg.exportPageUrl, "http://127.0.0.1:3905/ffa/morder/order/export");

    const rpcBizBin = createFakeEgoBin(
      dir,
      "ego-rpc-biz50001",
      `const fs = require("node:fs");
const script = fs.readFileSync(0, "utf8");
const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
const fakePage = {
  label: "p0", url: async () => "http://127.0.0.1:3905/ffa/morder/logistics/online-post", goto: async () => {},
  evaluate: async (fn, arg) => {
    const src = String(fn);
    if (src.includes("location.href") && src.length < 80) return "http://127.0.0.1:3905/ffa/morder/logistics/online-post";
    if (typeof arg === "string") return { waitMs: 0, abortedByCaptcha: false };
    if (arg && typeof arg === "object" && "u" in arg) {
      const u = String(arg.u || "");
      if (u.includes("package_combine_config")) return { ok: true, status: 200, body: { code: 0, data: { config_value: JSON.stringify({ status: 0 }) } } };
      if (u.includes("getAfterSaleList")) return { ok: true, status: 200, body: { code: 0, data: { address_list: [{ user_name: "ZJ26101", mobile: "13800138000", province_name: "浙江省", city_name: "杭州市", detail: "测试路1号" }], total: 1 } } };
      if (u.includes("/api/order/searchlist")) return { ok: true, status: 200, body: { code: 50001, msg: "系统繁忙请稍后重试" } };
      return { ok: true, status: 200, body: { code: 0, data: {} } };
    }
    if (src.includes("flightLog")) return { flightLog: [], rateDelta: { timestamps: [], heavyTimestamps: [] }, pageUrl: "", triggerPath: "", verifyType: "" };
    return "";
  },
};
const fakeTask = { pages: async () => [fakePage], tabs: async () => [{ page: fakePage }], finish: async () => {} };
(async () => {
  await new AsyncFn("listTaskSpaces", "taskSpace", script)(async () => [{ id: "sp1", name: "sp", ownership: "agent" }], async () => fakeTask);
})().catch((e) => { console.error(e); process.exit(1); });
`,
    );
    const rpcSession = new BrowserSession();
    const rpcTransport = createEgoCliTransport({
      egoBinPath: rpcBizBin,
      doudianOrigin: "http://127.0.0.1:3905",
      persistentSession: false,
      browserSession: rpcSession,
      getCloudEnvStage: () => "local",
    });
    const rpcRes = await rpcSession.runExclusive("rpc_biz50001", (lockToken) =>
      rpcTransport.executeOnlinePostGroup({
        input: {
          weaverId: "w_test",
          weaverNo: "ZJ26101",
          doudianAddressAlias: "ZJ26101",
          targetOrderIds: [assertOutboundDoudianOrderId("6948210000000000001")],
          knownRefundedOrderIds: [],
          mode: "confirm_once",
          preferDirectRpc: true,
          dryRunReset: true,
          primaryCarrier: "yunda",
          fallbackCarrier: "zhongtong",
          maxFreightFen: 600,
        },
        locators: loadEffectiveLocators().writers.onlinePost,
        lockToken,
      }),
    );
    assert.ok(
      rpcRes.firstSnapshot.blockingAlerts.some((a) => a.includes("50001") && a.includes("系统繁忙请稍后重试")),
      `snapshot 1 must preserve biz code 50001, got: ${JSON.stringify(rpcRes.firstSnapshot.blockingAlerts)}`,
    );
    assert.ok(rpcRes.secondSnapshot, "secondSnapshot must be present");
    assert.ok(
      rpcRes.secondSnapshot.blockingAlerts.some((a) => a.includes("二次快照拉取 searchlist 失败") && a.includes("50001")),
      `snapshot 2 must preserve biz code 50001, got: ${JSON.stringify(rpcRes.secondSnapshot.blockingAlerts)}`,
    );
  });
});
