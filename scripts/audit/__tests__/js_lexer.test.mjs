import assert from "node:assert/strict";
import test from "node:test";
import { compactJsWhitespace, lexJsTs, tokenizeJsTs } from "../js-lexer.mjs";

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
