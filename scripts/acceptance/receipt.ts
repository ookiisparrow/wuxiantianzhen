import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { PersistedDbSnapshot } from "../sim/_lib/cloudSim.ts";
import {
  assertZeroPiiLeaks,
  auditDirectoryRedaction,
  canonicalJson,
  formatCstDateTimeMs,
  isKnownRawCard,
  sha256Hex,
} from "./redaction.ts";
import { validateP1CancelRestockArtifacts } from "./p1CancelRestockValidators.ts";
import { validateP1ReturnResaleArtifacts } from "./p1ReturnResaleValidators.ts";
import { validateP1YarnClaimArtifacts } from "./p1YarnClaimValidators.ts";
import { validateP1ReassignArtifacts } from "./p1ReassignValidators.ts";
import { validateP1ReworkArtifacts } from "./p1ReworkValidators.ts";
import { SCENARIO_REGISTRY, getScenarioSpec, isScenarioId } from "./registry.ts";
import { computeCommittedWatchedTreeState, computeWatchedTreeState, diffWatchedPackages } from "./treeHash.ts";
import {
  WATCHED_PACKAGES,
  isRecord,
  type AcceptanceReceipt,
  type FailureClass,
  type ReceiptFinancialSummary,
  type ReceiptStepEntry,
  type ScenarioEvaluation,
  type ScenarioId,
  type WatchedTreeState,
} from "./types.ts";
import {
  assertCleanVerifiedMpConsole,
  assertConsistentPickupEta,
  assertExternalSignBackPropagated,
  assertRealModalSpy,
  assertRealPreviewSpyAndShots,
  assertStep10IndependentZeroSignControl,
  assertUnifiedOfferCountdown,
} from "./validators.ts";

export const MILESTONE_RECEIPTS_REL_DIR = "docs/review/acceptance-receipts";
export const LOCAL_RECEIPTS_REL_DIR = ".local-dev/acceptance-receipts";
export const LOCAL_HISTORY_REL_PATH = ".local-dev/acceptance-history.jsonl";
export const RUNNER_VERSION = "v2.2-receipt";

export function milestoneReceiptPath(repoRoot: string, scenarioId: ScenarioId): string {
  return path.join(repoRoot, MILESTONE_RECEIPTS_REL_DIR, `${scenarioId}.json`);
}

export function localReceiptPath(repoRoot: string, scenarioId: ScenarioId): string {
  return path.join(repoRoot, LOCAL_RECEIPTS_REL_DIR, `${scenarioId}.json`);
}

export function computeReceiptDigest(receiptWithoutDigest: Omit<AcceptanceReceipt, "receiptDigest">): string {
  return sha256Hex(canonicalJson(receiptWithoutDigest));
}

function readJsonObject(filePath: string): Record<string, unknown> {
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  assert(isRecord(parsed), `Expected JSON object at ${filePath}`);
  return parsed;
}

function mapStepVerdict(raw: unknown): ReceiptStepEntry["verdict"] {
  if (raw === "通过" || raw === "passed") return "passed";
  if (raw === "环境阻断" || raw === "env_blocked") return "env_blocked";
  if (raw === "失败" || raw === "failed") return "failed";
  return "unverified";
}

function parseEvidenceFiles(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  if (typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => /\.(?:png|jpg|jpeg|json|csv|log|txt)$/i.test(part));
}

function inferFailureClass(summary: Record<string, unknown>, override?: FailureClass): FailureClass {
  if (override) return override;
  const verdict = String(summary.verdict ?? "");
  const failureDetail = isRecord(summary.failureDetail) ? summary.failureDetail : {};
  const errText = String(failureDetail.error ?? "");
  if (verdict === "环境阻断" || errText.includes("ENV_BLOCKED_")) return "env_blocked";
  if (errText.includes("RULE_PENDING_")) return "rule_pending";
  if (errText.includes("HARNESS_BUG_") || errText.includes("waitForData timeout")) return "harness_bug";
  return "product_bug";
}

function assertExpectedPassedSteps(
  scenarioId: ScenarioId,
  steps: ReadonlyArray<ReceiptStepEntry>,
  evidenceDigests: Record<string, unknown>,
  label: string,
): void {
  const expectedCount = scenarioId === "P0-single-order" ? 12 : scenarioId === "P1-05-yarn-claim" ? 11 : 10;
  assert.equal(steps.length, expectedCount, `${label}: ${scenarioId} passed receipt requires ${expectedCount} steps, got ${steps.length}`);
  for (let i = 0; i < expectedCount; i++) {
    const s = steps[i]!;
    assert.equal(s.verdict, "passed", `${label}: every ${scenarioId} step must be passed (step ${i + 1})`);
    assert(s.stepId.startsWith(`${i + 1}　`), `${label}: step ${i + 1} expected prefix "${i + 1}　", got "${s.stepId}"`);
    for (const ef of s.evidenceFiles) {
      if (scenarioId === "P0-single-order" && /^(?:front|side)=/.test(ef)) continue;
      assert(Object.hasOwn(evidenceDigests, ef), `${label}: step "${s.stepId}" references "${ef}" missing from evidenceDigests`);
    }
  }
}

