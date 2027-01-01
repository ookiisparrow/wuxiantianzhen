export type ScenarioId =
  | "P0-single-order"
  | "P1-01-reassign"
  | "P1-02-rework"
  | "P1-03-cancel-restock"
  | "P1-04-return-resale"
  | "P1-05-yarn-claim"
  | "P2-stability-soak"
  | "P3-real-store-wave1";

export type FailureClass = "env_blocked" | "harness_bug" | "product_bug" | "rule_pending";

export type AcceptanceStatus = "verified" | "stale" | "blocked" | "unverified";

export const WATCHED_PACKAGES = [
  "packages/shared/src",
  "packages/cloud/src",
  "packages/workstation/src",
  "packages/admin/src",
  "packages/mp-weaver",
] as const;

export type WatchedPackage = (typeof WATCHED_PACKAGES)[number];

export const VALIDATOR_HASH_FILES = [
  "scripts/acceptance/types.ts",
  "scripts/acceptance/redaction.ts",
  "scripts/acceptance/stepContracts.ts",
  "scripts/acceptance/validators.ts",
  "scripts/acceptance/financeValidators.ts",
  "scripts/acceptance/p1ReassignValidators.ts",
  "scripts/acceptance/p1ReworkValidators.ts",
  "scripts/acceptance/p1CancelRestockValidators.ts",
  "scripts/acceptance/p1ReturnResaleValidators.ts",
  "scripts/acceptance/p1YarnClaimHelpers.ts",
  "scripts/acceptance/p1YarnClaimValidators.ts",
  "scripts/acceptance/p2StabilitySoakValidators.ts",
  "scripts/acceptance/receiptScenarioRules.ts",
  "scripts/acceptance/receipt.ts",
] as const;

export const KNOWN_SEED_FIXTURE_CARDS: Readonly<Record<string, string>> = {
  usr_w_live_01: "6214830012348821",
  usr_w_mp_02: "6214830099990002",
  usr_e2e_weaver_zj01: "6214830026901001",
};

export const TARGET_TEST_CARD_NO = "6214830099887761";
export const ADDITIONAL_TEST_CARDS = ["6214830099887762", "6214830099887763"] as const;
export const TARGET_TEST_BANK_NAME = "招商银行嘉兴分行";

export interface PreviewSpySnapshot {
  isMocked: boolean;
  callCount: number;
  successCount: number;
  failCount: number;
  calls: Array<{ current: string; urls: string[] }>;
}

export interface ModalSpySnapshot {
  isMocked: boolean;
  callCount: number;
  confirmCount: number;
  cancelCount: number;
  titles: string[];
}

export interface SimulatedBankReceiptItem {
  weaverId: string;
  payeeName: string;
  cardNoOrMask: string;
  amountFen: number;
  status: "SUCCESS" | "RETURNED";
  bankTxnNo?: string;
  returnReason?: string;
}

export interface BankReceiptReconcileOutcome {
  expectedPaidFen: number;
  expectedPaidCount: number;
  failedWeaverIds: string[];
  failReasons: Record<string, string>;
}

export interface StepRecord {
  externalOrderId: string;
  step: string;
  entryAction: string;
  expected: string;
  actual: string;
  relatedIds: string;
  evidence: string;
  verdict: "通过" | "失败" | "未验证" | "环境阻断";
}

export interface ReceiptStepEntry {
  stepId: string;
  verdict: "passed" | "failed" | "unverified" | "env_blocked";
  evidenceFiles: string[];
}

export interface ReceiptFinancialSummary {
  orderPaidFen: number;
  yarnAccrualFen: number;
  freightNetFen: number;
  craftFeeFen: number;
  settledPaidFen: number;
  returnedRetainedFen: number;
  ledgerTotalDebitFen: number;
  ledgerTotalCreditFen: number;
  reconcileOk: boolean;
}

export interface AcceptanceReceipt {
  schemaVersion: 1;
  scenarioId: ScenarioId;
  receiptKind: "milestone" | "local";
  runId: string;
  runnerVersion: string;
  outcome: "passed" | "failed";
  failureClass: FailureClass | null;
  firstBreakpoint: {
    stepId: string;
    reason: string;
    issueRef: string | null;
  } | null;
  lastPassedStep: string | null;
  recordedAtUtc: string;
  recordedAtCst: string;
  gitHead: string;
  shortCommit: string;
  watchedWorktreeClean: boolean;
  watchedTreeHash: string;
  packageTreeHashes: Record<WatchedPackage, string>;
  validatorDigest: string;
  orderRef: {
    externalOrderId: string;
    orderId: string | null;
    packageId: string | null;
    settlementBatchId: string | null;
  };
  steps: ReceiptStepEntry[];
  financialSummary: ReceiptFinancialSummary | null;
  policyAssumptions: string[];
  scopeBoundaries: string[];
  evidenceDigests: Record<string, { sha256: string; bytes: number }>;
  redactionAudit: {
    scannedFiles: number;
    piiLeakCount: 0;
    allowedOrderIds: string[];
  };
  validatorProof: {
    mode: "redacted_artifact_replay";
    checksPassed: string[];
    bankNegativeControlsRejected: number;
    consoleProbesVerified: string[];
  };
  receiptDigest: string;
}

export interface WatchedTreeState {
  gitHead: string;
  shortCommit: string;
  watchedWorktreeClean: boolean;
  dirtyRuntimeFiles: string[];
  watchedTreeHash: string;
  packageTreeHashes: Record<WatchedPackage, string>;
  validatorDigest: string;
}

export interface ScenarioSpec {
  id: ScenarioId;
  phase: 1 | 2 | 3 | 4;
  title: string;
  dependsOn: readonly ScenarioId[];
  runCommand: string;
  hasDedicatedValidator: boolean;
  policyNotes: readonly string[];
  scopeBoundaries: readonly string[];
  manualOnly?: boolean;
}

export interface ScenarioEvaluation {
  scenarioId: ScenarioId;
  phase: 1 | 2 | 3 | 4;
  title: string;
  status: AcceptanceStatus;
  source: "milestone" | "local" | "none";
  receiptCommit: string | null;
  runId: string | null;
  failureClass: FailureClass | null;
  firstBreakpoint: AcceptanceReceipt["firstBreakpoint"];
  lastPassedStep: string | null;
  changedPackages: WatchedPackage[];
  validatorChanged: boolean;
  detail: string;
  nextCommand: string;
}

export interface ProbeReport {
  ok: boolean;
  source: string;
  checkedAt: string;
  totalProbes: number;
  negativeRejected: number;
  positiveAccepted: number;
  probes: Record<string, { expected: "accepted" | "rejected"; actual: "accepted" | "rejected" }>;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
