import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { allocateFen, asFen, parseStandardCrochetFormula, validateCrochetPattern, ZERO_FEN } from "../index.ts";

test("Wave 2-B: allocateFen satisfies exact-sum, zero-weight, sign-symmetry, and Hamilton remainder invariants (fast-check)", () => {
  // Deterministic edge cases
  assert.deepEqual(allocateFen(asFen(100), [1, 1, 1]), [asFen(34), asFen(33), asFen(33)]);
  assert.deepEqual(allocateFen(asFen(-100), [1, 1, 1]), [asFen(-34), asFen(-33), asFen(-33)]);
  assert.deepEqual(allocateFen(asFen(100), [0, 1, 2]), [asFen(0), asFen(33), asFen(67)]);
  assert.deepEqual(allocateFen(ZERO_FEN, [3, 5, 2]), [ZERO_FEN, ZERO_FEN, ZERO_FEN]);
  assert.throws(() => allocateFen(asFen(100), []), /at least one weight/);
  assert.throws(() => allocateFen(asFen(100), [0, 0]), /positive total weight/);
  assert.throws(() => allocateFen(asFen(100), [-1, 5]), /non-negative safe integer/);

  // Property-based invariant check (fixed seed for deterministic CI)
  fc.assert(
    fc.property(
      fc.integer({ min: -1_000_000, max: 1_000_000 }),
      fc.array(fc.integer({ min: 0, max: 10_000 }), { minLength: 1, maxLength: 12 }).filter((w) => w.some((x) => x > 0)),
      (total, weights) => {
        const shares = allocateFen(asFen(total), weights);
        assert.equal(shares.length, weights.length);
        const sum = shares.reduce((acc, s) => acc + (s as number), 0);
        assert.equal(sum, total);
        const wSum = weights.reduce((a, b) => a + b, 0);
        for (let i = 0; i < weights.length; i++) {
          const share = shares[i] as number;
          if (weights[i] === 0) assert.equal(share, 0);
          const exact = (total * weights[i]!) / wSum;
          assert.ok(Math.abs(share - exact) < 1 + 1e-9, `share ${share} drifted >1 Fen from exact ${exact}`);
        }
      },
    ),
    { seed: 20261214, numRuns: 300 },
  );
});

test("Wave 2-B: crochetValidator validates standard notation arithmetic while exempting Chinese assembly steps", () => {
  assert.deepEqual(parseStandardCrochetFormula("环起 6X"), { consumedPrev: 6, produced: 6, isStartRound: true });
  assert.deepEqual(parseStandardCrochetFormula("6V"), { consumedPrev: 6, produced: 12, isStartRound: false });
  assert.deepEqual(parseStandardCrochetFormula("6(X,V)"), { consumedPrev: 12, produced: 18, isStartRound: false });
  assert.deepEqual(parseStandardCrochetFormula("(2X,A)*6"), { consumedPrev: 24, produced: 18, isStartRound: false });
  assert.equal(parseStandardCrochetFormula("缝合双耳并绣出眼睛"), null);
  assert.equal(parseStandardCrochetFormula("塞棉收口藏线"), null);
  assert.equal(parseStandardCrochetFormula("用粉色线钩一圈花边装饰"), null);

  // Clean valid pattern -> zero warnings
  const okWarnings = validateCrochetPattern([
    {
      partName: "圆头",
      steps: [
        { rowNo: 1, text: "环起 6X", stitchCount: 6 },
        { rowNo: 2, text: "6V", stitchCount: 12 },
        { rowNo: 3, text: "6(X,V)", stitchCount: 18 },
        { rowNo: 4, text: "18X", stitchCount: 18 },
        { rowNo: 5, text: "缝合双耳并塞棉收口" },
      ],
    },
  ]);
  assert.deepEqual(okWarnings, []);

  // Mismatched stitch count + non-monotonic row -> non-blocking warnings
  const badWarnings = validateCrochetPattern([
    {
      partName: "圆头",
      steps: [
        { rowNo: 1, text: "环起 6X", stitchCount: 6 },
        { rowNo: 2, text: "6V", stitchCount: 14 }, // should be 12
        { rowNo: 2, text: "6(X,V)", stitchCount: 18 }, // duplicate rowNo + consumedPrev 12 != prevStitches 14
      ],
    },
  ]);
  assert.ok(badWarnings.some((w) => w.code === "STITCH_COUNT_MISMATCH" && w.expectedStitches === 12 && w.actualStitches === 14));
  assert.ok(badWarnings.some((w) => w.code === "NON_MONOTONIC_ROW" && w.rowNo === 2));
  assert.ok(badWarnings.some((w) => w.code === "STITCH_COUNT_MISMATCH" && w.expectedStitches === 14 && w.actualStitches === 12));
});