export function validateReceiptIntegrity(raw: unknown, fileLabel = "receipt"): AcceptanceReceipt {
  assert(isRecord(raw), `${fileLabel}: receipt must be a JSON object`);
  assert.equal(raw.schemaVersion, 1, `${fileLabel}: unsupported schemaVersion`);
  assert(typeof raw.scenarioId === "string" && isScenarioId(raw.scenarioId), `${fileLabel}: invalid scenarioId`);
  assert(raw.receiptKind === "milestone" || raw.receiptKind === "local", `${fileLabel}: invalid receiptKind`);
  assert(typeof raw.runId === "string" && raw.runId.length > 0 && !raw.runId.includes(".."), `${fileLabel}: invalid runId`);
  assert(raw.outcome === "passed" || raw.outcome === "failed", `${fileLabel}: invalid outcome`);
  assert(typeof raw.gitHead === "string" && /^[0-9a-f]{7,40}$/.test(raw.gitHead), `${fileLabel}: invalid gitHead`);
  assert(typeof raw.watchedTreeHash === "string" && /^[0-9a-f]{64}$/.test(raw.watchedTreeHash), `${fileLabel}: invalid watchedTreeHash`);
  assert(typeof raw.validatorDigest === "string" && /^[0-9a-f]{64}$/.test(raw.validatorDigest), `${fileLabel}: invalid validatorDigest`);
  assert(typeof raw.receiptDigest === "string" && /^[0-9a-f]{64}$/.test(raw.receiptDigest), `${fileLabel}: invalid receiptDigest`);
  assert(isRecord(raw.packageTreeHashes), `${fileLabel}: missing packageTreeHashes`);
  for (const pkg of WATCHED_PACKAGES) {
    assert(
      typeof raw.packageTreeHashes[pkg] === "string" && /^[0-9a-f]{64}$/.test(String(raw.packageTreeHashes[pkg])),
      `${fileLabel}: invalid packageTreeHashes[${pkg}]`,
    );
  }
  assert(isRecord(raw.orderRef) && typeof raw.orderRef.externalOrderId === "string", `${fileLabel}: invalid orderRef`);
  assert(isRecord(raw.redactionAudit) && raw.redactionAudit.piiLeakCount === 0, `${fileLabel}: redactionAudit.piiLeakCount must be 0`);
  assert(Array.isArray(raw.steps) && raw.steps.length > 0, `${fileLabel}: steps cannot be empty`);
  assert(isRecord(raw.evidenceDigests), `${fileLabel}: missing evidenceDigests`);

  const allowedOrders = Array.isArray(raw.redactionAudit.allowedOrderIds)
    ? raw.redactionAudit.allowedOrderIds.map(String)
    : [String(raw.orderRef.externalOrderId)];
  assertZeroPiiLeaks(JSON.stringify(raw), fileLabel, allowedOrders);

  const { receiptDigest, ...unsigned } = raw;
  const expectedDigest = computeReceiptDigest(unsigned as Omit<AcceptanceReceipt, "receiptDigest">);
  assert.equal(receiptDigest, expectedDigest, `${fileLabel}: receiptDigest mismatch (tampered receipt)`);

  const receipt = raw as unknown as AcceptanceReceipt;
  const spec = getScenarioSpec(receipt.scenarioId);
  if (receipt.outcome === "passed") {
    assert(
      spec.hasDedicatedValidator,
      `${fileLabel}: scenario ${receipt.scenarioId} has no dedicated domain validator and cannot hold a passed receipt`,
    );
    assert.equal(receipt.failureClass, null, `${fileLabel}: passed receipt must have failureClass=null`);
    assert.equal(receipt.firstBreakpoint, null, `${fileLabel}: passed receipt must have firstBreakpoint=null`);
    assert(Object.keys(receipt.evidenceDigests).length > 0, `${fileLabel}: passed receipt requires non-empty evidenceDigests`);
    assertExpectedPassedSteps(receipt.scenarioId, receipt.steps, receipt.evidenceDigests, fileLabel);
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
    } else if (receipt.scenarioId === "P1-01-reassign" || receipt.scenarioId === "P1-02-rework") {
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
    } else if (receipt.scenarioId === "P1-03-cancel-restock") {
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
    } else if (receipt.scenarioId === "P1-04-return-resale") {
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
    } else if (receipt.scenarioId === "P1-05-yarn-claim") {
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
      for (const reqCheck of [
        "p1_05_pre_threshold_2skeins_and_draft",
        "p1_05_three_way_claim_supplier_csv_and_receive_parity",
        "p1_05_f4_negative_floor_and_quality_refund_clawback_rejected",
        "bank_csv_controls_and_timestamps",
        "double_entry_ledger_and_partial_return",
      ]) {
        assert(receipt.validatorProof.checksPassed.includes(reqCheck), `${fileLabel}: P1-05 missing required check "${reqCheck}"`);
      }
      assert(receipt.validatorProof.bankNegativeControlsRejected >= 5, `${fileLabel}: expected >=5 bank negative controls rejected`);
      assert(receipt.validatorProof.consoleProbesVerified.length >= 2, `${fileLabel}: expected >=2 verified MP console probes`);
    }
  } else {
    assert(receipt.failureClass !== null, `${fileLabel}: failed receipt must set failureClass`);
    assert(receipt.firstBreakpoint !== null, `${fileLabel}: failed receipt must set firstBreakpoint`);
  }
  return receipt;
}

