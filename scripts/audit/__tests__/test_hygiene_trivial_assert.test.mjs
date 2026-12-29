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

test("scanTestFileHygiene rejects bare wall-clock timing assertions and allows CI-gated or contract-constant bounds", () => {
  const badSnippets = [
    `test("bp10 elapsedMs", () => { const elapsedMs = 10; assert.ok(elapsedMs < 20_000); });`,
    `test("bp10 minAvgMs", () => { const minAvgMs = 1; assert.ok(minAvgMs < 3); });`,
    `test("date now diff", () => { const t0 = Date.now(); assert.ok(Date.now() - t0 < 5000); });`,
    `test("compound and", () => { const a = true; const elapsed = 10; assert.ok(a && elapsed < 400); });`,
    `test("bare const limit", () => { const t0 = Date.now(); const limit = 2000; assert.ok(Date.now() - t0 < limit); });`,
    `test("reversed bound", () => { const tStart = performance.now(); assert.ok(200 > performance.now() - tStart); });`,
    `test("member durationMs", () => { const parsed = { durationMs: 10 }; assert.ok(parsed.durationMs < 3000); });`,
    `test("var timestamp diff", () => { const t0 = Date.now(); const t1 = Date.now(); assert.ok(t1 - t0 < 5000); });`,
    `test("perf var diff", () => { const start = performance.now(); const end = performance.now(); assert.ok(end - start < 200); });`,
    `test("intermediate duration", () => { const start = Date.now(); const duration = Date.now() - start; assert.ok(duration < 5000); });`,
    `test("derived diff var", () => { const t0 = Date.now(); const t1 = Date.now(); const diff = t1 - t0; assert.ok(diff <= 3000); });`,
  ];
  for (const snippet of badSnippets) {
    const violations = scanTestFileHygiene(snippet, "bad-wall-clock.test.ts");
    assert.ok(
      violations.some((v) => v.includes("bare wall-clock timing assertion")),
      `Expected bare wall-clock violation for: ${snippet}; got: ${JSON.stringify(violations)}`,
    );
  }

  const goodSnippets = [
    `test("ci gated var", () => { const parsed = { durationMs: 10 }; const maxMs = process.env.CI ? 15_000 : 3000; assert.ok(parsed.durationMs < maxMs); });`,
    `test("ci gated inline", () => { const t0 = Date.now(); assert.ok(Date.now() - t0 < (process.env.CI ? 15_000 : 5000)); });`,
    `test("ci gated duration var", () => { const start = Date.now(); const duration = Date.now() - start; const maxMs = process.env.CI ? 15_000 : 5000; assert.ok(duration < maxMs); });`,
    `test("raw timestamp bound", () => { const t0 = Date.now(); assert.ok(t0 > 1000); });`,
    `test("contract constant", () => { const probeMod = { DEFAULT_PROBE_TIMEOUT_MS: 5000 }; const res = { durationMs: 10 }; assert.ok(res.durationMs <= probeMod.DEFAULT_PROBE_TIMEOUT_MS); });`,
    `test("lower bound ok", () => { const elapsedMs = 0; assert.ok(elapsedMs >= 0); });`,
    `test("non wall clock", () => { const count = 10; assert.ok(count < 50); });`,
  ];
  for (const snippet of goodSnippets) {
    const violations = scanTestFileHygiene(snippet, "good-wall-clock.test.ts");
    assert.deepEqual(violations, [], `Unexpected violation for: ${snippet}`);
  }
});
