import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compactJsWhitespace, decodeJsStringLiteral, lexJsTs, scanJsTsModuleSpecifiers, tokenizeJsTs } from "../js-lexer.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

test("lexJsTs preserves exact UTF-16 length alignment across comments, regexes, templates, shebangs, and CRLF continuations", () => {
  const samples = [
    '#!/usr/bin/env -S node --eval \'1\'\nconst x = 1;\n',
    'return cfg.default / (await import("./" + "dep.mjs")).ONLY;\n',
    'if (true) /[\']/.test("ok"); import { ONLY } from "./dep.mjs";\n',
    'const s = "line1\\\r\nline2";\nconst t = `a${`b${1}c`}d`;\n',
    '// comment\u2028import { ONLY } from "./dep.mjs";\n',
    'const o = { valueOf() { return 84; } } / 2;\n',
  ];
  for (const src of samples) {
    const res = lexJsTs(src);
    assert.equal(res.codeNoComments.length, src.length);
    assert.equal(res.codeOnly.length, src.length);
  }
});

test("tokenizeJsTs distinguishes division vs regex, trailing numeric dots, private fields, and lexical anomalies", () => {
  const divCase = tokenizeJsTs('return cfg.default / (await import("./" + "dep.mjs")).ONLY;');
  assert.equal(divCase.hasLexAnomaly, false);
  assert.ok(divCase.tokens.some((t) => t.type === "punct" && t.value === "/"));
  assert.ok(divCase.tokens.some((t) => t.type === "ident" && t.value === "import" && !t.isPropertyAccess));
  assert.ok(divCase.tokens.some((t) => t.type === "ident" && t.value === "default" && t.isPropertyAccess));

  const numDot = tokenizeJsTs('const n = 1.\nimport "./dep.mjs";\nconst s = 1..toString();\n');
  assert.equal(numDot.hasLexAnomaly, false);
  assert.ok(numDot.tokens.some((t) => t.type === "number" && t.value === "1."));
  const importTok = numDot.tokens.find((t) => t.type === "ident" && t.value === "import");
  assert.equal(importTok?.isPropertyAccess, false);
  const toStringTok = numDot.tokens.find((t) => t.type === "ident" && t.value === "toString");
  assert.equal(toStringTok?.isPropertyAccess, true);

  const condRegex = tokenizeJsTs('if (true) /[\']/.test("ok"); import { ONLY } from "./dep.mjs";');
  assert.equal(condRegex.hasLexAnomaly, false);
  assert.ok(condRegex.tokens.some((t) => t.type === "regex" && t.value === "/[']/"));
  assert.ok(condRegex.tokens.some((t) => t.type === "ident" && t.value === "import"));

  const expDefaultCases = tokenizeJsTs(
    'export default { valueOf: () => 84 } / (await import("./" + "dep.mjs")).ONLY;',
  );
  assert.equal(expDefaultCases.hasLexAnomaly, false);
  assert.ok(expDefaultCases.tokens.some((t) => t.type === "punct" && t.value === "/"));
  assert.ok(expDefaultCases.tokens.some((t) => t.type === "ident" && t.value === "import"));

  const expDefaultFnRegex = tokenizeJsTs(
    'export default function() {} /[\']/.test("ok"); import { ONLY } from "./dep.mjs";',
  );
  assert.equal(expDefaultFnRegex.hasLexAnomaly, false);
  assert.ok(expDefaultFnRegex.tokens.some((t) => t.type === "regex" && t.value === "/[']/"));
  assert.ok(expDefaultFnRegex.tokens.some((t) => t.type === "ident" && t.value === "import"));

  const privField = tokenizeJsTs('class C { #default = 84; m() { return this.#default / 2; } }');
  assert.equal(privField.hasLexAnomaly, false);
  assert.ok(privField.tokens.some((t) => t.type === "private_ident" && t.value === "#default"));
  assert.ok(privField.tokens.some((t) => t.type === "punct" && t.value === "/"));

  const ternaryDecimal = tokenizeJsTs('const x = cond ? .5 : 1;');
  assert.equal(ternaryDecimal.hasLexAnomaly, false);
  assert.ok(ternaryDecimal.tokens.some((t) => t.type === "punct" && t.value === "?"));
  assert.ok(ternaryDecimal.tokens.some((t) => t.type === "number" && t.value === ".5"));

  const forOfCases = tokenizeJsTs(
    'for (const x of /[\']/.exec("\'") ?? []) void x; for (let of of /[\']/.exec("\'") ?? []) void of; for (of / 2; false; ) {}',
  );
  assert.equal(forOfCases.hasLexAnomaly, false);
  assert.equal(forOfCases.tokens.filter((t) => t.type === "regex").length, 2);
  assert.equal(forOfCases.tokens.filter((t) => t.type === "punct" && t.value === "/").length, 1);

  assert.equal(tokenizeJsTs('const s = "unterminated\nconst y = 1;').hasLexAnomaly, true);
  assert.equal(tokenizeJsTs('const x = (1 + 2;').hasLexAnomaly, true);
  assert.equal(tokenizeJsTs('/* unclosed comment').hasLexAnomaly, true);
});

