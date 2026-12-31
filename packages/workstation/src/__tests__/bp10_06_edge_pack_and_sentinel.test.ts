import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import {
  DEFAULT_PROD_API_URL,
  collectEdgePackRegexEntries,
  createDriftBreakerState,
  parseDriftBreakerState,
  validateDoudianEdgePack,
} from "@wxtz/shared";
import safeRegex from "safe-regex2";
import { attemptAriaSelectorHeal, persistLocatorOverride } from "../ariaHealer.ts";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import {
  getBaseEdgePackPath,
  loadValidatedEdgePack,
  readDriftBreakerState,
  writeDriftBreakerState,
} from "../edgePackLoader.ts";
import { DOM_HELPERS_JS } from "../ego/inPageSnippets.ts";
import {
  DEFAULT_INPAGE_PRESALE_RULES,
  evalSelectShipMode,
} from "../ego/in-page/listingAndAddressDom.ts";
import { buildReadPageShopIdEval } from "../ego/riskForensics.ts";
import { renderDigitalTwinPage } from "../../../../scripts/sim/digitalTwinHtml.ts";
import { makeMockCloud, makeTransport, withTempDir } from "./_helpers.ts";

interface CanaryPackResult {
  ok: boolean;
  status: string;
  mode?: string;
  regexCount?: number;
  testShopId?: string;
  ariaSnapshotPath?: string;
  exitCode?: number;
  clearedBreaker?: boolean;
  errors?: string[];
  driftedModules?: Array<{ module: string; reason: string; failedChecks?: string[] }>;
}

const loadDevFlever = async () =>
  (await import(new URL("../../../../scripts/dev-flever.mjs", import.meta.url).href)) as {
    buildCanaryEgoScript: (opts: Record<string, unknown>) => string;
    runDefaultEgoCanaryProbe: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
    validateLocalEdgePackWithSafeRegex: (p?: string) => { ok: boolean; regexCount?: number; errors?: string[] };
    runCanaryPackCheck: (opts: Record<string, unknown>) => Promise<CanaryPackResult>;
  };

const loadSentinel = async () =>
  (await import(new URL("../../../../scripts/flever-drift-sentinel.mjs", import.meta.url).href)) as {
    runFleverDriftSentinel: (opts: Record<string, unknown>) => Promise<CanaryPackResult>;
  };

const loadManageDaemons = async () =>
  (await import(new URL("../../../../scripts/manage-daemons.mjs", import.meta.url).href)) as {
    selectTargets: (
      raw: string | undefined,
      action?: string,
      opts?: { warn?: (msg: string) => void },
    ) => Array<{ key: string }>;
  };

const TEST_ENV = {
  WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1: "111222333",
  WXTZ_DOUDIAN_TEST_SHOP_SLOT: "FLEVER",
  WXTZ_DOUDIAN_TEST_SHOP_ID: "999888777",
};

