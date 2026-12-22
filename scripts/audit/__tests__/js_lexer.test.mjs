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

test("compactJsWhitespace preserves regex literals after control-flow parens and strips subsequent comments", () => {
  const out = compactJsWhitespace('if (true) /[\']/.test("ok"); // strip me\nexport const x = 1;\n');
  assert.equal(out, 'if (true) /[\']/.test("ok");\nexport const x = 1;\n');
});
