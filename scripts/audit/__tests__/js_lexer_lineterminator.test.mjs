import test from "node:test";
import assert from "node:assert/strict";
import { compactJsWhitespace, lexJsTs } from "../js-lexer.mjs";

test("lexJsTs terminates // line comments at ECMAScript U+2028, U+2029, and CR without swallowing code", () => {
  // Real repro from PR #31 independent review: // comment<U+2028>import "..."
  for (const sep of ["\u2028", "\u2029", "\r"]) {
    const src = `// comment${sep}import "../shared/index\\u002emjs";\nexport const x = 1;\n`;
    const { codeNoComments, codeOnly, comments } = lexJsTs(src);
    assert.equal(codeNoComments.length, src.length, "codeNoComments must stay 1:1 aligned with src");
    assert.equal(codeOnly.length, src.length, "codeOnly must stay 1:1 aligned with src");
    assert.equal(comments.length, 1);
    assert.equal(comments[0].text, "// comment");
    assert.match(codeNoComments, /import "\.\.\/shared\/index\\u002emjs";/);
    assert.match(codeOnly, /import " +";/);

    const compacted = compactJsWhitespace(src);
    assert.match(compacted, /import "\.\.\/shared\/index\\u002emjs";/);
    assert.match(compacted, /export const x = 1;/);
  }
});

test("lexJsTs does not let U+2028/U+2029 hide forbidden tokens from audit scanners", () => {
  const src = "// innocent comment\u2028const leaked = value as any;\u2029export const ok = 1;\n";
  const { codeOnly, codeNoComments } = lexJsTs(src);
  assert.equal(codeOnly.length, src.length);
  assert.equal(codeNoComments.length, src.length);
  assert.match(codeOnly, /\bas\s+any\b/);
  assert.equal(
    compactJsWhitespace("export const ok = 1\u2028import \"./a.mjs\";\n"),
    "export const ok = 1\nimport \"./a.mjs\";\n",
  );
});

test("lexJsTs preserves 1:1 offsets across string/template U+2028 line continuations and CRLF", () => {
  const src = "const a = \"hello\\\u2028world\";\r\nconst b = `foo\\\u2029bar`;\r\n/* block\u2028end */ const c = 1;\r\n";
  const { codeOnly, codeNoComments } = lexJsTs(src);
  assert.equal(codeOnly.length, src.length);
  assert.equal(codeNoComments.length, src.length);
  assert.match(codeOnly, /const c = 1;/);
});