test("[BP10-06] declarative edge pack passes safe-regex2 and blocks ReDoS, JS vectors, proto keys, and out-of-domain URLs", async () => {
  const { validateLocalEdgePackWithSafeRegex } = await loadDevFlever();
  const basePath = getBaseEdgePackPath();
  const check = validateLocalEdgePackWithSafeRegex(basePath);
  assert.equal(check.ok, true, `base pack must pass safe-regex2: ${JSON.stringify(check.errors ?? [])}`);
  assert.ok((check.regexCount ?? 0) >= 12, "must scan both writer regexes and presaleRules regexes");

  const baseRaw = JSON.parse(fs.readFileSync(basePath, "utf8")) as Record<string, unknown>;
  const pack = loadValidatedEdgePack({ basePath, isSafeRegex: (p) => safeRegex(p) });
  const regexEntries = collectEdgePackRegexEntries(pack);
  for (const entry of regexEntries) {
    assert.equal(safeRegex(entry.pattern), true, `regex ${entry.path} must be linear-safe`);
  }

  // Parity lock between DEFAULT_INPAGE_PRESALE_RULES and doudian-locators.json#presaleRules
  assert.deepEqual(DEFAULT_INPAGE_PRESALE_RULES, pack.presaleRules);

  // 1) Nested quantifier ReDoS rejected
  const redosPack = structuredClone(baseRaw) as { presaleRules: Record<string, string> };
  redosPack.presaleRules.mixedExcludeRegex = "(a+)+$";
  const redosRes = validateDoudianEdgePack(redosPack, { isSafeRegex: (p) => safeRegex(p) });
  assert.equal(redosRes.ok, false);
  assert.ok(redosRes.errors.some((e) => /unsafe regex/i.test(e)));

  // 2) Executable JS smuggling rejected
  const jsPack = structuredClone(baseRaw) as { writers: { onlinePost: Record<string, string> } };
  jsPack.writers.onlinePost.searchButtonText = "javascript:eval(1)";
  const jsRes = validateDoudianEdgePack(jsPack, { isSafeRegex: (p) => safeRegex(p) });
  assert.equal(jsRes.ok, false);
  assert.ok(jsRes.errors.some((e) => /executable JS/i.test(e)));

  // 3) Out-of-domain URL rejected
  const badUrlPack = structuredClone(baseRaw) as { passiveJsonEndpoints: { goodsList: { pageUrl: string } } };
  badUrlPack.passiveJsonEndpoints.goodsList.pageUrl = "https://evil.example.com/ffa/g/list";
  const badUrlRes = validateDoudianEdgePack(badUrlPack, { isSafeRegex: (p) => safeRegex(p) });
  assert.equal(badUrlRes.ok, false);
  assert.ok(badUrlRes.errors.some((e) => /domain/i.test(e)));

  // 4) Unsafe shop_id identifier segment rejected
  const badPathPack = structuredClone(baseRaw) as { shopIdExtract: { primaryGlobalPaths: string[][] } };
  badPathPack.shopIdExtract.primaryGlobalPaths.push(["window", "eval"]);
  const badPathRes = validateDoudianEdgePack(badPathPack, { isSafeRegex: (p) => safeRegex(p) });
  assert.equal(badPathRes.ok, false);
  assert.ok(badPathRes.errors.some((e) => /invalid identifier segment/i.test(e)));

  // 5) Own __proto__ key rejected
  const protoRaw = JSON.parse(`{"__proto__":{"polluted":true}}`) as Record<string, unknown>;
  const protoMerged = { ...structuredClone(baseRaw), ...protoRaw };
  Object.defineProperty(protoMerged, "__proto__", { value: { polluted: true }, enumerable: true });
  const protoRes = validateDoudianEdgePack(protoMerged, { isSafeRegex: (p) => safeRegex(p) });
  assert.equal(protoRes.ok, false);
  assert.ok(protoRes.errors.some((e) => /prototype key/i.test(e)));

  // 6) Interrogate regressions: nested quantifier ReDoS without safe-regex2, /\evil.com, array *Url/*Regex, compact JS URI
  const nestedRedos = structuredClone(baseRaw) as { presaleRules: Record<string, string> };
  nestedRedos.presaleRules.mixedExcludeRegex = "((a)+)+";
  assert.equal(validateDoudianEdgePack(nestedRedos).ok, false);
  nestedRedos.presaleRules.mixedExcludeRegex = "(a+){10}";
  assert.equal(validateDoudianEdgePack(nestedRedos).ok, false);

  const slashEvil = structuredClone(baseRaw) as { passiveJsonEndpoints: { goodsList: { pageUrl: string } } };
  slashEvil.passiveJsonEndpoints.goodsList.pageUrl = "/\\evil.com";
  assert.equal(validateDoudianEdgePack(slashEvil).ok, false);

  const arrBypass = structuredClone(baseRaw) as { writers: { productClone: Record<string, unknown> } };
  arrBypass.writers.productClone.evilUrl = ["https://evil.example.com/pwn"];
  arrBypass.writers.productClone.evilRegex = ["((a)+)+"];
  assert.equal(validateDoudianEdgePack(arrBypass).ok, false);

  const tabJs = structuredClone(baseRaw) as { writers: { onlinePost: Record<string, string> } };
  tabJs.writers.onlinePost.searchButtonText = "java\tscript:alert(1)";
  assert.equal(validateDoudianEdgePack(tabJs).ok, false);

  // 7) DeepSeek F01: safe non-capturing/named/lookahead groups pass hasObviousReDoS
  const safeGroups = structuredClone(baseRaw) as { presaleRules: Record<string, string> };
  for (const pat of ["(?:foo|bar)+", "(?<id>\\d+)", "(?=预售)预售", "(?:全款预售|预售)+", "a+?b*?c??"]) {
    safeGroups.presaleRules.mixedExcludeRegex = pat;
    assert.equal(validateDoudianEdgePack(safeGroups).ok, true, `safe group pattern should pass: ${pat}`);
  }

  // 8) Built-in repetition budget (> 25) matches safe-regex2 even when isSafeRegex is omitted at runtime
  const budgetRedos = structuredClone(baseRaw) as { presaleRules: Record<string, string> };
  const exponentialRepBudget = `${"a?".repeat(26)}${"a".repeat(26)}`;
  assert.equal(safeRegex(exponentialRepBudget), false);
  budgetRedos.presaleRules.mixedExcludeRegex = exponentialRepBudget;
  assert.equal(validateDoudianEdgePack(budgetRedos).ok, false, "built-in hasObviousReDoS must reject > 25 repetitions without safe-regex2");
});

test("[BP10-06] ariaHealer rejects executable JS, ReDoS regex, proto section, and overlong overrides", async () => {
  await withTempDir("wxtz-bp10-06-heal-", async (dir) => {
    const overridePath = path.join(dir, "locators.override.json");
    assert.throws(
      () => persistLocatorOverride(overridePath, "onlinePost", "submitButtonRegex", "((a)+)+"),
      /回溯风险/,
    );
    assert.throws(
      () => persistLocatorOverride(overridePath, "onlinePost", "submitButtonRegex", `${"a?".repeat(26)}${"a".repeat(26)}`),
      /回溯风险/,
    );
    assert.throws(
      () => persistLocatorOverride(overridePath, "onlinePost", "searchButtonText", "javascript:alert(1)"),
      /可执行脚本/,
    );
    assert.throws(
      () => persistLocatorOverride(overridePath, "__proto__" as never, "polluted", "YES"),
      /非法定位器分组/,
    );
    assert.equal(({} as { polluted?: unknown }).polluted, undefined);
    assert.throws(
      () => persistLocatorOverride(overridePath, "onlinePost", "searchButtonText", "x".repeat(300)),
      /<= 260/,
    );
    fs.writeFileSync(overridePath, JSON.stringify({ writers: { onlinePost: "corrupt" } }), "utf8");
    persistLocatorOverride(overridePath, "onlinePost", "searchButtonText", "查询");
    assert.equal(loadValidatedEdgePack({ overridePath }).writers.onlinePost.searchButtonText, "查询");

    // Override rewrite preserves string[] entries (DeepSeek F02)
    fs.writeFileSync(
      overridePath,
      JSON.stringify({ writers: { stockDrawer: { openTriggerTexts: ["补充库存", "修改库存"] } } }),
      "utf8",
    );
    persistLocatorOverride(overridePath, "onlinePost", "searchButtonText", "查询");
    assert.deepEqual(
      loadValidatedEdgePack({ overridePath }).writers.stockDrawer.openTriggerTexts,
      ["补充库存", "修改库存"],
    );

    // Override cannot replace URL/template keys
    fs.writeFileSync(overridePath, JSON.stringify({ writers: { productClone: { cloneUrlTemplate: "https://evil.example.com/x" } } }), "utf8");
    assert.match(loadValidatedEdgePack({ overridePath }).writers.productClone.cloneUrlTemplate ?? "", /^https:\/\/fxg\.jinritemai\.com\//);
    const healJs = await attemptAriaSelectorHeal({
      healerUrl: "https://example.com/heal",
      section: "onlinePost",
      fieldKey: "searchButtonText",
      failedSelector: "#x",
      ariaSnapshot: "",
      verifyCandidate: async () => true,
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, selector: "() => eval('x')" }), { status: 200 }),
    });
    assert.equal(healJs.healed, false);
    assert.match(healJs.reason, /可执行脚本/);
  });
});

