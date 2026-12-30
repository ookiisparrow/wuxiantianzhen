import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractBalancedAligned,
  lexJsTs,
  scanJsTsModuleSpecifiers,
  splitTopLevelCommasAligned,
} from "../js-lexer.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

test("lexJsTs preserves exact UTF-16 alignment across Chinese, astral chars, shebangs, comments, regexes, templates, and CRLF", () => {
  const samples = [
    '#!/usr/bin/env -S node --eval \'1\'\nconst x = 1;\n',
    'return cfg.default / (await import("./" + "dep.mjs")).ONLY;\n',
    'if (true) /[\']/.test("ok"); import { ONLY } from "./dep.mjs";\n',
    'const s = "line1\\\r\nline2";\nconst t = `a${`b${1}c`}d`;\n',
    '// 中文𐐀注释\u2028const msg = "你好😀";\r\n/* 块\u2029注释 */ const r = /中😀/gu;\n',
    'const o = { valueOf() { return 84; } } / 2;\n',
    'export const C = () => <div title="hi">{/* jsx */}你好</div>;\n',
  ];
  for (const src of samples) {
    const res = lexJsTs(src);
    assert.equal(res.codeNoComments.length, src.length);
    assert.equal(res.codeOnly.length, src.length);
  }

  const shebangSrc = '#!/usr/bin/env -S node --eval \'1\'\n// first\n/* second */\nconst x = 1;\n';
  const shebangLex = lexJsTs(shebangSrc);
  assert.deepEqual(shebangLex.comments, [
    { line: 2, text: "// first", kind: "line" },
    { line: 3, text: "/* second */", kind: "block" },
  ]);
  assert.equal(shebangLex.codeNoComments.length, shebangSrc.length);
  assert.equal(shebangLex.codeOnly.length, shebangSrc.length);
  assert.equal(shebangLex.codeNoComments.startsWith(" ".repeat(shebangSrc.indexOf("\n"))), true);
});

test("lexJsTs blanks regexes keeping slashes, keeps nested template delimiters/exprs, and orders templateBodies with raw CRLF", () => {
  const divAndRegex = 'const a = cfg.default / 2; if (true) /[\']+/gi.test("ok");';
  const lex = lexJsTs(divAndRegex);
  assert.equal(lex.codeOnly, 'const a = cfg.default / 2; if (true) /      /.test("  ");');
  assert.equal(lex.codeNoComments, divAndRegex);

  const tplSrc = "const t = `a\\\r\n${`b${1 + /*c*/ 2}c`}d`;\n";
  const tplLex = lexJsTs(tplSrc);
  assert.equal(tplLex.codeOnly.length, tplSrc.length);
  assert.equal(tplLex.codeNoComments.length, tplSrc.length);
  assert.deepEqual(tplLex.comments, [{ line: 2, text: "/*c*/", kind: "block" }]);
  assert.deepEqual(tplLex.templateBodies, [
    { startLine: 1, raw: "a\\\r\n" },
    { startLine: 2, raw: "b" },
    { startLine: 2, raw: "c" },
    { startLine: 2, raw: "d" },
  ]);
  assert.equal(tplLex.codeOnly, "const t = `  \r\n${` ${1 +       2} `} `;\n");
});

