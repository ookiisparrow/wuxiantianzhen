import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { parseJsTsAst } from "../js-lexer.mjs";
import {
  buildCsvRuleImports,
  buildSharedBrowserArtifacts,
  findUnboundIdentifiers,
  stripAllowedImports,
} from "../../sync-shared-browser.mjs";

test("sync-shared-browser derives csv imports via AST across cst/extractors/rulesCore and preserves 19-key in-page _mod", () => {
  const art = buildSharedBrowserArtifacts();
  const match = art.inPageTs.match(/= (".*");\n$/s);
  assert.ok(match, "sharedRulesSnippet.ts must serialize the IIFE body string");

  const body = JSON.parse(match[1]);
  const sandbox = { globalThis: {}, Symbol, Object, RegExp, Set, Map, Date, Math, Number, String, Array, Boolean };
  vm.runInNewContext(body, sandbox);
  const mod = sandbox.globalThis[Symbol.for("app.rules.v1")];
  assert.equal(Object.keys(mod).length, 19);
  assert.ok("__version" in mod);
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

test("findUnboundIdentifiers catches ReferenceError hazards and respects JS lexical scopes including StaticBlock", () => {
  const check = (src, expectedNames) => {
    const got = findUnboundIdentifiers(src, "test.js").map((u) => u.name);
    assert.deepEqual(got, expectedNames, `for: ${src}`);
  };
  check('function f() { return inferCarrierCodeFromTrackingNo("SF1"); }', ["inferCarrierCodeFromTrackingNo"]);
  check("const a = { k: missingVal }; obj.missingProp;", ["missingVal", "obj"]);
  check("const { a = missingDef } = srcObj;", ["missingDef", "srcObj"]);
  check("let a = 1; ({ a: missingTarget } = { a });", ["missingTarget"]);
  check("export { missingExp as okAlias };", ["missingExp"]);
  check("function f(a = missingParam) { return a; }", ["missingParam"]);
  check("class C extends MissingBase { m() {} }", ["MissingBase"]);
  check("const fn = () => arguments.length;", ["arguments"]);
  check("function outer() { const fn = () => arguments.length; return fn(); }", []);
  check("for (const item of [1, 2]) { item; } item;", ["item"]);
  check("try {} catch (err) { err; } err;", ["err"]);
  check("switch (1) { case 1: const y = 2; break; case 2: y; break; }", []);
  check("const v = fn(); function fn() { if (true) { var hoisted = 1; } return hoisted; }", []);
  check('import { foo } from "./x.js"; export const y = foo;', []);
  check("let x = 1; export { x as z };", []);
  check("const obj = { [computedMissing]: 1, staticProp: 2 };", ["computedMissing"]);
  check("class C { static { function inner() { var leaked = 1; let innerLet = 2; return leaked + innerLet; } leaked; innerLet; } }", ["leaked", "innerLet"]);
});
