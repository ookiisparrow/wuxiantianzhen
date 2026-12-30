import assert from "node:assert/strict";
import test from "node:test";
import { lexJsTs } from "../js-lexer.mjs";

test("lexJsTs terminates // line comments at ECMAScript U+2028, U+2029, and CR without swallowing code", () => {
  for (const sep of ["\u2028", "\u2029", "\r"]) {
    const src = `// comment${sep}import "../shared/index\\u002emjs";\nexport const x = 1;\n`;
    const { codeNoComments, codeOnly, comments } = lexJsTs(src);
    assert.equal(codeNoComments.length, src.length, "codeNoComments must stay 1:1 aligned with src");
    assert.equal(codeOnly.length, src.length, "codeOnly must stay 1:1 aligned with src");
    assert.deepEqual(comments, [{ line: 1, text: "// comment", kind: "line" }]);
    assert.match(codeNoComments, /import "\.\.\/shared\/index\\u002emjs";/);
    assert.match(codeOnly, /import " +";/);
  }
});

test("lexJsTs does not let U+2028/U+2029 hide forbidden tokens from audit scanners", () => {
  const src = "// innocent comment\u2028const leaked = value as any;\u2029export const ok = 1;\n";
  const { codeOnly, codeNoComments, comments } = lexJsTs(src);
  assert.equal(codeOnly.length, src.length);
  assert.equal(codeNoComments.length, src.length);
  assert.deepEqual(comments, [{ line: 1, text: "// innocent comment", kind: "line" }]);
  assert.match(codeOnly, /\bas\s+any\b/);
});

test("lexJsTs preserves 1:1 offsets and line numbers across string/template U+2028 line continuations, CRLF, and broken syntax", () => {
  const src = 'const a = "hello\\\u2028world";\r\nconst b = `foo\\\u2029bar`;\r\n/* block\u2028end */ const c = 1;\r\n// tail\n';
  const { codeOnly, codeNoComments, comments } = lexJsTs(src);
  assert.equal(codeOnly.length, src.length);
  assert.equal(codeNoComments.length, src.length);
  assert.match(codeOnly, /const c = 1;/);
  assert.deepEqual(comments, [
    { line: 5, text: "/* block\u2028end */", kind: "block" },
    { line: 7, text: "// tail", kind: "line" },
  ]);

  const broken = "// comment\u2028const x = (1 + 2;\u2029/* b */";
  const brokenLex = lexJsTs(broken);
  assert.equal(brokenLex.codeOnly.length, broken.length);
  assert.equal(brokenLex.codeNoComments.length, broken.length);
  assert.deepEqual(brokenLex.comments, [
    { line: 1, text: "// comment", kind: "line" },
    { line: 3, text: "/* b */", kind: "block" },
  ]);
});