test("tokenizeJsTs handles TypeScript non-null assertions, generic/implements type braces, Unicode-escaped identifiers, and shebang comment count", () => {
  const nonNullSimple = tokenizeJsTs("const r = map.get(k)! / 2;");
  assert.equal(nonNullSimple.hasLexAnomaly, false);
  assert.ok(nonNullSimple.tokens.some((t) => t.type === "punct" && t.value === "/"));

  const nonNullWithImport = tokenizeJsTs('const r = a! / 2 + (await import("./db")).x / 1;');
  assert.equal(nonNullWithImport.hasLexAnomaly, false);
  assert.equal(nonNullWithImport.tokens.filter((t) => t.type === "punct" && t.value === "/").length, 2);
  assert.ok(nonNullWithImport.tokens.some((t) => t.type === "ident" && t.value === "import" && !t.isPropertyAccess));

  const prefixNotRegex = tokenizeJsTs('const ok = !/[\']/.test("a");\nconst y = a\n!/[\']/.test("b");');
  assert.equal(prefixNotRegex.hasLexAnomaly, false);
  assert.equal(prefixNotRegex.tokens.filter((t) => t.type === "regex").length, 2);

  const escapedIdent = tokenizeJsTs('req\\u0075ire("db"); const x = \\u{61} + 1;');
  assert.equal(escapedIdent.hasLexAnomaly, false);
  const reqTok = escapedIdent.tokens.find((t) => t.type === "ident" && t.cookedValue === "require");
  assert.equal(reqTok?.hasUnicodeEscape, true);
  assert.equal(reqTok?.value, "req\\u0075ire");
  assert.equal(escapedIdent.codeOnly.length, 'req\\u0075ire("db"); const x = \\u{61} + 1;'.length);

  assert.equal(tokenizeJsTs('im\\u0070ort "./dep.mjs";').hasLexAnomaly, true);
  assert.equal(tokenizeJsTs("const a = req\\uZZZZire;").hasLexAnomaly, true);

  const tsGenericClass = tokenizeJsTs(
    'class A<T extends { k: string }> implements I<{ a: string }> {}\n/[\']/.test("ok"); import { ONLY } from "./dep.mjs";',
  );
  assert.equal(tsGenericClass.hasLexAnomaly, false);
  assert.ok(tsGenericClass.tokens.some((t) => t.type === "regex" && t.value === "/[']/"));
  assert.ok(tsGenericClass.tokens.some((t) => t.type === "ident" && t.value === "import"));

  const tsGenericFn = tokenizeJsTs(
    'function f<T extends { a: 1 }>(): { b: 2 } | { c: 3 } { return { b: 2 }; }\n/[\']/.test("ok");',
  );
  assert.equal(tsGenericFn.hasLexAnomaly, false);
  assert.ok(tsGenericFn.tokens.some((t) => t.type === "regex" && t.value === "/[']/"));

  const shebangSrc = '#!/usr/bin/env -S node --eval \'1\'\nconst x = 1;\n';
  const shebangLex = lexJsTs(shebangSrc);
  assert.equal(shebangLex.comments.length, 0);
  assert.equal(shebangLex.codeNoComments.length, shebangSrc.length);
  assert.equal(shebangLex.codeOnly.length, shebangSrc.length);
});

test("compactJsWhitespace preserves regex literals after control-flow parens and strips subsequent comments", () => {
  const out = compactJsWhitespace('if (true) /[\']/.test("ok"); // strip me\nexport const x = 1;\n');
  assert.equal(out, 'if (true) /[\']/.test("ok");\nexport const x = 1;\n');
});

