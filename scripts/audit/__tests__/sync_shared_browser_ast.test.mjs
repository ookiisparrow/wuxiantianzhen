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
