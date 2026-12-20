import test from "node:test";
import assert from "node:assert/strict";
import { scanTestFileHygiene } from "../test-hygiene.mjs";

test("test-hygiene rejects trivial always-true assertions", () => {
  const badSnippets = [
    `test("ok true", () => { assert.ok(true); });`,
    `test("ok one", () => { assert.ok(1, "msg"); });`,
    `test("bare true", () => { assert(true); });`,
    `test("neg false", () => { assert.ok(!false); });`,
    `test("strict equal bool", () => { assert.strictEqual(true, true); });`,
    `test("equal num", () => { assert.equal(1, 1); });`,
    `test("equal str", () => { assert.equal("abc", "abc"); });`,
    `test("deep equal empty", () => { assert.deepEqual([], []); });`,
    `test("notEqual diff literals", () => { assert.notStrictEqual(1, 2); });`,
    `test("literal comparison", () => { assert.ok(1 === 1); });`,
  ];
  for (const snippet of badSnippets) {
    const violations = scanTestFileHygiene(snippet, "bad.test.ts");
    assert.ok(
      violations.some((v) => v.includes("trivial always-true assertion")),
      `Expected trivial assertion violation for: ${snippet}; got: ${JSON.stringify(violations)}`,
    );
  }
});

test("test-hygiene allows real observable assertions and ignores literal strings/comments", () => {
  const goodSnippets = [
    `test("sum", () => { const sum = 1 + 2; assert.equal(sum, 3); });`,
    `test("obj prop", () => { const res = { ok: true }; assert.ok(res.ok); });`,
    `test("throws", () => { assert.throws(() => JSON.parse("{")); });`,
    `test("string mention", () => { const sample = "assert.ok(true)"; assert.equal(sample.length, 15); });`,
    `// assert.equal(1, 1)\ntest("commented", () => { const v = Number("42"); assert.strictEqual(v, 42); });`,
    `test("intentional fail helper", () => { const ok = Boolean(1); if (!ok) assert.ok(false); assert.equal(ok, true); });`,
  ];
  for (const snippet of goodSnippets) {
    const violations = scanTestFileHygiene(snippet, "good.test.ts");
    assert.deepEqual(violations, [], `Unexpected violation for: ${snippet}`);
  }
});