test("tokenizeJsTs handles uninitialized var/let ASI regexes, non-BMP identifiers, and Unicode identifier escapes", () => {
  const letAsi = tokenizeJsTs('export async function load() { let a\n/\'/.test("s"); const v = await import("./" + "dep.mjs"); /\'/.test("s"); return v.X }');
  assert.equal(letAsi.hasLexAnomaly, false);
  assert.equal(letAsi.tokens.filter((t) => t.type === "regex").length, 2);
  assert.ok(letAsi.tokens.some((t) => t.type === "ident" && t.value === "import" && !t.isPropertyAccess));

  const varAsi = tokenizeJsTs('var a, b\n/\'/.test("s"); import "./dep.mjs";');
  assert.equal(varAsi.hasLexAnomaly, false);
  assert.equal(varAsi.tokens.filter((t) => t.type === "regex").length, 1);
  assert.ok(varAsi.tokens.some((t) => t.type === "ident" && t.value === "import"));

  const nonBmp = tokenizeJsTs('export async function load() { const \u{10400} = 84; const name = "./dep.mjs"; return \u{10400} / (await import(name)).X / 2 }');
  assert.equal(nonBmp.hasLexAnomaly, false);
  assert.equal(nonBmp.tokens.filter((t) => t.type === "regex").length, 0);
  assert.equal(nonBmp.tokens.filter((t) => t.type === "punct" && t.value === "/").length, 2);
  assert.ok(nonBmp.tokens.some((t) => t.type === "ident" && t.value === "\u{10400}"));
  assert.ok(nonBmp.tokens.some((t) => t.type === "ident" && t.value === "import"));

  const escIdent = tokenizeJsTs('const \\u{10400} = 84; const v = \\u{10400} / 2;');
  assert.equal(escIdent.hasLexAnomaly, false);
  assert.equal(escIdent.tokens.filter((t) => t.type === "punct" && t.value === "/").length, 1);

  const escKeyword = tokenizeJsTs('im\\u0070ort "./dep.mjs";');
  assert.equal(escKeyword.hasLexAnomaly, true);

  for (const validEscapedNameSrc of [
    "export const a = { \\u0064efault: 42 };",
    "export const a = { x: 1, async *\\u0064efault() { return 1; } };",
    "export const a = { get \\u0064efault() { return 1; } };",
    "export class C { static \\u0064efault = 42; \\u0069f() { return 1; } }",
    "export class C { a = (() => 1)()\n\\u0064efault = 42; }",
    'import { \\u0064efault as d } from "./a.mjs"; export { d };',
    "const x = 1; export { x as \\u0064efault };",
    'export * as \\u0064efault from "./a.mjs";',
    "interface I { \\u0064efault: number; }",
  ]) {
    assert.equal(
      tokenizeJsTs(validEscapedNameSrc).hasLexAnomaly,
      false,
      `Valid IdentifierName must not trigger hasLexAnomaly: ${validEscapedNameSrc}`,
    );
  }

  for (const invalidEscapedKeywordSrc of [
    "const \\u0064efault = 42;",
    "export const a = { \\u0064efault };",
    "{ \\u0064efault: 42; }",
    'import { d as \\u0064efault } from "./a.mjs";',
    '\\u0069mport("./dep.mjs");',
  ]) {
    assert.equal(
      tokenizeJsTs(invalidEscapedKeywordSrc).hasLexAnomaly,
      true,
      `Invalid escaped keyword must trigger hasLexAnomaly: ${invalidEscapedKeywordSrc}`,
    );
  }
});

test("decodeJsStringLiteral decodes ECMA-262 escapes and rejects invalid or interpolated literals", () => {
  assert.equal(decodeJsStringLiteral('"missing\\u002dpkg"'), "missing-pkg");
  assert.equal(decodeJsStringLiteral("'node\\u003afs'"), "node:fs");
  assert.equal(decodeJsStringLiteral('"\\x2e/dep\\u002emjs"'), "./dep.mjs");
  assert.equal(decodeJsStringLiteral('"\\u{10400}"'), "\u{10400}");
  assert.equal(decodeJsStringLiteral('"../shared/\\\r\nindex.mjs"'), "../shared/index.mjs");
  assert.equal(decodeJsStringLiteral("`a\r\nb`"), "a\nb");
  assert.equal(decodeJsStringLiteral("`missing\\u002dpkg`"), "missing-pkg");
  assert.equal(decodeJsStringLiteral("`a${x}b`"), null);
  assert.equal(decodeJsStringLiteral('"\\01"'), null);
  assert.equal(decodeJsStringLiteral('"\\8"'), null);
  assert.equal(decodeJsStringLiteral('"bad\nstr"'), null);
});