export async function verifyRunArtifacts(params: {
  scenarioId: ScenarioId;
  runDir: string;
}): Promise<{
  summary: Record<string, unknown>;
  outcome: "passed" | "failed";
  evidenceDigests: Record<string, { sha256: string; bytes: number }>;
  scannedFiles: number;
  allowedOrderIds: string[];
  financialSummary: ReceiptFinancialSummary | null;
  checksPassed: string[];
  bankNegativeControlsRejected: number;
  consoleProbesVerified: string[];
}> {
  const { scenarioId, runDir } = params;
  const summaryPath = path.join(runDir, "summary.json");
  assert(fs.existsSync(summaryPath), `Missing summary.json in ${runDir}`);
  const summary = readJsonObject(summaryPath);
  const externalOrderId = String(summary.externalOrderId ?? "");
  assert(/^\d{16,19}$/.test(externalOrderId), `Invalid externalOrderId in summary.json: "${externalOrderId}"`);
  assert(!isKnownRawCard(externalOrderId), `externalOrderId collides with known raw bank card`);
  const rawAllowed = Array.isArray(summary.allowedOrderIds) ? summary.allowedOrderIds.map(String) : [externalOrderId];
  const allowedOrderIds = [...new Set([externalOrderId, ...rawAllowed])];
  for (const oid of allowedOrderIds) {
    assert(/^\d{16,19}$/.test(oid), `Invalid allowedOrderId in summary.json: "${oid}"`);
    assert(!isKnownRawCard(oid), `allowedOrderId collides with known raw bank card`);
  }

  const redaction = auditDirectoryRedaction(runDir, allowedOrderIds);
  assert.equal(
    redaction.leaks.length,
    0,
    `PII_LEAK_IN_ARTIFACTS: ${redaction.leaks.map((l) => `${l.file}:${l.kind}(${l.sample})`).join(", ")}`,
  );

  const evidenceDigests: Record<string, { sha256: string; bytes: number }> = {};
  const rawEvidenceHashes = isRecord(summary.evidenceHashes) ? summary.evidenceHashes : null;
  const topLevelFiles = fs
    .readdirSync(runDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== "summary.json")
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  if (rawEvidenceHashes) {
    for (const fileName of topLevelFiles) {
      assert(Object.hasOwn(rawEvidenceHashes, fileName), `Missing file "${fileName}" from summary.evidenceHashes manifest`);
    }
    for (const [relFile, expectedHash] of Object.entries(rawEvidenceHashes)) {
      assert(
        relFile.length > 0 && !path.isAbsolute(relFile) && !relFile.split(/[\\/]/).includes(".."),
        `Invalid evidence artifact path: "${relFile}"`,
      );
      const fullPath = path.join(runDir, relFile);
      assert(fs.existsSync(fullPath), `Missing declared evidence artifact: ${relFile}`);
      const buf = fs.readFileSync(fullPath);
      const actualHash = sha256Hex(buf);
      assert.equal(actualHash, String(expectedHash), `Evidence SHA-256 mismatch for ${relFile}`);
      evidenceDigests[relFile] = { sha256: actualHash, bytes: buf.length };
    }
  } else {
    for (const fileName of topLevelFiles) {
      const buf = fs.readFileSync(path.join(runDir, fileName));
      evidenceDigests[fileName] = { sha256: sha256Hex(buf), bytes: buf.length };
    }
  }

  const outcome: "passed" | "failed" = summary.ok === true ? "passed" : "failed";
  const spec = getScenarioSpec(scenarioId);
  if (outcome === "passed" && !spec.hasDedicatedValidator) {
    assert.fail(
      `SCENARIO_VALIDATOR_UNIMPLEMENTED: ${scenarioId} has no dedicated domain validator; refusing to verify passing artifacts`,
    );
  }
  const checksPassed: string[] = ["redaction_zero_pii", ...(rawEvidenceHashes ? ["evidence_sha256_manifest"] : [])];
  if (outcome === "passed" && scenarioId.startsWith("P1-")) {
    assert(rawEvidenceHashes !== null && Object.keys(rawEvidenceHashes).length > 0, `Missing summary.evidenceHashes manifest for passing ${scenarioId} run`);
    const rawSteps = Array.isArray(summary.steps) ? summary.steps.filter(isRecord) : [];
    const parsedSteps: ReceiptStepEntry[] = rawSteps.map((s) => ({ stepId: String(s.step ?? "unknown"), verdict: mapStepVerdict(s.verdict), evidenceFiles: parseEvidenceFiles(s.evidence) }));
    assertExpectedPassedSteps(scenarioId, parsedSteps, evidenceDigests, "summary.json");
  }

  if (outcome === "passed" && scenarioId === "P1-01-reassign") {
    const p1Res = validateP1ReassignArtifacts({ runDir, summary });
    return {
      summary,
      outcome,
      evidenceDigests,
      scannedFiles: redaction.scannedFiles,
      allowedOrderIds,
      financialSummary: p1Res.financialSummary,
      checksPassed: [...checksPassed, ...p1Res.checksPassed],
      bankNegativeControlsRejected: p1Res.bankNegativeControlsRejected,
      consoleProbesVerified: p1Res.consoleProbesVerified,
    };
  }
  if (outcome === "passed" && scenarioId === "P1-02-rework") {
    const p102Res = validateP1ReworkArtifacts({ runDir, summary });
    return {
      summary,
      outcome,
      evidenceDigests,
      scannedFiles: redaction.scannedFiles,
      allowedOrderIds,
      financialSummary: p102Res.financialSummary,
      checksPassed: [...checksPassed, ...p102Res.checksPassed],
      bankNegativeControlsRejected: p102Res.bankNegativeControlsRejected,
      consoleProbesVerified: p102Res.consoleProbesVerified,
    };
  }
  if (outcome === "passed" && scenarioId === "P1-03-cancel-restock") {
    const p103Res = validateP1CancelRestockArtifacts({ runDir, summary });
    return {
      summary,
      outcome,
      evidenceDigests,
      scannedFiles: redaction.scannedFiles,
      allowedOrderIds,
      financialSummary: p103Res.financialSummary,
      checksPassed: [...checksPassed, ...p103Res.checksPassed],
      bankNegativeControlsRejected: p103Res.bankNegativeControlsRejected,
      consoleProbesVerified: p103Res.consoleProbesVerified,
    };
  }
  if (outcome === "passed" && scenarioId === "P1-04-return-resale") {
    const p104Res = validateP1ReturnResaleArtifacts({ runDir, summary });
    return {
      summary,
      outcome,
      evidenceDigests,
      scannedFiles: redaction.scannedFiles,
      allowedOrderIds,
      financialSummary: p104Res.financialSummary,
      checksPassed: [...checksPassed, ...p104Res.checksPassed],
      bankNegativeControlsRejected: p104Res.bankNegativeControlsRejected,
      consoleProbesVerified: p104Res.consoleProbesVerified,
    };
  }
  if (outcome === "passed" && scenarioId === "P1-05-yarn-claim") {
    const p105Res = await validateP1YarnClaimArtifacts({ runDir, summary });
    return {
      summary,
      outcome,
      evidenceDigests,
      scannedFiles: redaction.scannedFiles,
      allowedOrderIds,
      financialSummary: p105Res.financialSummary,
      checksPassed: [...checksPassed, ...p105Res.checksPassed],
      bankNegativeControlsRejected: p105Res.bankNegativeControlsRejected,
      consoleProbesVerified: p105Res.consoleProbesVerified,
    };
  }

  if (outcome === "failed" || scenarioId !== "P0-single-order") {
    return {
      summary,
      outcome,
      evidenceDigests,
      scannedFiles: redaction.scannedFiles,
      allowedOrderIds,
      financialSummary: null,
      checksPassed,
      bankNegativeControlsRejected: 0,
      consoleProbesVerified: [],
    };
  }

  const fin = await import("./financeValidators.ts");
  const chain = isRecord(summary.chain) ? summary.chain : {};
  const pkgId = String(chain.packageId ?? "");
  const orderId = String(chain.orderId ?? "");
  const targetWeaverId = String(chain.weaverId ?? "");
  const batchId = String(chain.settlementBatchId ?? "");
  const returnedWeaverId = typeof chain.returnedPayeeWeaverId === "string" ? chain.returnedPayeeWeaverId : undefined;
  const returnedRetainedFen = typeof chain.returnedPayeeRetainedFen === "number" ? chain.returnedPayeeRetainedFen : 0;
  assert(pkgId && orderId && targetWeaverId && batchId, "summary.json missing chain IDs");

  const finalDbPath = path.join(runDir, "db-snapshot-final.json");
  const step9DbPath = path.join(runDir, "db-snapshot-step09-core-fulfillment.json");
  const step10DbPath = path.join(runDir, "db-snapshot-step10-unsign-control.json");
  const redactedCsvPath = path.join(runDir, "bank-payout-redacted.csv");
  const bankControlsPath = path.join(runDir, "bank-receipt-controls.json");
  const bankReceiptPath = path.join(runDir, "bank-return-receipt-redacted.json");
  const mpConsolePath = path.join(runDir, "mp-console.log");
  for (const reqFile of [finalDbPath, step9DbPath, step10DbPath, redactedCsvPath, bankControlsPath, bankReceiptPath, mpConsolePath]) {
    assert(fs.existsSync(reqFile), `Missing required P0 artifact: ${path.basename(reqFile)}`);
  }

  const snapFinal = readJsonObject(finalDbPath) as unknown as PersistedDbSnapshot;
  const snapStep9 = readJsonObject(step9DbPath) as unknown as PersistedDbSnapshot;
  const snapStep10Ctrl = readJsonObject(step10DbPath) as unknown as PersistedDbSnapshot;
  const bankControlsDoc = readJsonObject(bankControlsPath);
  const bankReceiptDoc = readJsonObject(bankReceiptPath);

  const clockChecks = isRecord(summary.clockChecks) ? summary.clockChecks : {};
  assertUnifiedOfferCountdown(clockChecks.offerRemainMin);
  assert(
    typeof clockChecks.clockSamplingDeltaMs === "number" && clockChecks.clockSamplingDeltaMs >= 0 && clockChecks.clockSamplingDeltaMs < 5000,
    `Clock sampling delta out of bounds: ${String(clockChecks.clockSamplingDeltaMs)}`,
  );
  const boundSticker = (snapFinal.collections.bagStickers ?? []).find((b) => b.boundPackageId === pkgId);
  assert(boundSticker && typeof boundSticker.boundAt === "number", `Missing bound bagSticker for ${pkgId}`);
  assertConsistentPickupEta(clockChecks.step6EtaText, clockChecks.step8EtaText, boundSticker.boundAt);
  checksPassed.push("clock_countdown_and_eta_parity");

  const previewAudit = isRecord(summary.previewAudit) ? summary.previewAudit : {};
  const previewSpy = isRecord(previewAudit.spy) ? previewAudit.spy : {};
  const previewCalls = Array.isArray(previewSpy.calls) ? (previewSpy.calls as Array<Record<string, unknown>>) : [];
  const firstCallUrls = Array.isArray(previewCalls[0]?.urls) ? previewCalls[0].urls.map(String) : [];
  assert(firstCallUrls.length >= 2 && firstCallUrls[0] && firstCallUrls[1], "Missing preview URLs in previewAudit");
  assertRealPreviewSpyAndShots({
    spy: previewSpy,
    expectedUrls: [firstCallUrls[0], firstCallUrls[1]],
    cardShotBytes: fs.readFileSync(path.join(runDir, "08a-step05-reviewer-card.jpg")),
    frontPreviewShotBytes: fs.readFileSync(path.join(runDir, "08b-step05-preview-front.jpg")),
    sidePreviewShotBytes: fs.readFileSync(path.join(runDir, "08c-step05-preview-side.jpg")),
  });
  assertRealModalSpy(summary.modalAudit, 1);
  checksPassed.push("unmocked_preview_and_modal");

  assertStep10IndependentZeroSignControl({
    step9AuditLen: (snapStep9.collections.auditLog ?? []).length,
    finalAuditLog: snapFinal.collections.auditLog ?? [],
    unsignControlPkg: (snapStep10Ctrl.collections.orderPackages ?? []).find((p) => p._id === pkgId),
    unsignControlShip: (snapStep10Ctrl.collections.shipments ?? []).find((s) => s.packageId === pkgId),
  });
  const pkgFinal = (snapFinal.collections.orderPackages ?? []).find((p) => p._id === pkgId);
  const shipFinal = (snapFinal.collections.shipments ?? []).find((s) => s.packageId === pkgId);
  const orderFinal = (snapFinal.collections.orders ?? []).find((o) => o._id === orderId);
  assertExternalSignBackPropagated({
    pkgDoc: pkgFinal,
    shipDoc: shipFinal,
    orderDoc: orderFinal,
    auditLog: snapFinal.collections.auditLog ?? [],
    externalSignMs: Number(clockChecks.externalSignMs),
    reconcileNowMs: Number(clockChecks.reconcileNowMs),
    pkgId,
    allowedPackageStatuses: ["settled"],
  });
  checksPassed.push("step10_zero_sign_and_external_sign_back");

  const freightAudit = isRecord(summary.freightAudit) ? summary.freightAudit : {};
  fin.assertFreightReconciliationDelta({
    externalNetFreightFen: Number(freightAudit.twinNetFreightFen ?? 350),
    shipmentShippingCostFen: Number(shipFinal?.shippingCostFen ?? 0),
    ledgerEntries: snapFinal.collections.ledgerEntries ?? [],
    pkgId,
  });
  checksPassed.push("freight_three_way_reconcile");

  const batchDoc = (snapFinal.collections.settlementBatches ?? []).find((b) => b._id === batchId);
  const redactedCsvText = fs.readFileSync(redactedCsvPath, "utf8");
  fin.assertRedactedBankCsvMatchesBatch({
    redactedCsvText,
    batchDoc,
    snap: snapFinal,
    expectedBatchId: batchId,
  });
  const bankNegativeControlsRejected = fin.assertBankNegativeControlsAllRejected(bankControlsDoc);
  fin.assertRedactedBankReturnReceiptMatchesBatch({
    bankReceiptDoc,
    redactedCsvText,
    batchDoc,
    snap: snapFinal,
    expectedBatchId: batchId,
  });
  checksPassed.push("bank_csv_controls_and_timestamps");

  const finalAudit = fin.assertFinalSettlementAndLedger({
    snapFinal,
    cloudDbFile: finalDbPath,
    finalReconcileResp: summary.dailyReconcile,
    batchId,
    pkgId,
    targetWeaverId,
    ...(returnedWeaverId ? { returnedWeaverId, expectedReturnedPayableFen: returnedRetainedFen } : {}),
  });
  checksPassed.push("double_entry_ledger_and_partial_return");

  const consoleProbesVerified = Array.isArray(summary.consoleProbesVerified)
    ? summary.consoleProbesVerified.map(String).filter(Boolean)
    : [];
  assert(consoleProbesVerified.length >= 2, `Expected >=2 consoleProbesVerified, got ${consoleProbesVerified.length}`);
  assertCleanVerifiedMpConsole({
    rawResults: [fs.readFileSync(mpConsolePath, "utf8")],
    requiredProbeMarkers: consoleProbesVerified,
  });
  checksPassed.push("mp_console_verified_clean");

  assert(isRecord(orderFinal), `Target order ${orderId} missing from final DB snapshot`);
  const orderPaidFen = Number(orderFinal.totalPaidFen);
  assert(Number.isSafeInteger(orderPaidFen) && orderPaidFen > 0, `Invalid orderFinal.totalPaidFen: ${String(orderFinal.totalPaidFen)}`);
  assert.equal(
    finalAudit.derivedAmounts.shippingFeeFen,
    Number(shipFinal?.shippingCostFen),
    "Derived ledger shipping fee must match shipment.shippingCostFen",
  );
  assert.equal(
    finalAudit.derivedAmounts.shippingFeeFen,
    Number(freightAudit.ledgerShipNetFen),
    "Derived ledger shipping fee must match freightAudit.ledgerShipNetFen",
  );

  const financialSummary: ReceiptFinancialSummary = {
    orderPaidFen,
    yarnAccrualFen: finalAudit.derivedAmounts.yarnAccrualFen,
    freightNetFen: finalAudit.derivedAmounts.shippingFeeFen,
    craftFeeFen: finalAudit.derivedAmounts.craftFeeFen,
    settledPaidFen: finalAudit.derivedAmounts.settledPaidFen,
    returnedRetainedFen: finalAudit.derivedAmounts.returnedRetainedFen,
    ledgerTotalDebitFen: finalAudit.ledgerAudit.totalDebitFen,
    ledgerTotalCreditFen: finalAudit.ledgerAudit.totalCreditFen,
    reconcileOk: Boolean(finalAudit.dailyReconcile.ok),
  };

  return {
    summary,
    outcome: "passed",
    evidenceDigests,
    scannedFiles: redaction.scannedFiles,
    allowedOrderIds,
    financialSummary,
    checksPassed,
    bankNegativeControlsRejected,
    consoleProbesVerified,
  };
}