test("lexJsTs handles non-module fragments and broken syntax via fail-closed fallback without throwing or dropping comments", () => {
  const fragment = "if (/a|b/.test(x)) { return true; } // trailing";
  const fragLex = lexJsTs(fragment);
  assert.equal(fragLex.codeNoComments.length, fragment.length);
  assert.equal(fragLex.codeOnly.length, fragment.length);
  assert.deepEqual(fragLex.comments, [{ line: 1, text: "// trailing", kind: "line" }]);
  assert.equal(fragLex.codeOnly, "if (/   /.test(x)) { return true; }            ");

  const brokenCases = [
    ["const x = (1 + 2; // oxlint-disable no-console", [{ line: 1, text: "// oxlint-disable no-console", kind: "line" }]],
    ["/* unclosed oxlint-disable", [{ line: 1, text: "/* unclosed oxlint-disable", kind: "block" }]],
    ['const s = "unterminated\n// line comment\n/* block\ncomment */', [
      { line: 2, text: "// line comment", kind: "line" },
      { line: 3, text: "/* block\ncomment */", kind: "block" },
    ]],
    ["const t = `a${/* inner */ \"}\"}b`; const broken = (", [{ line: 1, text: "/* inner */", kind: "block" }]],
    ["#!/usr/bin/env node\nconst x = (1 + // kept\n/* also */", [
      { line: 2, text: "// kept", kind: "line" },
      { line: 3, text: "/* also */", kind: "block" },
    ]],
    ["const r = /'/; // oxlint-disable-next-line no-unused-vars\nconst b = (;", [
      { line: 1, text: "// oxlint-disable-next-line no-unused-vars", kind: "line" },
    ]],
    ["const r = /\"/; // kept-dq\nconst b = (;", [
      { line: 1, text: "// kept-dq", kind: "line" },
    ]],
    ["const r = /`/; // kept-bt\n/* @wxtz-allow-swallow */\nconst b = (;", [
      { line: 1, text: "// kept-bt", kind: "line" },
      { line: 2, text: "/* @wxtz-allow-swallow */", kind: "block" },
    ]],
    ["#!/usr/bin/env node\nconst r = /\\/*/;\nfindWhere(ORDER_PACKAGES, {});\nreturn 1;", []],
    ["const x = (; const r = /\\/\\//; const y = 1; // real", [
      { line: 1, text: "// real", kind: "line" },
    ]],
    ["yield /`/;\n// oxlint-disable-next-line no-unused-vars\nconst y = 1; // `", [
      { line: 2, text: "// oxlint-disable-next-line no-unused-vars", kind: "line" },
      { line: 3, text: "// `", kind: "line" },
    ]],
    ["return 1; yield /`/;\n// oxlint-disable-next-line no-unused-vars\nconst y = 1; // `", [
      { line: 2, text: "// oxlint-disable-next-line no-unused-vars", kind: "line" },
      { line: 3, text: "// `", kind: "line" },
    ]],
    ["const el = <div>1</div>; const y = 2; // todo", [
      { line: 1, text: "// todo", kind: "line" },
    ]],
    ["return <a>1</a>; const y = 2; // c", [
      { line: 1, text: "// c", kind: "line" },
    ]],
  ];
  for (const [src, expectedComments] of brokenCases) {
    const res = lexJsTs(src);
    assert.equal(res.codeNoComments.length, src.length, `codeNoComments length mismatch for: ${src}`);
    assert.equal(res.codeOnly.length, src.length, `codeOnly length mismatch for: ${src}`);
    assert.deepEqual(res.comments, expectedComments, `comments mismatch for: ${src}`);
  }

  const tplRegexFallback = lexJsTs("const x = (; const t = `a${/}/}b`; // real");
  assert.deepEqual(tplRegexFallback.comments, [{ line: 1, text: "// real", kind: "line" }]);
  assert.deepEqual(tplRegexFallback.templateBodies, [
    { startLine: 1, raw: "a" },
    { startLine: 1, raw: "b" },
  ]);

  const unclosedNlStr = lexJsTs('const x = "unclosed\nconst y = 1; // real');
  assert.equal(unclosedNlStr.codeOnly, 'const x = "        \nconst y = 1;        ');
  assert.deepEqual(unclosedNlStr.comments, [{ line: 2, text: "// real", kind: "line" }]);
});

test("extractBalancedAligned and splitTopLevelCommasAligned ignore delimiters inside strings, regexes, and comments", () => {
  const src = 'fn("a, ) b", /[,)]/g, { k: [1, 2] } /* , */)';
  const { codeOnly, codeNoComments } = lexJsTs(src);
  const bal = extractBalancedAligned(codeOnly, codeNoComments, src.indexOf("("), "(", ")");
  assert.ok(bal);
  assert.equal(bal.endIdx, src.length - 1);
  const parts = splitTopLevelCommasAligned(bal.bodyCodeOnly, bal.bodyRaw);
  assert.deepEqual(
    parts.map((p) => p.raw.trim()),
    ['"a, ) b"', "/[,)]/g", "{ k: [1, 2] }"],
  );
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
    ["scripts/sync-shared-browser.mjs", "--bad-flag"],
    ["scripts/stitch-intake-insights.mjs", "--bad-flag"],
    ["scripts/audit/bypass-range.mjs", "--bad-flag"],
    ["scripts/bootstrap-cloud-dev.mjs", "--bad-flag"],
    ["scripts/check-pr-metadata.mjs", "--bad-flag"],
    ["scripts/audit/suppression-guard.mjs", "--bad-flag"],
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