test("[BP10-06] #141 shopIdExtract and #142 presaleRules react purely to declarative pack data in <2s", async () => {
  const t0 = Date.now();
  // #141: custom global path in declarative rules
  const customShopIdEval = buildReadPageShopIdEval({
    primaryGlobalPaths: [["__CUSTOM_2027_SHOP__", "meta", "id"]],
    fallbackGlobalPaths: [],
    cookieKeys: ["shop_id"],
    queryKeys: ["shop_id"],
    invalidLiterals: ["0", "null"],
    maxLength: 64,
  });
  const gotShopId = String(
    vm.runInNewContext(customShopIdEval, {
      page: { evaluate: (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg) },
      window: { __CUSTOM_2027_SHOP__: { meta: { id: "555666777" } }, __shop_id: "111" },
      document: { cookie: "" },
      location: { search: "" },
      URLSearchParams,
      console,
    }),
  );
  assert.equal(gotShopId, "555666777");

  // Interrogate regression: cookieKeys regex injection must never leak sessionid or abort fallbacks
  const injectedCookieEval = buildReadPageShopIdEval({
    primaryGlobalPaths: [["__shop_id"]],
    fallbackGlobalPaths: [],
    cookieKeys: ["(?:sessionid|shop_id)", "["],
    queryKeys: ["shop_id"],
    invalidLiterals: ["0", "null"],
    maxLength: 64,
  });
  const noLeak = String(
    vm.runInNewContext(injectedCookieEval, {
      page: { evaluate: (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg) },
      window: { __shop_id: "888888" },
      document: { cookie: "sessionid=TOP_SECRET; shop_id=123456" },
      location: { search: "" },
      URLSearchParams,
      console,
    }),
  );
  assert.equal(noLeak, "888888");

  // #142: custom presale radio label in declarative rules
  class MiniEl {
    tagName: string;
    className = "";
    textContent = "";
    checked = false;
    disabled = false;
    type = "radio";
    children: MiniEl[] = [];
    parentElement: MiniEl | null = null;
    constructor(tag: string, text = "", className = "") {
      this.tagName = tag.toUpperCase();
      this.textContent = text;
      this.className = className;
    }
    append(...kids: MiniEl[]) {
      for (const k of kids) {
        k.parentElement = this;
        this.children.push(k);
      }
      return this;
    }
    getAttribute() { return null; }
    getBoundingClientRect() { return { width: 100, height: 30 }; }
    scrollIntoView() {}
    click() {}
    querySelectorAll(sel: string): MiniEl[] {
      const out: MiniEl[] = [];
      const walk = (n: MiniEl) => {
        for (const ch of n.children) {
          if (sel.includes("label") && ch.tagName === "LABEL") out.push(ch);
          else if (sel.includes("input") && ch.tagName === "INPUT") out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel: string): MiniEl | null { return this.querySelectorAll(sel)[0] ?? null; }
  }
  const root = new MiniEl("div");
  const customLabel = new MiniEl("label", "订制排产发货", "auxo-radio-wrapper");
  customLabel.append(new MiniEl("input"));
  root.append(customLabel);

  const script = evalSelectShipMode(DOM_HELPERS_JS, "ARG", {
    ...DEFAULT_INPAGE_PRESALE_RULES,
    presaleLabelRegex: "^订制排产发货$",
  });
  const res = await vm.runInNewContext(
    `(async () => { const page = { evaluate: (fn, arg) => fn(arg) }; return await ${script}; })()`,
    {
      ARG: { kind: "presale", presaleText: "全款预售", spotText: "现货" },
      document: root,
      window: {
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
        HTMLInputElement: MiniEl,
      },
      HTMLElement: MiniEl,
      HTMLInputElement: MiniEl,
      setTimeout,
    },
  ) as { ok: boolean; matchedLabel?: string };
  assert.equal(res.ok, true);
  assert.equal(res.matchedLabel, "订制排产发货");
  const maxFixtureMs = process.env.CI ? 10_000 : 2000;
  assert.ok(Date.now() - t0 < maxFixtureMs, `declarative #141/#142 fixture checks must run in <${maxFixtureMs}ms`);
});

test("[BP10-06] dev:flever --canary-pack and flever-drift-sentinel handle dry-run, shop mismatch, captcha pause, drift breaker, and recovery", async () => {
  const { runCanaryPackCheck } = await loadDevFlever();
  const { runFleverDriftSentinel } = await loadSentinel();
  await withTempDir("wxtz-bp10-06-sentinel-", async (dir) => {
    const breakerPath = path.join(dir, "doudian-drift-breaker.json");
    const snapshotDir = path.join(dir, "snapshots");

    // 1) Dry-run canary passes offline
    const dryRes = await runCanaryPackCheck({ env: TEST_ENV, dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.mode, "dry_run");
    assert.equal(dryRes.testShopId, "999888777");

    // 2) prod_shop observed in browser is blocked, and empty observedShopId fails closed
    const mismatchRes = await runCanaryPackCheck({
      env: TEST_ENV,
      breakerPath,
      snapshotDir,
      writeBreaker: true,
      probeRunner: async () => ({ status: "ok", observedShopId: "111222333", driftedModules: [] }),
    });
    assert.equal(mismatchRes.ok, false);
    assert.equal(mismatchRes.status, "shop_mismatch");

    const emptyShopRes = await runCanaryPackCheck({
      env: TEST_ENV,
      breakerPath,
      snapshotDir,
      writeBreaker: true,
      probeRunner: async () => ({ status: "ok", observedShopId: "", driftedModules: [] }),
    });
    assert.equal(emptyShopRes.ok, false);
    assert.equal(emptyShopRes.status, "shop_mismatch");

    // status=drift_detected with empty driftedModules must fail closed (never return ok)
    const emptyDriftRes = await runCanaryPackCheck({
      env: TEST_ENV,
      breakerPath,
      snapshotDir,
      writeBreaker: true,
      probeRunner: async () => ({ status: "drift_detected", observedShopId: "999888777", driftedModules: [] }),
    });
    assert.equal(emptyDriftRes.ok, false);
    assert.equal(emptyDriftRes.status, "probe_error");

    // 3) Captcha stops passively with exitCode 2, sends single alert, does NOT write drift breaker
    const alerts: Array<{ kind: string; severity: string }> = [];
    const fakeNotifier = {
      send: async (p: { kind: string; severity: string }) => {
        alerts.push({ kind: p.kind, severity: p.severity });
        return { sent: true };
      },
    };
    const capRes = await runFleverDriftSentinel({
      env: TEST_ENV,
      breakerPath,
      snapshotDir,
      alertNotifier: fakeNotifier,
      probeRunner: async () => ({
        status: "paused_human_verify",
        verifyType: "captcha",
        reason: "触发滑块验证",
      }),
    });
    assert.equal(capRes.exitCode, 2);
    assert.equal(capRes.status, "paused_human_verify");
    assert.equal(fs.existsSync(breakerPath), false, "captcha must not create a false drift breaker");
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.kind, "flever_sentinel_captcha");

    // 4) Drift detected writes atomic 0600 breaker FIRST + redacted ARIA snapshot + critical alert
    const driftRes = await runFleverDriftSentinel({
      env: TEST_ENV,
      breakerPath,
      snapshotDir,
      alertNotifier: fakeNotifier,
      probeRunner: async () => ({
        status: "drift_detected",
        observedShopId: "999888777",
        driftedModules: [
          { module: "onlinePost", reason: "#order_id missing", failedChecks: ["#order_id"] },
          { module: "presaleRules", reason: "预售单选框变更", failedChecks: ["presaleLabelRegex"] },
        ],
        ariaSnapshot: "订单号 6957000000000800099 手机 13812345678 token=secret123",
      }),
    });
    assert.equal(driftRes.exitCode, 3);
    assert.equal(driftRes.status, "drift_detected");
    assert.equal(fs.existsSync(breakerPath), true);
    const saved = readDriftBreakerState(breakerPath);
    assert.equal(saved?.active, true);
    assert.equal(saved?.modules.onlinePost?.action, "confirm_once");
    assert.equal(saved?.modules.presaleRules?.action, "xlsx_fallback");
    const snapText = fs.readFileSync(driftRes.ariaSnapshotPath!, "utf8");
    assert.equal(snapText.includes("6957000000000800099"), false, "order ID must be redacted");
    assert.equal(snapText.includes("13812345678"), false, "phone must be redacted");

    // 5) Healthy recovery clears sentinel-sourced breaker, but preserves manual breaker
    const okRes = await runFleverDriftSentinel({
      env: TEST_ENV,
      breakerPath,
      snapshotDir,
      alertNotifier: fakeNotifier,
      probeRunner: async () => ({ status: "ok", observedShopId: "999888777", driftedModules: [] }),
    });
    assert.equal(okRes.exitCode, 0);
    assert.equal(okRes.clearedBreaker, true);
    assert.equal(fs.existsSync(breakerPath), false);

    // Corrupt breaker file must fail closed on D1 instead of returning null
    fs.writeFileSync(breakerPath, "{not-valid-json", "utf8");
    const corruptState = readDriftBreakerState(breakerPath);
    assert.equal(corruptState?.active, true);
    assert.equal(corruptState?.modules.onlinePost?.action, "confirm_once");

    // Preserves manual breaker across both drift detection and healthy pass
    writeDriftBreakerState(
      createDriftBreakerState({
        source: "manual",
        shopSlot: "D1",
        driftedModules: [{ module: "stockDrawer", reason: "manual hold" }],
      }),
      breakerPath,
    );
    await runFleverDriftSentinel({
      env: TEST_ENV,
      breakerPath,
      snapshotDir,
      alertNotifier: fakeNotifier,
      probeRunner: async () => ({
        status: "drift_detected",
        observedShopId: "999888777",
        driftedModules: [{ module: "onlinePost", reason: "new drift" }],
      }),
    });
    const afterDriftManual = readDriftBreakerState(breakerPath);
    assert.equal(afterDriftManual?.source, "manual");
    assert.equal(afterDriftManual?.modules.stockDrawer?.reason, "manual hold");
    assert.equal(afterDriftManual?.modules.onlinePost?.reason, "new drift");

    const keepManual = await runFleverDriftSentinel({
      env: TEST_ENV,
      breakerPath,
      snapshotDir,
      alertNotifier: fakeNotifier,
      probeRunner: async () => ({ status: "ok", observedShopId: "999888777", driftedModules: [] }),
    });
    assert.equal(keepManual.clearedBreaker, false);
    assert.equal(readDriftBreakerState(breakerPath)?.active, true);

    // Truthful alertSent when notifier fails
    const failAlertRes = await runFleverDriftSentinel({
      env: TEST_ENV,
      breakerPath,
      snapshotDir,
      alertNotifier: { send: async () => ({ sent: false, skippedReason: "invalid_url" }) },
      probeRunner: async () => ({ status: "paused_human_verify", verifyType: "captcha", reason: "cap" }),
    });
    assert.equal((failAlertRes as { alertSent?: boolean }).alertSent, false);

    // DeepSeek F04/F05/F07: invalid plan short-circuits before probe; unwritable snapshot does not skip breaker write; probe error alerts
    const invalidPlanRes = await runCanaryPackCheck({
      env: TEST_ENV,
      plan: { ok: false, errors: ["missing shop"] },
      probeRunner: async () => { throw new Error("must not be called"); },
    });
    assert.equal(invalidPlanRes.ok, false);
    assert.equal(invalidPlanRes.status, "invalid_plan");

    const errAlerts: string[] = [];
    const thrownRes = await runFleverDriftSentinel({
      env: TEST_ENV,
      breakerPath,
      snapshotDir,
      alertNotifier: { send: async (p: { kind: string }) => { errAlerts.push(p.kind); return { sent: true }; } },
      probeRunner: async () => { throw new Error("ego-browser timeout"); },
    });
    assert.equal(thrownRes.exitCode, 1);
    assert.equal(thrownRes.status, "probe_error");
    assert.deepEqual(errAlerts, ["flever_sentinel_error"]);

    const blockerFileAsDir = path.join(dir, "not-a-dir");
    fs.writeFileSync(blockerFileAsDir, "file", "utf8");
    const breakerOnlyPath = path.join(dir, "breaker-first.json");
    const snapFailRes = await runCanaryPackCheck({
      env: TEST_ENV,
      breakerPath: breakerOnlyPath,
      snapshotDir: blockerFileAsDir,
      writeBreaker: true,
      probeRunner: async () => ({
        status: "drift_detected",
        observedShopId: "999888777",
        driftedModules: [{ module: "onlinePost", reason: "missing input" }],
        ariaSnapshot: "snapshot content",
      }),
    });
    assert.equal(snapFailRes.status, "drift_detected");
    assert.equal(readDriftBreakerState(breakerOnlyPath)?.active, true, "breaker must be written even when snapshot write fails");
  });
});

test("[BP10-06] D1 prod_shop engine automatically degrades on active drift breaker while loopback sim stays isolated", async () => {
  await withTempDir("wxtz-bp10-06-engine-", async (dir) => {
    const breakerPath = path.join(dir, "doudian-drift-breaker.json");
    const prevEnv = process.env.WXTZ_DRIFT_BREAKER_PATH;
    process.env.WXTZ_DRIFT_BREAKER_PATH = breakerPath;
    writeDriftBreakerState(
      createDriftBreakerState({
        source: "flever_sentinel",
        shopSlot: "FLEVER",
        driftedModules: [
          { module: "onlinePost", reason: "onlinePost DOM drifted" },
          { module: "productClone", reason: "productClone DOM drifted" },
          { module: "stockDrawer", reason: "stockDrawer DOM drifted" },
          { module: "addressModal", reason: "addressModal DOM drifted" },
        ],
      }),
      breakerPath,
    );
    let dispatchModeSeen: string | undefined;
    const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport() });
    const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver });
    adapter.executeDispatchWave = async (opts) => {
      dispatchModeSeen = opts?.mode;
      return { driver: "ego_cdp", dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 0, details: [] };
    };
    const engine = new WorkstationAutopilotEngine({
      adapter,
      egoDriver,
      doudianOrigin: "https://fxg.jinritemai.com",
      deferAutostart: true,
      initialConfig: { doudianShopId: "D1", autopilotMode: "full_auto", cloudEndpointUrl: DEFAULT_PROD_API_URL },
    });
    try {
      // productClone degrades to XlsxFallback
      const cloneRes = await engine.createProductFromTemplate({
        skuCode: "TZ-DRIFT-01",
        templateProductId: "3858030749064233873",
        leafCategoryId: "1000005698",
        title: "漂移降级测试款",
        mainImagePaths: [],
        detailImagePaths: [],
        shipMode: { kind: "presale", days: 14 },
        skus: [{ skuCode: "TZ-DRIFT-01", priceFen: 5800, initialSafeStock: 4 }],
        publishAction: "submit_publish",
      });
      assert.equal(cloneRes.ok, false);
      assert.equal(cloneRes.mode, "XlsxFallback");
      assert.ok(cloneRes.fallbackXlsxFileName?.endsWith(".xlsx"));

      // stockDrawer stops browser write and flags xlsx fallback
      const stockRes = await engine.runSafeStockCruise();
      assert.equal(stockRes.updated, 0);
      assert.ok(stockRes.readbackMismatches.length > 0);

      // addressModal stops prefill_new
      const addrRes = await engine.prepareWeaverAddressSync({
        kind: "prefill_new",
        weaverId: "w_1",
        weaverNo: "ZJ26001",
        alias: "D1-ZJ26001",
        contactPhone: "13800000001",
        detail: "测试路",
      });
      assert.equal(addrRes.readyForSmsInput, false);
      assert.match(addrRes.blockReason ?? "", /漂移/);

      // onlinePost downgrades full_auto -> confirm_once
      await engine.executeDispatchWave({ mode: "full_auto" });
      assert.equal(dispatchModeSeen, "confirm_once");

      // Digital twin pages stay synced with pack selectors
      const createHtml = renderDigitalTwinPage({ pathname: "/ffa/g/create", csrfToken: "c" });
      assert.match(createHtml, /id="pg-title-input"/);
      assert.match(createHtml, /全款预售/);
      const listHtml = renderDigitalTwinPage({ pathname: "/ffa/g/list", csrfToken: "c" });
      assert.match(listHtml, /补充库存/);
      assert.match(listHtml, /auxo-drawer-content/);
    } finally {
      engine.dispose();
      if (prevEnv === undefined) delete process.env.WXTZ_DRIFT_BREAKER_PATH;
      else process.env.WXTZ_DRIFT_BREAKER_PATH = prevEnv;
    }
  });
});

