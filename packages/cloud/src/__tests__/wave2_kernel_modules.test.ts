import assert from "node:assert/strict";
import test from "node:test";
import { COLLECTIONS, asFen, asLedgerEntryId, type DispatchOfferDoc, type SystemConfigDoc } from "@wxtz/shared";
import { computeLedgerCheckpointDigest, postLedgerPair, reconcileAllWeaverAccounts } from "../kit/ledger.ts";
import { compareDispatchRankTuples, computeDispatchCandidateRankTuple } from "../services/dispatch.ts";
import { createHarness } from "./_helpers.ts";

test("Wave 2-B: dispatch integer rank tuple is 100% order-equivalent to legacy float scoring across all 2,304 pairs", () => {
  const tiers: DispatchOfferDoc["matchTier"][] = ["stock", "same_province", "same_region", "national"];
  const affinities = ["sameBuyer", "sameSku", "none"] as const;
  const bools = [false, true] as const;

  const legacyScore = (c: {
    tier: DispatchOfferDoc["matchTier"];
    holdsReadyStock: boolean;
    sameBuyer: boolean;
    sameSku: boolean;
    isMpLivePool: boolean;
    priorAccepted: boolean;
  }) => {
    let tierRank = c.tier === "stock" ? 0 : c.tier === "same_province" ? 1 : c.tier === "same_region" ? 2 : 4;
    if (!c.holdsReadyStock) {
      if (c.sameBuyer) tierRank -= 0.4;
      else if (c.sameSku) tierRank -= 0.2;
    }
    if (c.isMpLivePool && !c.holdsReadyStock) tierRank += 0.5;
    if (c.priorAccepted) tierRank += 10;
    return Math.round(tierRank * 10);
  };

  const combos: Array<{
    tier: DispatchOfferDoc["matchTier"];
    holdsReadyStock: boolean;
    sameBuyer: boolean;
    sameSku: boolean;
    isMpLivePool: boolean;
    priorAccepted: boolean;
    freightTieBreak: number;
    creditScore: number;
  }> = [];

  for (const tier of tiers) {
    const holdsReadyStock = tier === "stock";
    for (const aff of affinities) {
      for (const isMpLivePool of bools) {
        for (const priorAccepted of bools) {
          combos.push({
            tier,
            holdsReadyStock,
            sameBuyer: !holdsReadyStock && aff === "sameBuyer",
            sameSku: !holdsReadyStock && aff === "sameSku",
            isMpLivePool,
            priorAccepted,
            freightTieBreak: 500,
            creditScore: 100,
          });
        }
      }
    }
  }

  assert.equal(combos.length, 48);
  let pairsChecked = 0;
  for (const a of combos) {
    for (const b of combos) {
      const legacyCmp = Math.sign(legacyScore(a) - legacyScore(b));
      const tupleCmp = Math.sign(compareDispatchRankTuples(computeDispatchCandidateRankTuple(a), computeDispatchCandidateRankTuple(b)));
      assert.equal(tupleCmp, legacyCmp, `ordering mismatch between ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
      pairsChecked++;
    }
  }
  assert.equal(pairsChecked, 2304);
});

test("Wave 2-B: ledger checkpoint stores SHA-256 snapshotDigest, dual-reads legacy checkpoints, and falls back to full_scan on tamper", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 14, 8, 0, 0) });
  await postLedgerPair(h.db, {
    _id: asLedgerEntryId("led_w2_cp_1"),
    eventType: "pkg_accrue",
    bizId: "pkg_w2_1",
    payeeId: "usr_w_cp1",
    debitAccount: "EXP_CRAFT_COST",
    creditAccount: "LIAB_WEAVER_PAYABLE",
    creditSubAccountId: "usr_w_cp1",
    amountFen: asFen(2500),
    memo: "wave2 checkpoint test",
    createdAt: h.now,
  });

  // First incremental run creates checkpoint with SHA-256 snapshotDigest
  const r1 = await reconcileAllWeaverAccounts(h.db, undefined, { incremental: true, nowUtcMs: h.now + 1000 });
  assert.equal(r1.ok, true);
  assert.equal(r1.mode, "full_scan");

  const cpDoc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "ledgerReconcileCheckpoint");
  const cpVal = cpDoc?.value as Record<string, any>;
  assert.equal(typeof cpVal?.snapshotDigest, "string");
  assert.equal(cpVal.snapshotDigest.length, 64);
  assert.equal(cpVal.snapshotDigest, computeLedgerCheckpointDigest(cpVal as any));

  // Second incremental run validates digest and stays in incremental_checkpoint mode
  const r2 = await reconcileAllWeaverAccounts(h.db, undefined, { incremental: true, nowUtcMs: h.now + 2000 });
  assert.equal(r2.ok, true);
  assert.equal(r2.mode, "incremental_checkpoint");

  // Tamper with balancesByUser without updating digest -> automatic full_scan fallback + self-repair!
  await h.db.put(COLLECTIONS.CONFIG, {
    ...cpDoc!,
    value: { ...cpVal, balancesByUser: { usr_w_cp1: { yarn: 0, payable: 999999, deposit: 0 } } },
  });
  const r3 = await reconcileAllWeaverAccounts(h.db, undefined, { incremental: true, nowUtcMs: h.now + 3000 });
  assert.equal(r3.ok, true);
  assert.equal(r3.mode, "full_scan");

  // Legacy checkpoint without snapshotDigest -> dual-read succeeds in incremental_checkpoint mode
  const { snapshotDigest: _removed, ...legacyVal } = cpVal;
  await h.db.put(COLLECTIONS.CONFIG, { ...cpDoc!, value: legacyVal });
  const r4 = await reconcileAllWeaverAccounts(h.db, undefined, { incremental: true, nowUtcMs: h.now + 4000 });
  assert.equal(r4.ok, true);
  assert.equal(r4.mode, "incremental_checkpoint");
});

test("Wave 2-B: admin.upsertPattern surfaces non-blocking validationWarnings without blocking save", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 14, 9, 0, 0) });
  const saved = await h.admin("admin.upsertPattern", {
    _id: "pat_w2_warn",
    skuCode: "TZ-SASA-01",
    version: 1,
    status: "approved",
    parts: [
      {
        partName: "头部",
        steps: [
          { rowNo: 1, text: "环起 6X", stitchCount: 6 },
          { rowNo: 2, text: "6V", stitchCount: 15 }, // mismatch: expected 12
          { rowNo: 3, text: "缝合双耳并绣出眼睛" }, // assembly step exempt
        ],
      },
    ],
  });
  assert.equal(saved._id, "pat_w2_warn");
  assert.ok(Array.isArray(saved.validationWarnings) && saved.validationWarnings.length === 1);
  assert.equal(saved.validationWarnings[0].code, "STITCH_COUNT_MISMATCH");
  assert.equal(saved.validationWarnings[0].expectedStitches, 12);

  // Clean pattern does not attach validationWarnings
  const clean = await h.admin("admin.upsertPattern", {
    _id: "pat_w2_clean",
    skuCode: "TZ-SASA-01",
    version: 2,
    status: "approved",
    parts: [
      {
        partName: "头部",
        steps: [
          { rowNo: 1, text: "环起 6X", stitchCount: 6 },
          { rowNo: 2, text: "6V", stitchCount: 12 },
          { rowNo: 3, text: "缝合双耳并绣出眼睛" },
        ],
      },
    ],
  });
  assert.equal("validationWarnings" in clean, false);
});
