import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { AppError, ERROR_CODES, asFen } from "@wxtz/shared";
import {
  InMemoryDb,
  accrueSettledPackage,
  debitYarnPoolAtomic,
  isHardProtectedConfigKey,
  reconcileAllWeaverAccounts,
  reconcileWeaverAccount,
} from "../index.ts";

const FC_SEED = Number(process.env.FC_SEED ?? 20261214);
const FC_NUM_RUNS = Math.max(15, Number(process.env.FC_NUM_RUNS ?? 30));

test("Wave 1 regression: dispatchTickLock is hard-protected from admin config mutation", () => {
  assert.equal(isHardProtectedConfigKey("dispatchTickLock"), true);
  assert.equal(isHardProtectedConfigKey("settlementBatchLock"), true);
  assert.equal(isHardProtectedConfigKey("ledgerReconcileCheckpoint"), true);
});

test("Wave 1 property (fc.scheduler): concurrent accruals and yarn debits always preserve double-entry balance and non-negative pools", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.array(
        fc.record({
          op: fc.constantFrom("accrue", "debit_yarn"),
          weaverIdx: fc.integer({ min: 1, max: 3 }),
          craftFeeFen: fc.integer({ min: 500, max: 5000 }),
          yarnAccrualFen: fc.integer({ min: 300, max: 1500 }),
          debitMatFen: fc.integer({ min: 300, max: 1200 }),
        }),
        { minLength: 4, maxLength: 14 },
      ),
      async (s, steps) => {
        const db = new InMemoryDb();
        const weaverIds = ["usr_fc_w1", "usr_fc_w2", "usr_fc_w3"];
        let seq = 0;

        for (const step of steps) {
          const idx = ++seq;
          const weaverId = weaverIds[step.weaverIdx - 1]!;
          if (step.op === "accrue") {
            void s.schedule(Promise.resolve().then(async () => {
              await accrueSettledPackage(db, {
                packageId: `pkg_fc_${idx}`,
                weaverId,
                craftFeeFen: asFen(step.craftFeeFen),
                weaverShipShareFen: asFen(300),
                yarnPoolAccrualFen: asFen(step.yarnAccrualFen),
                nowUtcMs: 1_700_000_000_000 + idx * 1000,
              });
            }));
          } else {
            void s.schedule(Promise.resolve().then(async () => {
              try {
                await debitYarnPoolAtomic(db, {
                  claimId: `claim_fc_${idx}`,
                  weaverId,
                  totalQty: 3,
                  hasMaterialPack: false,
                  materialsCostFen: asFen(step.debitMatFen),
                  shippingFeeFen: asFen(300),
                  nowUtcMs: 1_700_000_000_000 + idx * 1000,
                });
              } catch (err) {
                assert.ok(
                  err instanceof AppError &&
                    (err.code === ERROR_CODES.INSUFFICIENT_YARN_POOL || err.code === ERROR_CODES.CAS_CONFLICT),
                  `Unexpected error: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }));
          }
        }

        await s.waitAll();

        const batchRec = await reconcileAllWeaverAccounts(db);
        assert.equal(batchRec.ok, true, `Mismatched weavers: ${batchRec.mismatches.join(", ")}`);
        for (const wid of weaverIds) {
          const rec = await reconcileWeaverAccount(db, wid);
          assert.equal(rec.ok, true);
          assert.ok(rec.computed.payableBalanceFen >= 0);
          assert.ok(rec.computed.yarnPoolBalanceFen >= 0);
          assert.ok(rec.computed.depositFen >= 0);
        }
      },
    ),
    { seed: FC_SEED, numRuns: FC_NUM_RUNS },
  );
});