test("[BP11-04 #161] cruise auto address sync respects addressModal drift breaker and awaitingConfirm waves do not mark day complete", async () => {
  await withTempDir("wxtz-bp11-04-addr-", async (dir) => {
    const breakerPath = path.join(dir, "doudian-drift-breaker.json");
    const prevEnv = process.env.WXTZ_DRIFT_BREAKER_PATH;
    process.env.WXTZ_DRIFT_BREAKER_PATH = breakerPath;
    writeDriftBreakerState(
      createDriftBreakerState({
        source: "flever_sentinel",
        shopSlot: "FLEVER",
        driftedModules: [{ module: "addressModal", reason: "addressModal selector drifted" }],
      }),
      breakerPath,
    );
    const prepareKinds: string[] = [];
    const persistedSchedules: Array<Record<string, string | undefined>> = [];
    const nowMs = Date.parse("2026-12-28T15:35:00+08:00");
    const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport() });
    const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver });
    adapter.pullOrdersAndAftersales = async () => ({
      driver: "ego_cdp",
      ordersCount: 0,
      aftersalesCount: 0,
      skippedClosedAftersales: 0,
      highRiskMakingRefunds: [],
      committedSummary: { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 },
    });
    adapter.prepareWeaverAddressSync = async (action) => {
      prepareKinds.push(action.kind);
      return { driver: "ego_cdp", readyForSmsInput: true };
    };
    let dispatchReturn: {
      driver: "ego_cdp";
      dispatchedWeavers: number;
      capturedWaybills: number;
      blockedExceptions: number;
      awaitingConfirmWeaverId?: string;
      awaitingConfirmWeaverIds?: string[];
      details: [];
    } = {
      driver: "ego_cdp",
      dispatchedWeavers: 0,
      capturedWaybills: 0,
      blockedExceptions: 0,
      awaitingConfirmWeaverIds: ["usr_wait_1"],
      details: [],
    };
    adapter.executeDispatchWave = async () => dispatchReturn;

    const cloud = makeMockCloud({
      "admin.overview": () => ({ envStage: "prod", aftersaleCases: [] }),
      "admin.getSettingsSnapshot": () => ({ doudian: { shipPolicy: "single" }, dispatch: { douyinHorizonDays: 5 } }),
      "admin.getCopilotStateSnapshot": () => ({
        addressTodos: [
          {
            userId: "usr_addr_1",
            weaverNo: "ZJ26088",
            doudianShopId: "D1",
            doudianAddrSyncState: "pending_sync",
            address: { contactName: "林姨", contactPhone: "13800000088", province: "浙江省", city: "杭州市", district: "西湖区", detail: "测试路88号" },
          },
        ],
        addressDeletionTodos: [
          { userId: "usr_del_1", weaverNo: "ZJ26077", doudianAddrSyncState: "cold_evicted" },
        ],
      }),
    });
    const engine = new WorkstationAutopilotEngine({
      adapter,
      egoDriver,
      cloud,
      doudianOrigin: "https://fxg.jinritemai.com",
      nowFn: () => nowMs,
      deferAutostart: true,
      initialCloudSettings: { doudian: { shipPolicy: "single" } },
      initialConfig: {
        doudianShopId: "D1",
        autopilotEnabled: true,
        autopilotMode: "full_auto",
        enableAutoStockCruise: false,
        enableFrontierPush: false,
        autoCancelUnpickedRefunds: false,
        cloudEndpointUrl: DEFAULT_PROD_API_URL,
        cloudAdminToken: "tok_prod_test",
        dispatchTimeCst: "15:30",
        morningDispatchTimeCst: "10:30",
        reconcileTimeCst: "09:30",
      },
      onDailySchedulePersist: (sched) => { persistedSchedules.push({ ...sched }); },
    });
    try {
      await engine.runOrdersAndStockCruise();
      assert.equal(prepareKinds.includes("prefill_new"), false, "addressModal drift breaker must block auto prefill_new");
      assert.equal(prepareKinds.includes("verify_delete_3locks"), true, "verify_delete_3locks must stay allowed");
      assert.ok(engine.getSnapshot().exceptions.some((e) => e.title.includes("地址预填已暂停")));

      // Non-drift full_auto wave returning awaitingConfirmWeaverIds must NOT mark lastDispatchDateKey complete
      await engine.executeDispatchWave({ mode: "full_auto" });
      assert.equal(persistedSchedules.some((s) => Boolean(s.lastDispatchDateKey)), false, "executeDispatchWave must not mark day complete when awaitingConfirmWeaverIds is non-empty");

      dispatchReturn = {
        driver: "ego_cdp",
        dispatchedWeavers: 0,
        capturedWaybills: 0,
        blockedExceptions: 0,
        awaitingConfirmWeaverId: "usr_wait_2",
        details: [],
      };
      await engine.tickDailySchedule(nowMs);
      assert.equal(persistedSchedules.some((s) => Boolean(s.lastDispatchDateKey)), false, "tickDailySchedule must not mark day complete when awaitingConfirmWeaverId is set");
    } finally {
      engine.dispose();
      if (prevEnv === undefined) delete process.env.WXTZ_DRIFT_BREAKER_PATH;
      else process.env.WXTZ_DRIFT_BREAKER_PATH = prevEnv;
    }
  });
});

