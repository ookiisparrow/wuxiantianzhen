import assert from "node:assert/strict";
import type { AcceptanceReceipt } from "./types.ts";

export const P2_REQUIRED_CHECKS = [
  "p2_fuzz_500_five_suites_green",
  "p2_soak_72h_864_ticks_zero_drift_zero_deadlock",
  "p2_plan_b_30day_p95_drain_and_out_of_order",
  "p2_wal_sigkill_2cycle_recovery_and_concurrent_payout",
  "p2_persisted_double_entry_ledger_and_stock_zero_drift",
  "p2_six_tla_formal_models_and_cloud_bundle_budget",
] as const;

export const P1_05_REQUIRED_CHECKS = [
  "p1_05_pre_threshold_2skeins_and_draft",
  "p1_05_three_way_claim_supplier_csv_and_receive_parity",
  "p1_05_f4_negative_floor_and_quality_refund_clawback_rejected",
  "bank_csv_controls_and_timestamps",
  "double_entry_ledger_and_partial_return",
] as const;

export function assertPassedReceiptScenarioRules(receipt: AcceptanceReceipt, fileLabel: string): void {
  if (receipt.scenarioId === "P0-single-order") {
    assert(receipt.financialSummary !== null, `${fileLabel}: P0 passed receipt missing financialSummary`);
    assert.equal(
      receipt.financialSummary.ledgerTotalDebitFen,
      receipt.financialSummary.ledgerTotalCreditFen,
      `${fileLabel}: P0 financialSummary ledger debit != credit`,
    );
    assert.equal(receipt.financialSummary.reconcileOk, true, `${fileLabel}: P0 financialSummary.reconcileOk must be true`);
    assert(receipt.validatorProof.bankNegativeControlsRejected >= 5, `${fileLabel}: expected >=5 bank negative controls rejected`);
    assert(receipt.validatorProof.consoleProbesVerified.length >= 2, `${fileLabel}: expected >=2 verified MP console probes`);
    return;
  }

  if (receipt.scenarioId === "P1-01-reassign" || receipt.scenarioId === "P1-02-rework") {
    const tag = receipt.scenarioId === "P1-01-reassign" ? "P1-01" : "P1-02";
    assert(receipt.redactionAudit.allowedOrderIds.length >= 3, `${fileLabel}: ${receipt.scenarioId} requires >= 3 allowedOrderIds`);
    assert(receipt.financialSummary !== null, `${fileLabel}: ${receipt.scenarioId} passed receipt missing financialSummary`);
    assert.equal(receipt.financialSummary.orderPaidFen, 17400, `${fileLabel}: ${tag} orderPaidFen must be 17400`);
    assert.equal(receipt.financialSummary.yarnAccrualFen, 1200, `${fileLabel}: ${tag} yarnAccrualFen must be 1200`);
    assert.equal(receipt.financialSummary.freightNetFen, 1050, `${fileLabel}: ${tag} freightNetFen must be 1050`);
    assert.equal(receipt.financialSummary.craftFeeFen, 8400, `${fileLabel}: ${tag} craftFeeFen must be 8400`);
    assert.equal(receipt.financialSummary.settledPaidFen, 8400, `${fileLabel}: ${tag} settledPaidFen must be 8400`);
    assert.equal(
      receipt.financialSummary.ledgerTotalDebitFen,
      receipt.financialSummary.ledgerTotalCreditFen,
      `${fileLabel}: ${tag} financialSummary ledger debit != credit`,
    );
    assert.equal(receipt.financialSummary.reconcileOk, true, `${fileLabel}: ${tag} financialSummary.reconcileOk must be true`);
    assert(receipt.validatorProof.bankNegativeControlsRejected >= 5, `${fileLabel}: expected >=5 bank negative controls rejected`);
    assert(receipt.validatorProof.consoleProbesVerified.length >= 2, `${fileLabel}: expected >=2 verified MP console probes`);
    return;
  }

  if (receipt.scenarioId === "P1-03-cancel-restock") {
    assert(receipt.redactionAudit.allowedOrderIds.length >= 3, `${fileLabel}: P1-03-cancel-restock requires >= 3 allowedOrderIds`);
    assert(
      receipt.policyAssumptions.includes("F-4:allowNegativeYarnFloorFen=0(pending-final-decision)"),
      `${fileLabel}: P1-03-cancel-restock must declare F-4:allowNegativeYarnFloorFen=0(pending-final-decision) in policyAssumptions`,
    );
    assert(receipt.financialSummary !== null, `${fileLabel}: P1-03-cancel-restock passed receipt missing financialSummary`);
    assert.equal(receipt.financialSummary.orderPaidFen, 5800, `${fileLabel}: P1-03 orderPaidFen must be 5800`);
    assert.equal(receipt.financialSummary.yarnAccrualFen, 800, `${fileLabel}: P1-03 yarnAccrualFen must be 800`);
    assert.equal(receipt.financialSummary.freightNetFen, 700, `${fileLabel}: P1-03 freightNetFen must be 700`);
    assert.equal(receipt.financialSummary.craftFeeFen, 2800, `${fileLabel}: P1-03 craftFeeFen must be 2800`);
    assert.equal(receipt.financialSummary.settledPaidFen, 2800, `${fileLabel}: P1-03 settledPaidFen must be 2800`);
    assert.equal(receipt.financialSummary.returnedRetainedFen, 6000, `${fileLabel}: P1-03 returnedRetainedFen must be 6000`);
    assert.equal(
      receipt.financialSummary.ledgerTotalDebitFen,
      receipt.financialSummary.ledgerTotalCreditFen,
      `${fileLabel}: P1-03 financialSummary ledger debit != credit`,
    );
    assert.equal(receipt.financialSummary.reconcileOk, true, `${fileLabel}: P1-03 financialSummary.reconcileOk must be true`);
    assert(receipt.validatorProof.bankNegativeControlsRejected >= 5, `${fileLabel}: expected >=5 bank negative controls rejected`);
    assert(receipt.validatorProof.consoleProbesVerified.length >= 2, `${fileLabel}: expected >=2 verified MP console probes`);
    return;
  }

  if (receipt.scenarioId === "P1-04-return-resale") {
    assert(receipt.redactionAudit.allowedOrderIds.length >= 3, `${fileLabel}: P1-04-return-resale requires >= 3 allowedOrderIds`);
    assert(
      receipt.policyAssumptions.includes("F-3:douyinReturnAdvanceBp=5000(pending-final-decision)"),
      `${fileLabel}: P1-04-return-resale must declare F-3:douyinReturnAdvanceBp=5000(pending-final-decision) in policyAssumptions`,
    );
    assert(receipt.financialSummary !== null, `${fileLabel}: P1-04-return-resale passed receipt missing financialSummary`);
    assert.equal(receipt.financialSummary.orderPaidFen, 11600, `${fileLabel}: P1-04 orderPaidFen must be 11600`);
    assert.equal(receipt.financialSummary.yarnAccrualFen, 800, `${fileLabel}: P1-04 yarnAccrualFen must be 800`);
    assert.equal(receipt.financialSummary.freightNetFen, 700, `${fileLabel}: P1-04 freightNetFen must be 700`);
    assert.equal(receipt.financialSummary.craftFeeFen, 5600, `${fileLabel}: P1-04 craftFeeFen must be 5600`);
    assert.equal(receipt.financialSummary.settledPaidFen, 5600, `${fileLabel}: P1-04 settledPaidFen must be 5600`);
    assert.equal(receipt.financialSummary.returnedRetainedFen, 6000, `${fileLabel}: P1-04 returnedRetainedFen must be 6000`);
    assert.equal(
      receipt.financialSummary.ledgerTotalDebitFen,
      receipt.financialSummary.ledgerTotalCreditFen,
      `${fileLabel}: P1-04 financialSummary ledger debit != credit`,
    );
    assert.equal(receipt.financialSummary.reconcileOk, true, `${fileLabel}: P1-04 financialSummary.reconcileOk must be true`);
    assert(receipt.validatorProof.bankNegativeControlsRejected >= 5, `${fileLabel}: expected >=5 bank negative controls rejected`);
    assert(receipt.validatorProof.consoleProbesVerified.length >= 2, `${fileLabel}: expected >=2 verified MP console probes`);
    return;
  }

  if (receipt.scenarioId === "P1-05-yarn-claim") {
    assert(receipt.redactionAudit.allowedOrderIds.length >= 3, `${fileLabel}: P1-05-yarn-claim requires >= 3 allowedOrderIds`);
    assert(
      receipt.redactionAudit.allowedOrderIds.includes(receipt.orderRef.externalOrderId),
      `${fileLabel}: P1-05 orderRef.externalOrderId must belong to allowedOrderIds`,
    );
    assert(
      receipt.policyAssumptions.includes("F-4:allowNegativeYarnFloorFen=0(pending-final-decision)"),
      `${fileLabel}: P1-05-yarn-claim must declare F-4:allowNegativeYarnFloorFen=0(pending-final-decision) in policyAssumptions`,
    );
    assert(receipt.financialSummary !== null, `${fileLabel}: P1-05-yarn-claim passed receipt missing financialSummary`);
    assert.equal(receipt.financialSummary.orderPaidFen, 29000, `${fileLabel}: P1-05 orderPaidFen must be 29000`);
    assert.equal(receipt.financialSummary.yarnAccrualFen, 2000, `${fileLabel}: P1-05 yarnAccrualFen must be 2000`);
    assert.equal(receipt.financialSummary.freightNetFen, 1050, `${fileLabel}: P1-05 freightNetFen must be 1050`);
    assert.equal(receipt.financialSummary.craftFeeFen, 14000, `${fileLabel}: P1-05 craftFeeFen must be 14000`);
    assert.equal(receipt.financialSummary.settledPaidFen, 14000, `${fileLabel}: P1-05 settledPaidFen must be 14000`);
    assert.equal(receipt.financialSummary.returnedRetainedFen, 6000, `${fileLabel}: P1-05 returnedRetainedFen must be 6000`);
    assert(receipt.financialSummary.ledgerTotalDebitFen >= 29000, `${fileLabel}: P1-05 ledgerTotalDebitFen must be >= 29000`);
    assert.equal(
      receipt.financialSummary.ledgerTotalDebitFen,
      receipt.financialSummary.ledgerTotalCreditFen,
      `${fileLabel}: P1-05 financialSummary ledger debit != credit`,
    );
    assert.equal(receipt.financialSummary.reconcileOk, true, `${fileLabel}: P1-05 financialSummary.reconcileOk must be true`);
    for (const reqCheck of P1_05_REQUIRED_CHECKS) {
      assert(receipt.validatorProof.checksPassed.includes(reqCheck), `${fileLabel}: P1-05 missing required check "${reqCheck}"`);
    }
    assert(receipt.validatorProof.bankNegativeControlsRejected >= 5, `${fileLabel}: expected >=5 bank negative controls rejected`);
    assert(receipt.validatorProof.consoleProbesVerified.length >= 2, `${fileLabel}: expected >=2 verified MP console probes`);
    return;
  }

  if (receipt.scenarioId === "P2-stability-soak") {
    assert(receipt.redactionAudit.allowedOrderIds.length >= 3, `${fileLabel}: P2-stability-soak requires >= 3 allowedOrderIds`);
    assert(
      receipt.redactionAudit.allowedOrderIds.includes(receipt.orderRef.externalOrderId),
      `${fileLabel}: P2 orderRef.externalOrderId must belong to allowedOrderIds`,
    );
    assert(
      receipt.policyAssumptions.includes("cloud-bundle-lt-990KiB-headroom-ge-15KiB"),
      `${fileLabel}: P2-stability-soak must declare cloud-bundle-lt-990KiB-headroom-ge-15KiB in policyAssumptions`,
    );
    assert(receipt.financialSummary !== null, `${fileLabel}: P2-stability-soak passed receipt missing financialSummary`);
    assert(receipt.financialSummary.ledgerTotalDebitFen > 0, `${fileLabel}: P2 ledgerTotalDebitFen must be > 0`);
    assert.equal(
      receipt.financialSummary.ledgerTotalDebitFen,
      receipt.financialSummary.ledgerTotalCreditFen,
      `${fileLabel}: P2 financialSummary ledger debit != credit`,
    );
    assert.equal(receipt.financialSummary.reconcileOk, true, `${fileLabel}: P2 financialSummary.reconcileOk must be true`);
    for (const reqCheck of P2_REQUIRED_CHECKS) {
      assert(receipt.validatorProof.checksPassed.includes(reqCheck), `${fileLabel}: P2-stability-soak missing required check "${reqCheck}"`);
    }
  }
}
