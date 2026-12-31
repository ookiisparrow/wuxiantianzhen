import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { parseJsTsAst } from "../js-lexer.mjs";
import {
  buildCsvRuleImports,
  buildSharedBrowserArtifacts,
  stripAllowedImports,
} from "../../sync-shared-browser.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

async function loadMutatedSyncModule(mutate, tag) {
  const srcPath = path.join(REPO_ROOT, "scripts/sync-shared-browser.mjs");
  const origSrc = fs.readFileSync(srcPath, "utf8");
  const mutatedSrc = mutate(origSrc);
  assert.notEqual(mutatedSrc, origSrc, `mutation ${tag} did not modify sync-shared-browser.mjs`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-sync-${tag}-`));
  const tmpScripts = path.join(tmpRoot, "scripts");
  fs.mkdirSync(tmpScripts, { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "packages"), path.join(tmpRoot, "packages"), "dir");
  fs.symlinkSync(path.join(REPO_ROOT, "scripts/audit"), path.join(tmpScripts, "audit"), "dir");
  const tmpScript = path.join(tmpScripts, "sync-shared-browser.mjs");
  fs.writeFileSync(tmpScript, mutatedSrc, "utf8");
  const mod = await import(`${pathToFileURL(tmpScript).href}?t=${Date.now()}-${Math.random()}`);
  return { mod, cleanup: () => fs.rmSync(tmpRoot, { recursive: true, force: true }) };
}

test("sync-shared-browser derives csv imports via AST across cst/extractors/rulesCore and preserves 20-key in-page _mod", () => {
  const art = buildSharedBrowserArtifacts();
  const match = art.inPageTs.match(/= (".*");\n$/s);
  assert.ok(match, "sharedRulesSnippet.ts must serialize the IIFE body string");

  const body = JSON.parse(match[1]);
  const sandbox = { globalThis: {}, Symbol, Object, RegExp, Set, Map, Date, Math, Number, String, Array, Boolean };
  vm.runInNewContext(body, sandbox);
  const mod = sandbox.globalThis[Symbol.for("app.rules.v1")];
  assert.equal(Object.keys(mod).length, 20);
  assert.ok("__version" in mod);
  assert.ok("VALID_PROVINCE_SHORT_CODES" in mod);
  assert.equal(mod.VALID_PROVINCE_SHORT_CODES.has("ZJ"), true);
  assert.equal(mod.stripSyntheticOrderSlot("691234_2"), "691234");
  assert.equal(mod.inferCarrierCodeFromTrackingNo("SF1234567890"), "shunfeng");

  assert.match(art.adminCsvJs, /import \{[^}]*\bexcelSerialToCstUtcMs\b[^}]*\} from "\.\/sharedDoudianRules\.js";/);
  assert.equal(/import \{[^}]*\bmergeLogisticsIntoMap\b[^}]*\} from "\.\/sharedDoudianRules\.js";/.test(art.adminCsvJs), false);
});

test("buildCsvRuleImports automatically includes newly imported rulesCore helpers and rejects missing exports or aliased inlines", () => {
  const derived = buildCsvRuleImports(
    [
      { source: "./rulesCore.ts", imported: "inferCarrierCodeFromTrackingNo", local: "inferCarrierCodeFromTrackingNo" },
      { source: "../cst.ts", imported: "excelSerialToCstUtcMs", local: "excelSerialToCstUtcMs" },
      { source: "./extractors.ts", imported: "mergeLogisticsIntoMap", local: "mergeLogisticsIntoMap" },
    ],
    new Set(["inferCarrierCodeFromTrackingNo", "excelSerialToCstUtcMs"]),
  );
  assert.deepEqual(derived, ["excelSerialToCstUtcMs", "inferCarrierCodeFromTrackingNo"]);

  assert.throws(
    () => buildCsvRuleImports([{ source: "../cst.ts", imported: "formatCstYmd", local: "formatCstYmd" }], new Set(["excelSerialToCstUtcMs"])),
    /not exported by sharedDoudianRules\.js/,
  );
  assert.throws(
    () => buildCsvRuleImports([{ source: "./extractors.ts", imported: "mergeLogisticsIntoMap", local: "mergeAlias" }], new Set()),
    /cannot be aliased/,
  );
});

test("stripAllowedImports rejects import attributes, re-exports, and dynamic import()", () => {
  const parse = (src) => parseJsTsAst(src, "sample.ts", { sourceType: "module" }).program;
  const withAttr = 'import { a } from "./rulesCore.ts" with { type: "json" };\n';
  assert.throws(() => stripAllowedImports(withAttr, parse(withAttr), new Set(["./rulesCore.ts"]), "sample.ts"), /import attributes/);

  const reexport = 'export { a } from "./rulesCore.ts";\n';
  assert.throws(() => stripAllowedImports(reexport, parse(reexport), new Set(["./rulesCore.ts"]), "sample.ts"), /re-export/);

  const dyn = 'export const load = () => import("./rulesCore.ts");\n';
  assert.throws(() => stripAllowedImports(dyn, parse(dyn), new Set(["./rulesCore.ts"]), "sample.ts"), /dynamic import/);

  const multiline = 'import {\n  type Foo,\n  bar,\n} from "./rulesCore.ts";\nexport const x = bar;\n';
  const stripped = stripAllowedImports(multiline, parse(multiline), new Set(["./rulesCore.ts"]), "sample.ts");
  assert.equal(stripped.code, "export const x = bar;\n");
  assert.deepEqual(stripped.valueImports, [{ source: "./rulesCore.ts", imported: "bar", local: "bar" }]);
});

test("oxlint no-undef rejects unbound identifiers and DOM globals across browser and mini-program artifacts", async () => {
  const cases = [
    {
      tag: "mp-undef",
      mutate: (src) => src.replace("export const apiErr =", "export const __bad = missingHelper();\nexport const apiErr ="),
      pattern: /Unbound identifier.*mp-(?:weaver|buyer)\/utils\/sharedPrimitives\.ts.*missingHelper/,
    },
    {
      tag: "mp-dom-window",
      mutate: (src) => src.replace("export const apiErr =", "export const __bad = () => window.location.href;\nexport const apiErr ="),
      pattern: /Unbound identifier.*mp-(?:weaver|buyer)\/utils\/sharedPrimitives\.ts.*'window' is not defined/,
    },
    {
      tag: "mp-dom-document",
      mutate: (src) => src.replace("export const apiErr =", "export const __bad = () => document.title;\nexport const apiErr ="),
      pattern: /Unbound identifier.*mp-(?:weaver|buyer)\/utils\/sharedPrimitives\.ts.*'document' is not defined/,
    },
    {
      tag: "admin-csv-undef",
      mutate: (src) => src.replace(
        'const adminCsvJs = `${csvHeader}\\n\\n${csvStripped}\\n${csvAliases}\\n`;',
        'const adminCsvJs = `${csvHeader}\\n\\n${csvStripped}\\nvoid missingCsvHelper();\\n${csvAliases}\\n`;',
      ),
      pattern: /Unbound identifier.*sharedDoudianCsvParse\.js.*'missingCsvHelper' is not defined/,
    },
    {
      tag: "inpage-wx-and-dom",
      mutate: (src) => src.replace(
        "function stripSyntheticOrderSlot(id) {",
        "function stripSyntheticOrderSlot(id) { void window.location; void localStorage; void wx;",
      ),
      pattern: /Unbound identifier.*sharedRulesSnippet\.ts(?=.*'window' is not defined)(?=.*'localStorage' is not defined)(?=.*'wx' is not defined)/s,
    },
  ];
  for (const c of cases) {
    const { mod, cleanup } = await loadMutatedSyncModule(c.mutate, c.tag);
    try {
      assert.throws(() => mod.buildSharedBrowserArtifacts(), c.pattern, c.tag);
    } finally {
      cleanup();
    }
  }
});

test("sync-shared-browser CLI uses strict parseArgs and rejects unknown flags or positionals", () => {
  const scriptPath = path.join(REPO_ROOT, "scripts/sync-shared-browser.mjs");
  const badFlag = spawnSync(process.execPath, [scriptPath, "--chck"], { encoding: "utf8" });
  assert.notEqual(badFlag.status, 0);
  assert.match(badFlag.stderr, /Invalid CLI arguments/);

  const badPos = spawnSync(process.execPath, [scriptPath, "extra"], { encoding: "utf8" });
  assert.notEqual(badPos.status, 0);
  assert.match(badPos.stderr, /Invalid CLI arguments/);

  const ok = spawnSync(process.execPath, [scriptPath, "--check"], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).ok, true);
});

test("generated mini-program runtime primitives unify postLocalJson domain-list hint and isolate UpdateManager controllers", async () => {
  const buyerMod = await import("../../../packages/mp-buyer/utils/sharedPrimitives.ts");
  const weaverMod = await import("../../../packages/mp-weaver/utils/sharedPrimitives.ts");
  const prevWx = globalThis.wx;
  try {
    for (const [label, mod] of [["mp-buyer", buyerMod], ["mp-weaver", weaverMod]]) {
      assert.equal(mod.UPGRADE_PROMPT_COPY, "小程序有新功能啦，点一下马上更新", label);
      assert.equal(mod.UPGRADE_FALLBACK_COPY, "小程序有新功能啦，请稍后重新打开小程序", label);

      // postLocalJson aligns both domain-list debug hint and Wi-Fi fallback across both mini-programs.
      for (const [err, expected] of [
        [{ errMsg: "request:fail url not in domain list" }, /打开调试/],
        [{}, /Wi-Fi/],
      ]) {
        globalThis.wx = { request: (opts) => opts.fail?.(err) };
        await assert.rejects(
          () => mod.postLocalJson("http://127.0.0.1:3880/wxtz-api", { action: "system.health" }),
          (e) => e instanceof Error && e.code === "NETWORK_ERROR" && expected.test(e.message),
          `${label}: ${JSON.stringify(err)}`,
        );
      }

      // createUpdateManagerController isolates state per instance (never module-global singleton).
      const makeUm = () => {
        const s = { ready: [], applied: 0 };
        return {
          s,
          um: {
            onCheckForUpdate() {},
            onUpdateReady(cb) { s.ready.push(cb); },
            onUpdateFailed() {},
            applyUpdate() { s.applied += 1; },
          },
        };
      };
      const umA = makeUm();
      const umB = makeUm();
      const ctrlA = mod.createUpdateManagerController();
      const ctrlB = mod.createUpdateManagerController();
      globalThis.wx = { showToast() {}, getUpdateManager: () => umA.um };
      ctrlA.register();
      globalThis.wx = { showToast() {}, getUpdateManager: () => umB.um };
      ctrlB.register();
      umA.s.ready[0]();
      assert.equal(umA.s.applied, 1, `${label}: ctrlA should apply once ready without showModal`);
      assert.equal(umB.s.applied, 0, `${label}: ctrlB state must stay isolated from ctrlA`);
      ctrlB.prompt();
      assert.equal(umB.s.applied, 0, `${label}: ctrlB must not inherit ctrlA ready flag`);
    }
  } finally {
    if (prevWx === undefined) delete globalThis.wx;
    else globalThis.wx = prevWx;
  }
});

test("buildSharedBrowserArtifacts rejects injected imports inside MP_RUNTIME_PRIMITIVES_TS", async () => {
  const { mod, cleanup } = await loadMutatedSyncModule(
    (origSrc) => origSrc.replace(
      "export const apiErr =",
      'import { bogus } from "./nonexistent";\nexport const __bad = bogus();\nexport const apiErr =',
    ),
    "mp-zero-import",
  );
  try {
    assert.throws(() => mod.buildSharedBrowserArtifacts(), /zero-import/i);
  } finally {
    cleanup();
  }
});

test("Issue #274: MP runtime primitives harden UpdateManager reentrancy/rebind/sync-throw, initCloudRuntime whitespace/sync-throw/overlap, and postLocalJson fallbacks", async () => {
  const buyerMod = await import("../../../packages/mp-buyer/utils/sharedPrimitives.ts");
  const weaverMod = await import("../../../packages/mp-weaver/utils/sharedPrimitives.ts");
  const prevWx = globalThis.wx;
  try {
    for (const [label, mod] of [["mp-buyer", buyerMod], ["mp-weaver", weaverMod]]) {
      // 1) Undeclared global wx must not throw ReferenceError.
      delete globalThis.wx;
      const noWxCtrl = mod.createUpdateManagerController();
      assert.doesNotThrow(() => noWxCtrl.register(), `${label}: register without wx`);
      assert.doesNotThrow(() => mod.initCloudRuntime({}), `${label}: initCloudRuntime without wx`);
      await assert.rejects(() => mod.resolveCloudClient({}), (e) => e?.code === "CLOUD_UNAVAILABLE", `${label}: resolveCloudClient without wx`);

      // 2) Sync onUpdateReady inside prompt(um) must invoke showModal/applyUpdate strictly once.
      let modalCalls = 0;
      let applied = 0;
      const syncUm = {
        onCheckForUpdate() {},
        onUpdateReady(cb) { cb(); },
        onUpdateFailed() {},
        applyUpdate() { applied += 1; },
      };
      globalThis.wx = { showModal() { modalCalls += 1; }, showToast() {} };
      const ctrlModal = mod.createUpdateManagerController();
      ctrlModal.prompt(syncUm);
      assert.equal(modalCalls, 1, `${label}: sync onUpdateReady during prompt must open showModal once`);

      globalThis.wx = { showToast() {} };
      const ctrlApply = mod.createUpdateManagerController();
      ctrlApply.prompt(syncUm);
      assert.equal(applied, 1, `${label}: sync onUpdateReady without showModal must call applyUpdate once`);

      // 3) Sync throw from wx.showModal must not stick modalShowing=true forever.
      let throwCalls = 0;
      globalThis.wx = {
        showModal() { throwCalls += 1; if (throwCalls === 1) throw new Error("modal boom"); },
        showToast() {},
      };
      const ctrlThrow = mod.createUpdateManagerController();
      assert.throws(() => ctrlThrow.prompt(syncUm), /modal boom/);
      assert.doesNotThrow(() => ctrlThrow.prompt(syncUm));
      assert.equal(throwCalls, 2, `${label}: second prompt after sync showModal throw must retry`);

      // 4) Passing a new existingUm (umB) after umA must rebind cleanly and not leak umA ready state.
      let boundB = 0;
      let appliedB = 0;
      const umA = { onCheckForUpdate() {}, onUpdateReady(cb) { cb(); }, onUpdateFailed() {}, applyUpdate() {} };
      const umB = { onCheckForUpdate() {}, onUpdateReady() { boundB += 1; }, onUpdateFailed() {}, applyUpdate() { appliedB += 1; } };
      globalThis.wx = { showToast() {} };
      const ctrlRebind = mod.createUpdateManagerController();
      ctrlRebind.prompt(umA);
      ctrlRebind.prompt(umB);
      assert.equal(boundB, 1, `${label}: passing umB must bind umB`);
      assert.equal(appliedB, 0, `${label}: umB must not inherit umA ready flag`);

      // 5) Whitespace-only cloudResourceAppid/cloudEnvId must not repeatedly invoke wx.cloud.init, and missing wx.cloud.init must not throw.
      let initCalls = 0;
      const fallbackClient = { callFunction: async () => ({}) };
      globalThis.wx = { cloud: { ...fallbackClient, Cloud: class {}, init() { initCalls += 1; } } };
      const wsHost = { cloudResourceAppid: "   ", cloudEnvId: "env-123" };
      await mod.resolveCloudClient(wsHost);
      await mod.resolveCloudClient(wsHost);
      assert.equal(initCalls, 0, `${label}: whitespace cloudResourceAppid must not re-invoke initCloudRuntime`);
      globalThis.wx = { cloud: { ...fallbackClient } };
      assert.doesNotThrow(() => mod.initCloudRuntime({ cloudEnvId: "env-123" }), `${label}: missing wx.cloud.init must not throw`);

      // 6) Sync throw from shared.init() must not poison gd._cloudInstance.
      let ctorCalls = 0;
      globalThis.wx = {
        cloud: {
          ...fallbackClient,
          Cloud: class {
            constructor() { ctorCalls += 1; }
            init() { if (ctorCalls === 1) throw new Error("sync init boom"); return Promise.resolve(); }
            callFunction() { return Promise.resolve({}); }
          },
        },
      };
      const syncHost = { cloudResourceAppid: "wx_res", cloudEnvId: "env_res" };
      await assert.rejects(() => mod.resolveCloudClient(syncHost), /sync init boom/);
      assert.equal(syncHost._cloudInstance, null, `${label}: sync throw from shared.init() must clear _cloudInstance`);
      const recovered = await mod.resolveCloudClient(syncHost);
      assert.ok(recovered && typeof recovered.callFunction === "function", `${label}: retry after sync init throw must succeed`);

      // 7) Overlapping initCloudRuntime rejection must not wipe newer healthy _cloudInstance.
      let rejectOld;
      let initIdx = 0;
      globalThis.wx = {
        cloud: {
          ...fallbackClient,
          Cloud: class {
            constructor() { this.tag = ++initIdx; }
            init() { return this.tag === 1 ? new Promise((_, rej) => { rejectOld = rej; }) : Promise.resolve(); }
            callFunction() { return Promise.resolve({}); }
          },
        },
      };
      const overlapHost = { cloudResourceAppid: "wx_res", cloudEnvId: "env_res" };
      mod.initCloudRuntime(overlapHost);
      const oldP = overlapHost._cloudInitPromise;
      mod.initCloudRuntime(overlapHost);
      const newInst = overlapHost._cloudInstance;
      const newP = overlapHost._cloudInitPromise;
      rejectOld(new Error("old init failed"));
      await assert.rejects(() => oldP, /old init failed/);
      assert.equal(overlapHost._cloudInstance, newInst, `${label}: stale rejected init must not clear newer _cloudInstance`);
      assert.equal(overlapHost._cloudInitPromise, newP, `${label}: stale rejected init must not clear newer _cloudInitPromise`);

      // 8) postLocalJson HTTP>=400 empty message/code fallback & case-insensitive domain list hint.
      globalThis.wx = { request: (opts) => opts.success?.({ statusCode: 400, data: { message: "", code: "" } }) };
      await assert.rejects(
        () => mod.postLocalJson("http://127.0.0.1:3880/wxtz-api", {}),
        (e) => e instanceof Error && e.message === "请求失败 (400)" && e.code === "HTTP_ERROR",
        `${label}: empty 400 message/code must fall back`,
      );
      globalThis.wx = { request: (opts) => opts.fail?.({ errMsg: "request:fail URL not in domain list" }) };
      await assert.rejects(
        () => mod.postLocalJson("http://127.0.0.1:3880/wxtz-api", {}),
        (e) => e instanceof Error && /打开调试/.test(e.message) && e.code === "NETWORK_ERROR",
        `${label}: uppercase URL in domain-list error must match`,
      );
    }
  } finally {
    if (prevWx === undefined) delete globalThis.wx;
    else globalThis.wx = prevWx;
  }
});