test("[BP12-B1 #163] drift-breaker active/modules invariant, async XLSX fallback error alerts, multi-slot merge, and sentinel target warning", async () => {
  // 1) parseDriftBreakerState enforces boolean active, record modules, and active === (Object.keys(modules).length > 0)
  const baseValid = {
    schemaVersion: 1,
    updatedAt: "2026-12-28T00:00:00.000Z",
    source: "flever_sentinel" as const,
    shopSlot: "FLEVER",
  };
  assert.equal(parseDriftBreakerState({ ...baseValid, active: true, modules: {} }), null);
  assert.equal(parseDriftBreakerState({ ...baseValid, active: true, modules: { unknownMod: { reason: "x" } } }), null);
  assert.equal(
    parseDriftBreakerState({
      ...baseValid,
      active: false,
      modules: { onlinePost: { module: "onlinePost", action: "confirm_once", reason: "stale", detectedAt: baseValid.updatedAt } },
    }),
    null,
  );
  assert.equal(parseDriftBreakerState({ ...baseValid, active: false, modules: undefined }), null);
  assert.equal(parseDriftBreakerState({ ...baseValid, active: "true", modules: {} }), null);
  assert.deepEqual(parseDriftBreakerState({ ...baseValid, active: false, modules: {} })?.modules, {});

  await withTempDir("wxtz-bp12-b1-163-", async (dir) => {
    const breakerPath = path.join(dir, "doudian-drift-breaker.json");
    const snapshotDir = path.join(dir, "snapshots");
    const prevEnv = process.env.WXTZ_DRIFT_BREAKER_PATH;
    process.env.WXTZ_DRIFT_BREAKER_PATH = breakerPath;
    try {
      // Corrupt persisted active/modules mismatch must fail closed via readDriftBreakerState
      fs.writeFileSync(
        breakerPath,
        JSON.stringify({
          ...baseValid,
          active: false,
          modules: { onlinePost: { module: "onlinePost", action: "confirm_once", reason: "mismatch", detectedAt: baseValid.updatedAt } },
        }),
        "utf8",
      );
      const mismatchState = readDriftBreakerState(breakerPath);
      assert.equal(mismatchState?.active, true, "mismatched persisted breaker must fail closed");
      assert.equal(mismatchState?.modules.onlinePost?.action, "confirm_once");

      // 2) createProductFromTemplate wraps synchronous XLSX fallback failure in async try/catch with operator-visible alerts
      writeDriftBreakerState(
        createDriftBreakerState({
          source: "flever_sentinel",
          shopSlot: "FLEVER",
          driftedModules: [{ module: "productClone", reason: "productClone drifted" }],
        }),
        breakerPath,
      );
      const desktopAlerts: Array<{ kind: string; title: string; message: string }> = [];
      const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport() });
      const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver });
      const engine = new WorkstationAutopilotEngine({
        adapter,
        egoDriver,
        doudianOrigin: "https://fxg.jinritemai.com",
        deferAutostart: true,
        notifyDesktop: (alert) => { desktopAlerts.push(alert); },
        initialConfig: { doudianShopId: "D1", autopilotMode: "full_auto", cloudEndpointUrl: DEFAULT_PROD_API_URL, desktopNotifyEnabled: true },
      });
      try {
        const pending = engine.createProductFromTemplate({
          skuCode: "TZ-XLSX-ERR-01",
          templateProductId: "3858030749064233873",
          leafCategoryId: "1000005698",
          title: "兜底写入失败测试款",
          mainImagePaths: null as unknown as string[],
          detailImagePaths: [],
          shipMode: { kind: "presale", days: 14 },
          skus: [{ skuCode: "TZ-XLSX-ERR-01", priceFen: 5800, initialSafeStock: 4 }],
          publishAction: "submit_publish",
        });
        assert.equal(typeof pending?.then, "function", "createProductFromTemplate must return a Promise instead of throwing synchronously");
        await assert.rejects(pending);
        const snap = engine.getSnapshot();
        assert.ok(snap.recentLogs.some((l) => l.level === "error" && l.text.includes("兜底 .xlsx 生成/写入失败") && !l.text.includes("降级至官方 .xlsx 模板")));
        assert.ok(snap.exceptions.some((e) => e.severity === "critical" && e.title.includes("兜底 .xlsx 写入失败") && !e.detail.includes("降级至官方 .xlsx 模板")));
        assert.ok(desktopAlerts.some((a) => a.kind === "doudian_drift_breaker" && a.title.includes("兜底建品写入失败")));
      } finally {
        engine.dispose();
      }

      let emitThrowsRemaining = 1;
      const throwOnEmitEngine = new WorkstationAutopilotEngine({
        adapter,
        egoDriver,
        doudianOrigin: "https://fxg.jinritemai.com",
        deferAutostart: true,
        onStateChange: () => {
          if (emitThrowsRemaining > 0) {
            emitThrowsRemaining -= 1;
            throw new Error("STATE_EMIT_BOOM");
          }
        },
        initialConfig: { doudianShopId: "D1", autopilotMode: "full_auto", cloudEndpointUrl: DEFAULT_PROD_API_URL, desktopNotifyEnabled: true },
      });
      try {
        await assert.rejects(
          () => throwOnEmitEngine.createProductFromTemplate({
            skuCode: "TZ-XLSX-EMIT-ERR",
            templateProductId: "3858030749064233873",
            leafCategoryId: "1000005698",
            title: "状态推送抛错隔离测试款",
            mainImagePaths: [],
            detailImagePaths: [],
            shipMode: { kind: "presale", days: 14 },
            skus: [{ skuCode: "TZ-XLSX-EMIT-ERR", priceFen: 5800, initialSafeStock: 4 }],
            publishAction: "submit_publish",
          }),
          /STATE_EMIT_BOOM/,
        );
        const emitSnap = throwOnEmitEngine.getSnapshot();
        assert.equal(
          emitSnap.recentLogs.some((l) => l.level === "error" && l.text.includes("兜底 .xlsx 生成/写入失败")),
          false,
          "onStateChange throw after XLSX write must not be caught and misreported as XLSX failure",
        );
      } finally {
        emitThrowsRemaining = 0;
        throwOnEmitEngine.dispose();
      }

      // 3) dev-flever --write-breaker preserves modules from other shop slots on non-manual active breaker
      const { runCanaryPackCheck } = await loadDevFlever();
      writeDriftBreakerState(
        createDriftBreakerState({
          source: "canary_pack",
          shopSlot: "BACKUP2",
          driftedModules: [{ module: "stockDrawer", reason: "backup2 stock drift" }],
        }),
        breakerPath,
      );
      await runCanaryPackCheck({
        env: TEST_ENV,
        breakerPath,
        snapshotDir,
        writeBreaker: true,
        probeRunner: async () => ({
          status: "drift_detected",
          observedShopId: "999888777",
          driftedModules: [{ module: "onlinePost", reason: "flever onlinePost drift" }],
        }),
      });
      const mergedOtherSlot = readDriftBreakerState(breakerPath);
      assert.equal(mergedOtherSlot?.active, true);
      assert.equal(mergedOtherSlot?.shopSlot, "FLEVER");
      assert.equal(mergedOtherSlot?.modules.stockDrawer?.reason, "backup2 stock drift");
      assert.equal(mergedOtherSlot?.modules.onlinePost?.reason, "flever onlinePost drift");
      const slotsPath = `${breakerPath}.slots.json`;
      const slotsAfterMerge = JSON.parse(fs.readFileSync(slotsPath, "utf8")) as {
        bySlot: Record<string, Record<string, { reason?: string }>>;
      };
      assert.equal(slotsAfterMerge.bySlot.BACKUP2?.stockDrawer?.reason, "backup2 stock drift");
      assert.equal(slotsAfterMerge.bySlot.FLEVER?.onlinePost?.reason, "flever onlinePost drift");

      // Same-slot non-manual update replaces recovered FLEVER module while preserving BACKUP2 module
      await runCanaryPackCheck({
        env: TEST_ENV,
        breakerPath,
        snapshotDir,
        writeBreaker: true,
        probeRunner: async () => ({
          status: "drift_detected",
          observedShopId: "999888777",
          driftedModules: [{ module: "addressModal", reason: "flever address drift" }],
        }),
      });
      const replacedSameSlot = readDriftBreakerState(breakerPath);
      assert.equal(replacedSameSlot?.modules.stockDrawer?.reason, "backup2 stock drift");
      assert.equal(replacedSameSlot?.modules.onlinePost, undefined);
      assert.equal(replacedSameSlot?.modules.addressModal?.reason, "flever address drift");

      // External overwrite of breakerPath invalidates stale sidecar so cleared BACKUP2 entry is not resurrected
      writeDriftBreakerState(
        createDriftBreakerState({
          source: "canary_pack",
          shopSlot: "FLEVER",
          driftedModules: [{ module: "onlinePost", reason: "fresh flever drift" }],
        }),
        breakerPath,
      );
      await runCanaryPackCheck({
        env: TEST_ENV,
        breakerPath,
        snapshotDir,
        writeBreaker: true,
        probeRunner: async () => ({
          status: "drift_detected",
          observedShopId: "999888777",
          driftedModules: [{ module: "addressModal", reason: "second flever drift" }],
        }),
      });
      const afterExternalOverwrite = readDriftBreakerState(breakerPath);
      assert.equal(afterExternalOverwrite?.modules.stockDrawer, undefined);
      assert.equal(afterExternalOverwrite?.modules.onlinePost, undefined);
      assert.equal(afterExternalOverwrite?.modules.addressModal?.reason, "second flever drift");
    } finally {
      if (prevEnv === undefined) delete process.env.WXTZ_DRIFT_BREAKER_PATH;
      else process.env.WXTZ_DRIFT_BREAKER_PATH = prevEnv;
    }
  });

  // 4) manage-daemons selectTargets warns explicitly when install/restart all skips optional sentinel
  const { selectTargets } = await loadManageDaemons();
  const installWarnings: string[] = [];
  const installTargets = selectTargets("all", "install", { warn: (m) => installWarnings.push(m) });
  assert.deepEqual(installTargets.map((t) => t.key), ["workstation", "admin"]);
  assert.equal(installWarnings.length, 1);
  assert.match(installWarnings[0]!, /sentinel/);

  const restartWarnings: string[] = [];
  const restartTargets = selectTargets("all", "restart", { warn: (m) => restartWarnings.push(m) });
  assert.deepEqual(restartTargets.map((t) => t.key), ["workstation", "admin"]);
  assert.equal(restartWarnings.length, 1);
  assert.match(restartWarnings[0]!, /sentinel/);

  const statusWarnings: string[] = [];
  assert.deepEqual(
    selectTargets("all", "status", { warn: (m) => statusWarnings.push(m) }).map((t) => t.key),
    ["workstation", "admin", "sentinel"],
  );
  assert.equal(statusWarnings.length, 0);
});