function writeJsonAtomic(targetPath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

function verifyArtifactVersionBinding(params: {
  repoRoot: string;
  summary: Record<string, unknown>;
  liveTree: WatchedTreeState;
  commitMilestone: boolean;
}): { gitHead: string; shortCommit: string } {
  const { repoRoot, summary, liveTree, commitMilestone } = params;
  const rawGitHead = typeof summary.gitHead === "string" ? summary.gitHead.trim() : "";
  assert(
    /^[0-9a-f]{7,40}$/i.test(rawGitHead),
    `ARTIFACT_MISSING_RUN_VERSION: summary.json must declare a valid gitHead (got "${rawGitHead}")`,
  );

  const runCommitTree = computeCommittedWatchedTreeState(repoRoot, rawGitHead);

  if (summary.watchedTreeHash !== undefined) {
    const runTreeHash = typeof summary.watchedTreeHash === "string" ? summary.watchedTreeHash.trim() : "";
    assert(
      /^[0-9a-f]{64}$/.test(runTreeHash),
      `ARTIFACT_INVALID_RUN_TREE_HASH: invalid summary.watchedTreeHash "${runTreeHash}"`,
    );
    if (commitMilestone) {
      assert(
        summary.watchedWorktreeClean !== false,
        "ARTIFACT_DIRTY_RUN_FOR_MILESTONE: cannot promote a run executed on a dirty watched worktree",
      );
      assert.equal(
        runTreeHash,
        runCommitTree.watchedTreeHash,
        `ARTIFACT_COMMIT_TREE_MISMATCH: summary.watchedTreeHash (${runTreeHash.slice(0, 8)}) does not match summary.gitHead ${runCommitTree.shortCommit} (${runCommitTree.watchedTreeHash.slice(0, 8)})`,
      );
    }
    assert.equal(
      runTreeHash,
      liveTree.watchedTreeHash,
      `ARTIFACT_VERSION_MISMATCH: run watchedTreeHash (${runTreeHash.slice(0, 8)}) != workspace watchedTreeHash (${liveTree.watchedTreeHash.slice(0, 8)}); re-run acceptance on current code`,
    );
  } else {
    assert.equal(
      runCommitTree.watchedTreeHash,
      liveTree.watchedTreeHash,
      `ARTIFACT_VERSION_MISMATCH: run commit ${runCommitTree.shortCommit} watchedTreeHash (${runCommitTree.watchedTreeHash.slice(0, 8)}) != workspace watchedTreeHash (${liveTree.watchedTreeHash.slice(0, 8)}); re-run acceptance on current code`,
    );
  }

  if (summary.packageTreeHashes !== undefined) {
    assert(isRecord(summary.packageTreeHashes), "ARTIFACT_INVALID_RUN_TREE_HASH: summary.packageTreeHashes must be an object");
    for (const pkg of WATCHED_PACKAGES) {
      assert.equal(
        summary.packageTreeHashes[pkg],
        liveTree.packageTreeHashes[pkg],
        `ARTIFACT_VERSION_MISMATCH: run packageTreeHashes[${pkg}] != workspace packageTreeHashes[${pkg}]`,
      );
    }
  }

  return { gitHead: runCommitTree.gitHead, shortCommit: runCommitTree.shortCommit };
}

export async function recordRunFromDirectory(params: {
  repoRoot: string;
  scenarioId: ScenarioId;
  runDir: string;
  commitMilestone?: boolean;
  failureClassOverride?: FailureClass;
  issueRef?: string | null;
}): Promise<{ receipt: AcceptanceReceipt; localPath: string; milestonePath: string | null }> {
  const { repoRoot, scenarioId, runDir, commitMilestone = false, failureClassOverride, issueRef = null } = params;
  const spec = getScenarioSpec(scenarioId);
  const treeState = computeWatchedTreeState(repoRoot);
  const verified = await verifyRunArtifacts({ scenarioId, runDir });
  const boundRunCommit = verifyArtifactVersionBinding({
    repoRoot,
    summary: verified.summary,
    liveTree: treeState,
    commitMilestone,
  });

  if (commitMilestone) {
    assert.equal(verified.outcome, "passed", "MILESTONE_REQUIRES_PASS: cannot write committed milestone receipt for a failed run");
    assert(
      treeState.watchedWorktreeClean,
      `MILESTONE_REQUIRES_CLEAN_WATCHED_TREE: uncommitted runtime changes detected (${treeState.dirtyRuntimeFiles.join(", ")})`,
    );
  }

  const nowMs = Date.now();
  const rawSteps = Array.isArray(verified.summary.steps) ? (verified.summary.steps as Array<Record<string, unknown>>) : [];
  const steps: ReceiptStepEntry[] = rawSteps.map((s) => ({
    stepId: String(s.step ?? "unknown"),
    verdict: mapStepVerdict(s.verdict),
    evidenceFiles: parseEvidenceFiles(s.evidence),
  }));
  assert(steps.length > 0, "summary.json must contain >= 1 step record");

  const chain = isRecord(verified.summary.chain) ? verified.summary.chain : {};
  const failureDetail = isRecord(verified.summary.failureDetail) ? verified.summary.failureDetail : null;
  const lastPassed = [...steps].reverse().find((s) => s.verdict === "passed")?.stepId ?? null;
  const firstFailed = steps.find((s) => s.verdict === "failed" || s.verdict === "env_blocked");

  const baseReceipt: Omit<AcceptanceReceipt, "receiptDigest" | "receiptKind"> = {
    schemaVersion: 1,
    scenarioId,
    runId: String(verified.summary.runId ?? path.basename(runDir)),
    runnerVersion: RUNNER_VERSION,
    outcome: verified.outcome,
    failureClass: verified.outcome === "failed" ? inferFailureClass(verified.summary, failureClassOverride) : null,
    firstBreakpoint:
      verified.outcome === "failed"
        ? {
            stepId: String(failureDetail?.failedStep ?? firstFailed?.stepId ?? "unknown"),
            reason: String(failureDetail?.error ?? "run failed"),
            issueRef,
          }
        : null,
    lastPassedStep: lastPassed,
    recordedAtUtc: new Date(nowMs).toISOString(),
    recordedAtCst: formatCstDateTimeMs(nowMs),
    gitHead: boundRunCommit.gitHead,
    shortCommit: boundRunCommit.shortCommit,
    watchedWorktreeClean: treeState.watchedWorktreeClean,
    watchedTreeHash: treeState.watchedTreeHash,
    packageTreeHashes: treeState.packageTreeHashes,
    validatorDigest: treeState.validatorDigest,
    orderRef: {
      externalOrderId: String(verified.summary.externalOrderId),
      orderId: typeof chain.orderId === "string" ? chain.orderId : null,
      packageId: typeof chain.packageId === "string" ? chain.packageId : null,
      settlementBatchId: typeof chain.settlementBatchId === "string" ? chain.settlementBatchId : null,
    },
    steps,
    financialSummary: verified.financialSummary,
    policyAssumptions: [...spec.policyNotes],
    scopeBoundaries: [...spec.scopeBoundaries],
    evidenceDigests: verified.evidenceDigests,
    redactionAudit: {
      scannedFiles: verified.scannedFiles,
      piiLeakCount: 0,
      allowedOrderIds: verified.allowedOrderIds,
    },
    validatorProof: {
      mode: "redacted_artifact_replay",
      checksPassed: [...verified.checksPassed, "artifact_version_bound"],
      bankNegativeControlsRejected: verified.bankNegativeControlsRejected,
      consoleProbesVerified: verified.consoleProbesVerified,
    },
  };

  const buildSigned = (kind: "local" | "milestone"): AcceptanceReceipt => {
    const unsigned = { ...baseReceipt, receiptKind: kind };
    const signed: AcceptanceReceipt = { ...unsigned, receiptDigest: computeReceiptDigest(unsigned) };
    return validateReceiptIntegrity(signed, `${scenarioId}:${kind}`);
  };

  const localReceipt = buildSigned("local");
  const localOut = localReceiptPath(repoRoot, scenarioId);
  writeJsonAtomic(localOut, localReceipt);

  const histPath = path.join(repoRoot, LOCAL_HISTORY_REL_PATH);
  fs.mkdirSync(path.dirname(histPath), { recursive: true });
  fs.appendFileSync(
    histPath,
    `${JSON.stringify({
      recordedAtUtc: localReceipt.recordedAtUtc,
      scenarioId,
      runId: localReceipt.runId,
      outcome: localReceipt.outcome,
      shortCommit: localReceipt.shortCommit,
      failureClass: localReceipt.failureClass,
      lastPassedStep: localReceipt.lastPassedStep,
      receiptDigest: localReceipt.receiptDigest,
    })}\n`,
    "utf8",
  );

  let milestoneOut: string | null = null;
  let returnedReceipt = localReceipt;
  if (commitMilestone) {
    const milestoneReceipt = buildSigned("milestone");
    milestoneOut = milestoneReceiptPath(repoRoot, scenarioId);
    writeJsonAtomic(milestoneOut, milestoneReceipt);
    returnedReceipt = milestoneReceipt;
  }

  return { receipt: returnedReceipt, localPath: localOut, milestonePath: milestoneOut };
}

function loadReceiptSafe(filePath: string): { exists: false } | { exists: true; ok: true; receipt: AcceptanceReceipt } | { exists: true; ok: false; error: string } {
  if (!fs.existsSync(filePath)) return { exists: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const receipt = validateReceiptIntegrity(parsed, path.basename(filePath));
    return { exists: true, ok: true, receipt };
  } catch (err) {
    return { exists: true, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function evaluateScenarioStatus(
  repoRoot: string,
  scenarioId: ScenarioId,
  liveState: WatchedTreeState,
): ScenarioEvaluation {
  const spec = getScenarioSpec(scenarioId);
  const milestoneLoaded = loadReceiptSafe(milestoneReceiptPath(repoRoot, scenarioId));
  const localLoaded = loadReceiptSafe(localReceiptPath(repoRoot, scenarioId));

  if (milestoneLoaded.exists && !milestoneLoaded.ok) {
    return {
      scenarioId,
      phase: spec.phase,
      title: spec.title,
      status: "blocked",
      source: "milestone",
      receiptCommit: null,
      runId: null,
      failureClass: "harness_bug",
      firstBreakpoint: { stepId: "receipt_integrity", reason: milestoneLoaded.error, issueRef: null },
      lastPassedStep: null,
      changedPackages: [],
      validatorChanged: false,
      detail: `receipt_integrity_failed: ${milestoneLoaded.error}`,
      nextCommand: spec.runCommand,
    };
  }
  if (localLoaded.exists && !localLoaded.ok) {
    return {
      scenarioId,
      phase: spec.phase,
      title: spec.title,
      status: "blocked",
      source: "local",
      receiptCommit: null,
      runId: null,
      failureClass: "harness_bug",
      firstBreakpoint: { stepId: "receipt_integrity", reason: localLoaded.error, issueRef: null },
      lastPassedStep: null,
      changedPackages: [],
      validatorChanged: false,
      detail: `local_receipt_integrity_failed: ${localLoaded.error}`,
      nextCommand: spec.runCommand,
    };
  }

  const mRec = milestoneLoaded.exists && milestoneLoaded.ok ? milestoneLoaded.receipt : null;
  const lRec = localLoaded.exists && localLoaded.ok ? localLoaded.receipt : null;

  let active: AcceptanceReceipt | null = null;
  let source: "milestone" | "local" | "none" = "none";
  if (lRec && (!mRec || Date.parse(lRec.recordedAtUtc) > Date.parse(mRec.recordedAtUtc) || (lRec.watchedTreeHash === liveState.watchedTreeHash && mRec.watchedTreeHash !== liveState.watchedTreeHash))) {
    active = lRec;
    source = "local";
  } else if (mRec) {
    active = mRec;
    source = "milestone";
  }

  if (!active) {
    const policyTag = spec.policyNotes.length > 0 ? ` (${spec.policyNotes.join("; ")})` : "";
    const validatorTag = !spec.manualOnly && !spec.hasDedicatedValidator ? " [validator=pending]" : "";
    return {
      scenarioId,
      phase: spec.phase,
      title: spec.title,
      status: "unverified",
      source: "none",
      receiptCommit: null,
      runId: null,
      failureClass: null,
      firstBreakpoint: null,
      lastPassedStep: null,
      changedPackages: [],
      validatorChanged: false,
      detail: spec.manualOnly ? `manual-watch phase${policyTag}` : `waiting for first run${policyTag}${validatorTag}`,
      nextCommand: spec.runCommand,
    };
  }

  const changedPackages = diffWatchedPackages(active.packageTreeHashes, liveState.packageTreeHashes);
  const validatorChanged = active.validatorDigest !== liveState.validatorDigest;
  const treeMatches = active.watchedTreeHash === liveState.watchedTreeHash;

  if (active.outcome === "failed") {
    if (treeMatches) {
      return {
        scenarioId,
        phase: spec.phase,
        title: spec.title,
        status: "blocked",
        source,
        receiptCommit: active.shortCommit,
        runId: active.runId,
        failureClass: active.failureClass,
        firstBreakpoint: active.firstBreakpoint,
        lastPassedStep: active.lastPassedStep,
        changedPackages: [],
        validatorChanged,
        detail: `[${String(active.failureClass)}] breakpoint=${String(active.firstBreakpoint?.stepId)} lastPassed=${String(active.lastPassedStep ?? "none")}`,
        nextCommand: spec.runCommand,
      };
    }
    return {
      scenarioId,
      phase: spec.phase,
      title: spec.title,
      status: "stale",
      source,
      receiptCommit: active.shortCommit,
      runId: active.runId,
      failureClass: active.failureClass,
      firstBreakpoint: active.firstBreakpoint,
      lastPassedStep: active.lastPassedStep,
      changedPackages,
      validatorChanged,
      detail: `code_changed_since_blocker (${changedPackages.join(", ")})`,
      nextCommand: spec.runCommand,
    };
  }

  if (treeMatches && !validatorChanged) {
    if (source === "milestone") {
      const finSummary = active.financialSummary
        ? `, debit=credit=${active.financialSummary.ledgerTotalDebitFen}f`
        : "";
      return {
        scenarioId,
        phase: spec.phase,
        title: spec.title,
        status: "verified",
        source,
        receiptCommit: active.shortCommit,
        runId: active.runId,
        failureClass: null,
        firstBreakpoint: null,
        lastPassedStep: active.lastPassedStep,
        changedPackages: [],
        validatorChanged: false,
        detail: `${active.steps.length}/${active.steps.length} steps passed (run=${active.runId}${finSummary})`,
        nextCommand: spec.runCommand,
      };
    }
    if (liveState.watchedWorktreeClean) {
      return {
        scenarioId,
        phase: spec.phase,
        title: spec.title,
        status: "verified",
        source,
        receiptCommit: active.shortCommit,
        runId: active.runId,
        failureClass: null,
        firstBreakpoint: null,
        lastPassedStep: active.lastPassedStep,
        changedPackages: [],
        validatorChanged: false,
        detail: `local_only pass (run=${active.runId}); promote with --commit`,
        nextCommand: `./scripts/with-node.sh npm run acceptance:record -- --scenario ${scenarioId} --run-dir .verify-artifacts/${active.runId} --commit`,
      };
    }
    return {
      scenarioId,
      phase: spec.phase,
      title: spec.title,
      status: "stale",
      source,
      receiptCommit: active.shortCommit,
      runId: active.runId,
      failureClass: null,
      firstBreakpoint: null,
      lastPassedStep: active.lastPassedStep,
      changedPackages: [],
      validatorChanged: false,
      detail: `dirty_watched_worktree (${liveState.dirtyRuntimeFiles.join(", ")})`,
      nextCommand: spec.runCommand,
    };
  }

  const reasons: string[] = [];
  if (changedPackages.length > 0) reasons.push(`changed: ${changedPackages.join(", ")}`);
  if (validatorChanged) reasons.push("validators_changed");
  return {
    scenarioId,
    phase: spec.phase,
    title: spec.title,
    status: "stale",
    source,
    receiptCommit: active.shortCommit,
    runId: active.runId,
    failureClass: null,
    firstBreakpoint: null,
    lastPassedStep: active.lastPassedStep,
    changedPackages,
    validatorChanged,
    detail: reasons.join("; "),
    nextCommand: spec.runCommand,
  };
}

export function evaluateAllScenarios(repoRoot: string): {
  liveState: WatchedTreeState;
  scenarios: ScenarioEvaluation[];
  nextAction: { scenarioId: ScenarioId; reason: string; command: string };
} {
  const liveState = computeWatchedTreeState(repoRoot);
  const scenarios = SCENARIO_REGISTRY.map((spec) => evaluateScenarioStatus(repoRoot, spec.id, liveState));

  const p0 = scenarios[0];
  assert(p0, "SCENARIO_REGISTRY must not be empty");
  let nextAction = { scenarioId: p0.scenarioId, reason: p0.detail, command: p0.nextCommand };

  const blocked = scenarios.find((s) => s.status === "blocked");
  const staleP0 = p0.status === "stale" || p0.status === "unverified" ? p0 : null;
  const staleOther = scenarios.find((s) => s.status === "stale");
  const firstUnverified = scenarios.find((s) => s.status === "unverified");

  if (blocked) {
    nextAction = { scenarioId: blocked.scenarioId, reason: blocked.detail, command: blocked.nextCommand };
  } else if (staleP0) {
    nextAction = { scenarioId: staleP0.scenarioId, reason: staleP0.detail, command: staleP0.nextCommand };
  } else if (staleOther) {
    nextAction = { scenarioId: staleOther.scenarioId, reason: staleOther.detail, command: staleOther.nextCommand };
  } else if (firstUnverified) {
    nextAction = { scenarioId: firstUnverified.scenarioId, reason: firstUnverified.detail, command: firstUnverified.nextCommand };
  }

  return { liveState, scenarios, nextAction };
}

export function verifyCommittedReceipts(repoRoot: string): { checked: number; receipts: AcceptanceReceipt[] } {
  const dir = path.join(repoRoot, MILESTONE_RECEIPTS_REL_DIR);
  if (!fs.existsSync(dir)) return { checked: 0, receipts: [] };
  const receipts: AcceptanceReceipt[] = [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  for (const f of files) {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as unknown;
    const valid = validateReceiptIntegrity(parsed, path.join(MILESTONE_RECEIPTS_REL_DIR, f));
    assert.equal(`${valid.scenarioId}.json`, f, `Committed receipt filename ${f} must match scenarioId ${valid.scenarioId}`);
    assert.equal(valid.receiptKind, "milestone", `Committed receipt ${f} must have receiptKind="milestone"`);
    assert.equal(valid.outcome, "passed", `Committed receipt ${f} must have outcome="passed"`);
    receipts.push(valid);
  }
  return { checked: receipts.length, receipts };
}