test("scanJsTsModuleSpecifiers extracts static, dynamic, parenthesized, spread, escaped, and require specifiers while ignoring strings and method names", () => {
  const sample = [
    'import type { T } from "./type-only.ts";',
    'import type from "./value-named-type.ts";',
    'do {} while (false) import "./asi-side\\u002ets";',
    'const msg = \'loaded from "./not-an-import.ts"\';',
    'const obj = { import(x) { return x; } };',
    'const f = () => ({ ...import(("./spread-paren\\u002ets")), r: (require)(("node\\u003afs" as string)) });',
    'const d = (x) => import("./" + x);',
    'export { msg, obj, f, d, type };',
  ].join("\n");
  const runtimeOnly = scanJsTsModuleSpecifiers(sample, { includeRequire: true, includeTypeOnly: false });
  assert.deepEqual(
    runtimeOnly.specifiers.map((s) => `${s.kind}:${s.cleanSpec}`),
    [
      "import_from:./value-named-type.ts",
      "side_effect:./asi-side.ts",
      "dynamic:./spread-paren.ts",
      "require:node:fs",
    ],
  );
  assert.equal(runtimeOnly.unresolvableDynamicCount, 1);

  const withTypes = scanJsTsModuleSpecifiers(sample, { includeRequire: true, includeTypeOnly: true });
  assert.equal(withTypes.specifiers[0]?.cleanSpec, "./type-only.ts");
  assert.equal(withTypes.specifiers[0]?.isTypeOnly, true);
});

test("BP10-02: gate CLI scripts reject unknown flags via strict util.parseArgs", () => {
  const cases = [
    ["scripts/guard-env.mjs", "--relase"],
    ["scripts/ensure-indexes.mjs", "--unrecognized"],
    ["scripts/smoke-cloud-artifact.mjs", "--bad-flag"],
    ["scripts/clean-merged-branches.mjs", "--bad-flag"],
    ["scripts/formal/check-blind-qc-sla.mjs", "--bad-flag"],
    ["scripts/formal/check-cron-lease-watchdog.mjs", "--bad-flag"],
    ["scripts/formal/check-dispatch-reship.mjs", "--bad-flag"],
    ["scripts/formal/check-order-split-stock.mjs", "--bad-flag"],
    ["scripts/formal/check-payout-settlement.mjs", "--bad-flag"],
    ["scripts/formal/check-webhook-out-of-order.mjs", "--bad-flag"],
  ];
  for (const [scriptRel, badFlag] of cases) {
    const res = spawnSync(process.execPath, [path.join(REPO_ROOT, scriptRel), badFlag], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0, `${scriptRel} ${badFlag} must exit non-zero under parseArgs({ strict: true })`);
  }
});

test("BP10-02 review regressions: TS import forms, nested catch partial-if, template offset, suppression parity, chained expect", async () => {
  const { scanSwallowedErrors } = await import("../ratchet.mjs");
  const { scanSourceSuppressions } = await import("../suppression-guard.mjs");
  const { scanTestFileHygiene } = await import("../test-hygiene.mjs");

  const tsImportType = scanJsTsModuleSpecifiers('type T = import("./x").T;', { includeTypeOnly: true });
  assert.deepEqual(tsImportType.specifiers.map((s) => `${s.kind}:${s.cleanSpec}:${s.isTypeOnly}`), ["dynamic:./x:true"]);
  const tsImportEq = scanJsTsModuleSpecifiers('import x = require("./y");', { includeRequire: true });
  assert.deepEqual(tsImportEq.specifiers.map((s) => `${s.kind}:${s.cleanSpec}`), ["require:./y"]);

  const nestedIf = scanSwallowedErrors("try { work(); } catch (err) { if (shouldRetry) { if (ctx.aborted) {} } }");
  assert.equal(nestedIf.hits.length, 0, "nested if mentioning abort must not be classified as silent catch");

  const tplSwallow = scanSwallowedErrors("const a = 1;\nconst s = `p.catch(() => {})`;\n");
  assert.equal(tplSwallow.hits.length, 1);
  assert.equal(tplSwallow.hits[0]?.line, 2);

  const parseErr = scanSwallowedErrors("const broken = (1 + 2;");
  assert.equal(parseErr.hits.some((h) => h.kind === "parse_error"), true);

  const supp = scanSourceSuppressions("#!/usr/bin/env node\n// eslint-disable-next-line\n/* oxlint-disable no-console */\nconst x = 1;\n", "a.ts");
  assert.ok(supp.violations.length >= 2);
  assert.equal(supp.violations.some((v) => v.line === 1), false);

  const chainedExpect = scanTestFileHygiene('test("chained", () => { expect(value).toBe(1); });', "sample.test.ts");
  assert.deepEqual(chainedExpect, []);
});