test("dev-flever canary probe emits valid async IIFE script with SPA polling and invokes ego-browser nodejs", async () => {
  const { buildCanaryEgoScript, runDefaultEgoCanaryProbe } = await loadDevFlever();
  const pack = loadValidatedEdgePack({ basePath: getBaseEdgePackPath(), isSafeRegex: (p) => safeRegex(p) });
  const script = buildCanaryEgoScript({
    spaceName: "wxtz-doudian-flever-sandbox",
    origin: "https://fxg.jinritemai.com",
    pack,
    templateProductId: "3859555531282841841",
    leafCategoryId: "233",
    expectedTestShopId: "125434203",
    prodShopIds: [],
  });
  // Must parse cleanly in non-module vm.Script (no bare top-level await or return)
  assert.doesNotThrow(() => new vm.Script(script), "canary script must parse cleanly inside ego-browser nodejs VM");
  assert.match(script, /taskSpace\(found\.id\)/);
  assert.match(script, /pollCheck/);

  await withTempDir("wxtz-ego-stub-", async (tmpDir) => {
    const stubPath = path.join(tmpDir, "ego-stub.mjs");
    fs.writeFileSync(
      stubPath,
      `#!/usr/bin/env node\nimport fs from "node:fs";\nconst args = process.argv.slice(2);\nconst stdin = fs.readFileSync(0, "utf8");\nconsole.log(JSON.stringify({ status: "ok", observedShopId: "125434203", args, stdinLen: stdin.length }));\n`,
      { mode: 0o755 },
    );
    const prevBin = process.env.EGO_BROWSER_BIN;
    process.env.EGO_BROWSER_BIN = stubPath;
    try {
      const out = await runDefaultEgoCanaryProbe({
        spaceName: "wxtz-doudian-flever-sandbox",
        origin: "https://fxg.jinritemai.com",
        pack,
        expectedTestShopId: "125434203",
        prodShopIds: [],
      });
      assert.deepEqual(out.args, ["nodejs"], "must invoke ego-browser with ['nodejs'], never ['eval', '-']");
      assert.equal(out.status, "ok");
      assert.ok(Number(out.stdinLen) > 200);
    } finally {
      if (prevBin === undefined) delete process.env.EGO_BROWSER_BIN;
      else process.env.EGO_BROWSER_BIN = prevBin;
    }
  });
});
