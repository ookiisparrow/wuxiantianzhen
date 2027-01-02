import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isRecord, type ReceiptStepEntry, type ScenarioId } from "./types.ts";

export interface ScenarioEvidenceContract {
  readonly stepCount: number;
  readonly requiredStepEvidence: ReadonlyArray<ReadonlyArray<string>>;
  readonly requiredBundleFiles: ReadonlyArray<string>;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IMAGE_ARTIFACT_RE = /\.(?:png|jpg|jpeg)$/i;
const MIN_IMAGE_BYTES = 256;

const BASE_LOG_BUNDLE_FILES = [
  "00-doctor.json",
  "cloud.log",
  "twin-chaos-state-final.json",
  "twin.log",
  "webhook-alerts.json",
  "workstation.log",
] as const;

export const SCENARIO_EVIDENCE_CONTRACTS: Readonly<Partial<Record<ScenarioId, ScenarioEvidenceContract>>> = Object.freeze({
  "P0-single-order": {
    stepCount: 12,
    requiredStepEvidence: [
      ["01-doudian-order.png", "02a-admin-online.png", "02b-step01-admin-synced.png"],
      ["03-step02-workbench-offer.jpg"],
      ["04-step03-offer-detail.jpg", "05-step03-work-making.jpg", "06-step03-pattern-last.jpg"],
      ["07-step04-photos-submitted.jpg"],
      [
        "08a-step05-reviewer-card.jpg",
        "08b-step05-preview-front.jpg",
        "08c-step05-preview-side.jpg",
        "08c2-step05-preview-closed-natural.jpg",
        "08d-step05-reviewer-queue-cleared.jpg",
        "08e-step05-reviewer-exit-modal.jpg",
        "09-step05-work-awaiting-seal.jpg",
      ],
      ["10a-step06-bag-seal-form.jpg", "10b-step06-douyin-wait.jpg", "11-step06-admin-ready-to-ship.png"],
      ["12-step07-admin-dispatched.png"],
      ["13-step08-waybill-verified.jpg"],
      ["14-step09-admin-pickup-reconciled.png", "db-snapshot-step09-core-fulfillment.json"],
      ["step10-unsign-control.json", "db-snapshot-step10-unsign-control.json", "15-step10-admin-signed.png", "16-step10-mp-card-bound.jpg"],
      ["17-step11-mp-payable-28.jpg"],
      [
        "bank-payout-redacted.csv",
        "bank-return-receipt-redacted.json",
        "bank-receipt-controls.json",
        "18-step12-admin-settle-modal.png",
        "19-step12-admin-settled.png",
        "20-step12-mp-paid-zero.jpg",
        "db-snapshot-final.json",
        "mp-console.log",
      ],
    ],
    requiredBundleFiles: [...BASE_LOG_BUNDLE_FILES],
  },
  "P1-01-reassign": {
    stepCount: 10,
    requiredStepEvidence: [
      ["02b-step01-timeout-synced.png", "03-timeout-takeover-offer.jpg"],
      ["02d-step01-control-synced.png", "04-control-offer.jpg"],
      ["05a-reject-offer-detail.jpg", "05b-reject-takeover-offer.jpg"],
      ["07-step04-photos-submitted.jpg"],
      ["08a-step05-reviewer-card.jpg", "08b-step05-preview-front.jpg", "08c-step05-preview-side.jpg", "08e-step05-reviewer-exit-modal.jpg"],
      ["11-step06-admin-ready-to-ship.png", "12-step07-admin-dispatched.png"],
      ["13-step08-waybill-verified.jpg", "14-step09-admin-pickup-reconciled.png"],
      ["db-snapshot-step10-unsign-control.json", "15-step10-admin-signed.png", "16-step10-mp-card-bound.jpg"],
      [],
      [
        "bank-payout-redacted.csv",
        "bank-return-receipt-redacted.json",
        "bank-receipt-controls.json",
        "18-step12-admin-settle-modal.png",
        "19-step12-admin-settled.png",
        "20-step12-mp-paid-zero.jpg",
        "db-snapshot-final.json",
        "mp-console.log",
      ],
    ],
    requiredBundleFiles: [
      ...BASE_LOG_BUNDLE_FILES,
      "01-doudian-order.png",
      "02a-admin-online.png",
      "02c-step01-reject-synced.png",
      "08c2-step05-preview-closed-natural.jpg",
    ],
  },
  "P1-02-rework": {
    stepCount: 10,
    requiredStepEvidence: [
      ["02b-step01-synced-control.png", "02c-step01-synced-rework.png", "02d-step01-synced-dup.png", "03-step01-accepted.jpg"],
      ["04a-step02-dup-manual-check-submit.jpg", "04b-step02-dup-manual-check-work.jpg"],
      ["08a-step03-reviewer-card.jpg", "08b-step03-preview-front.jpg", "08c-step03-preview-side.jpg", "08d-step03-reviewer-reject-tags.jpg", "08e-step03-reviewer-exit-modal.jpg"],
      ["09a-step04-admin-dup-card.png", "09b-step04-admin-dup-retaken.png", "09c-step04-rework-banner.jpg", "09d-step04-dup-rework-banner.jpg"],
      ["10-step05-reviewer-reapprove-exit.jpg"],
      ["db-snapshot-step06-post-ship-todos.json", "11-step06-admin-ready-to-ship.png", "12-step06-admin-dispatched.png"],
      ["13-step07-waybill-verified.jpg", "14-step07-admin-pickup-reconciled.png"],
      ["db-snapshot-step10-unsign-control.json", "15-step08-admin-signed.png", "16-step08-mp-card-bound.jpg"],
      ["db-snapshot-step09-d7-accrued.json"],
      [
        "bank-payout-redacted.csv",
        "bank-return-receipt-redacted.json",
        "bank-receipt-controls.json",
        "18-step10-admin-settle-modal.png",
        "19-step10-admin-settled.png",
        "20-step10-mp-paid-zero.jpg",
        "db-snapshot-final.json",
        "mp-console.log",
      ],
    ],
    requiredBundleFiles: [
      ...BASE_LOG_BUNDLE_FILES,
      "01-doudian-order.png",
      "02a-admin-online.png",
      "08c2-step03-preview-closed.jpg",
    ],
  },
  "P1-03-cancel-restock": {
    stepCount: 10,
    requiredStepEvidence: [
      ["02b-step01-synced-control.png", "02c-step01-synced-pre-cancel.png", "02d-step01-synced-post-intercept.png", "03-step01-accepted.jpg"],
      [],
      ["08a-step03-reviewer-card.jpg", "08b-step03-preview-front.jpg", "08c-step03-preview-side.jpg", "08e-step03-reviewer-exit-modal.jpg"],
      ["11-step04-admin-ready-to-ship.png", "12-step04-admin-dispatched.png"],
      ["13-step05-waybill-verified.jpg", "13b-step05-pre-cancel-freight.png", "db-snapshot-step07-pre-cancel-freight.json"],
      ["14a-step06-pre-cancel-reconciled.png", "14b-step06-pre-cancel-work-cleared.jpg"],
      ["db-snapshot-step08-in-transit-intercept.json", "15a-step07-admin-aftersale-track.png", "15b-step07-admin-intercept-resolved.png"],
      ["db-snapshot-step10-unsign-control.json", "16a-step08-admin-signed.png", "16b-step08-mp-card-bound.jpg"],
      [],
      [
        "bank-payout-redacted.csv",
        "bank-return-receipt-redacted.json",
        "bank-receipt-controls.json",
        "18-step10-admin-settle-modal.png",
        "19-step10-admin-settled.png",
        "20-step10-mp-paid-zero.jpg",
        "db-snapshot-final.json",
        "mp-console.log",
      ],
    ],
    requiredBundleFiles: [
      ...BASE_LOG_BUNDLE_FILES,
      "01-doudian-order.png",
      "02a-admin-online.png",
      "08c2-step03-preview-closed.jpg",
    ],
  },
  "P1-04-return-resale": {
    stepCount: 10,
    requiredStepEvidence: [
      ["02b-step01-synced-control.png", "02c-step01-synced-return.png", "03-step01-accepted.jpg"],
      [],
      ["08a-step03-reviewer-card.jpg", "08b-step03-preview-front.jpg", "08c-step03-preview-side.jpg", "08e-step03-reviewer-exit-modal.jpg"],
      ["11-step04-admin-ready-to-ship.png", "12-step04-admin-dispatched.png"],
      ["13-step05-waybill-verified.jpg", "13b-step05-pickup-reconciled.png"],
      ["db-snapshot-step06-unsign-control.json", "14a-step06-admin-signed.png", "14b-step06-mp-card-bound.jpg"],
      ["15a-step07-admin-return-track.png", "db-snapshot-step07-signed-return-pending.json"],
      ["15b-step08-admin-return-station.png", "16a-step08-mp-advance-14.jpg", "db-snapshot-step08-return-at-station.json"],
      ["17a-step09-resale-order-synced.png", "17c-step09-admin-resale-settled.png", "17b-step09-mp-resale-28.jpg"],
      [
        "bank-payout-redacted.csv",
        "bank-return-receipt-redacted.json",
        "bank-receipt-controls.json",
        "18-step10-admin-settle-modal.png",
        "19-step10-admin-settled.png",
        "20-step10-mp-paid-zero.jpg",
        "db-snapshot-final.json",
        "mp-console.log",
      ],
    ],
    requiredBundleFiles: [
      ...BASE_LOG_BUNDLE_FILES,
      "01-doudian-order.png",
      "02a-admin-online.png",
      "08c2-step03-preview-closed.jpg",
    ],
  },
  "P1-05-yarn-claim": {
    stepCount: 11,
    requiredStepEvidence: [
      ["02b-step01-synced-control.png", "02c-step01-synced-claim-orders.png", "03-step01-accepted.jpg"],
      [],
      ["08a-step03-reviewer-card.jpg", "08b-step03-preview-front.jpg", "08c-step03-preview-side.jpg", "08e-step03-reviewer-exit-modal.jpg"],
      ["11-step04-admin-ready-2.png", "12-step04-admin-dispatched-2.png", "13-step04-waybill-verified.jpg"],
      ["14a-step05-mp-draft-2skeins.jpg", "db-snapshot-step05-pre-threshold-2skeins.json"],
      ["14b-step06-admin-ready-1.png", "14c-step06-admin-dispatched-1.png", "15a-step06-mp-confirm-claim.jpg", "15b-step06-mp-claim-confirmed.jpg", "db-snapshot-step06-yarn-claimed-confirmed.json"],
      ["16a-step07-admin-yarn-exported.png", "supplier-yarn-batch-redacted.csv", "db-snapshot-step07-supplier-batch-dispatched.json"],
      ["16b-step08-mp-in-transit.jpg", "16c-step08-mp-received.jpg", "db-snapshot-step08-yarn-received.json"],
      ["db-snapshot-step09-unsign-control.json", "17a-step09-admin-signed.png", "17b-step09-mp-card-bound.jpg"],
      ["17c-step10-mp-claim-payable-112.jpg", "f4-negative-yarn-controls.json", "db-snapshot-step10-d7-accrued.json"],
      [
        "bank-payout-redacted.csv",
        "bank-return-receipt-redacted.json",
        "bank-receipt-controls.json",
        "18-step11-admin-settle-modal.png",
        "19-step11-admin-settled.png",
        "20-step11-mp-paid-zero.jpg",
        "db-snapshot-final.json",
        "mp-console.log",
      ],
    ],
    requiredBundleFiles: [
      ...BASE_LOG_BUNDLE_FILES,
      "01-doudian-order.png",
      "02a-admin-online.png",
      "08c2-step03-preview-closed.jpg",
      "14b0-step06-reviewer-wave2-exit-modal.jpg",
    ],
  },
  "P2-stability-soak": {
    stepCount: 6,
    requiredStepEvidence: [
      ["01-fuzz-500.json", "01-fuzz-500.tap.log"],
      ["02-soak-72h.json"],
      ["03-plan-b-30day.json", "plan-b-30day-persisted-db.json"],
      ["04-wal-crash-recovery.json", "db-snapshot-step04-pre-recovery.json", "db-snapshot-final.json"],
      ["05-ledger-stock-invariants.json"],
      ["06-formal-and-cloud-bundle.json", "06-formal-tlc.log"],
    ],
    requiredBundleFiles: [...BASE_LOG_BUNDLE_FILES],
  },
});

export function getScenarioEvidenceContract(scenarioId: ScenarioId): ScenarioEvidenceContract | null {
  return SCENARIO_EVIDENCE_CONTRACTS[scenarioId] ?? null;
}

export function isImageArtifactName(fileName: string): boolean {
  return IMAGE_ARTIFACT_RE.test(fileName);
}

export function assertValidImageMagicBytes(buf: Buffer, label: string): void {
  assert(
    Buffer.isBuffer(buf) && buf.length >= MIN_IMAGE_BYTES,
    `${label}: image artifact too small or unreadable (${Buffer.isBuffer(buf) ? buf.length : 0} bytes)`,
  );
  const isPng = buf.subarray(0, 8).equals(PNG_MAGIC);
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  assert(isPng || isJpeg, `${label}: image artifact must carry valid PNG or JPEG header`);
}

export function assertScenarioStepAndBundleEvidence(params: {
  scenarioId: ScenarioId;
  steps: ReadonlyArray<ReceiptStepEntry>;
  evidenceDigests: Record<string, unknown>;
  label: string;
  runDir?: string;
  rawSummary?: Record<string, unknown>;
}): void {
  const { scenarioId, steps, evidenceDigests, label, runDir, rawSummary } = params;
  const contract = getScenarioEvidenceContract(scenarioId);
  assert(contract !== null, `${label}: missing step evidence contract for validated scenario ${scenarioId}`);
  assert.equal(
    steps.length,
    contract.stepCount,
    `${label}: ${scenarioId} passed receipt requires ${contract.stepCount} steps, got ${steps.length}`,
  );

  const requiredImageFiles = new Set<string>();
  for (let i = 0; i < contract.stepCount; i++) {
    const s = steps[i]!;
    assert.equal(s.verdict, "passed", `${label}: every ${scenarioId} step must be passed (step ${i + 1})`);
    assert(s.stepId.startsWith(`${i + 1}　`), `${label}: step ${i + 1} expected prefix "${i + 1}　", got "${s.stepId}"`);
    for (const ef of s.evidenceFiles) {
      if (scenarioId === "P0-single-order" && /^(?:front|side)=/.test(ef)) continue;
      assert(Object.hasOwn(evidenceDigests, ef), `${label}: step "${s.stepId}" references "${ef}" missing from evidenceDigests`);
    }
    for (const reqFile of contract.requiredStepEvidence[i] ?? []) {
      assert(
        s.evidenceFiles.includes(reqFile),
        `${label}: step "${s.stepId}" missing required evidence file "${reqFile}"`,
      );
      assert(
        Object.hasOwn(evidenceDigests, reqFile),
        `${label}: required evidence "${reqFile}" for step "${s.stepId}" missing from evidenceDigests`,
      );
      if (isImageArtifactName(reqFile)) requiredImageFiles.add(reqFile);
    }
  }

  for (const reqBundle of contract.requiredBundleFiles) {
    assert(
      Object.hasOwn(evidenceDigests, reqBundle),
      `${label}: ${scenarioId} missing required bundle artifact "${reqBundle}" in evidenceDigests`,
    );
    if (isImageArtifactName(reqBundle)) requiredImageFiles.add(reqBundle);
  }

  if (runDir && rawSummary) {
    assert(
      Array.isArray(rawSummary.screenshots),
      `${label}: passing ${scenarioId} summary.json must declare screenshots array`,
    );
    const shotSet = new Set(rawSummary.screenshots.map(String).filter(Boolean));
    for (const shot of shotSet) {
      assert(
        Object.hasOwn(evidenceDigests, shot),
        `${label}: summary.screenshots entry "${shot}" missing from evidenceDigests`,
      );
    }
    for (const reqImg of requiredImageFiles) {
      assert(
        shotSet.has(reqImg),
        `${label}: required screenshot "${reqImg}" missing from summary.screenshots`,
      );
    }
    for (const relFile of Object.keys(evidenceDigests)) {
      if (!isImageArtifactName(relFile)) continue;
      const fullPath = path.join(runDir, relFile);
      assert(fs.existsSync(fullPath), `${label}: missing image artifact "${relFile}"`);
      assertValidImageMagicBytes(fs.readFileSync(fullPath), `${label}:${relFile}`);
    }
  }
}

export const PRIMARY_BRANCH_BY_SCENARIO: Readonly<Partial<Record<ScenarioId, string>>> = Object.freeze({
  "P1-01-reassign": "control",
  "P1-02-rework": "control",
  "P1-03-cancel-restock": "control",
  "P1-04-return-resale": "control",
  "P1-05-yarn-claim": "control",
  "P2-stability-soak": "walCrashBranch",
});

const REQUIRED_BRANCH_KEYS_BY_SCENARIO: Readonly<Partial<Record<ScenarioId, readonly string[]>>> = Object.freeze({
  "P1-01-reassign": ["control", "rejectBranch", "timeoutBranch"],
  "P1-02-rework": ["control", "rejectReworkBranch", "duplicatePhotoBranch"],
  "P1-03-cancel-restock": ["control", "prePickupCancelBranch", "postPickupInterceptBranch"],
  "P1-04-return-resale": ["control", "returnResaleBranch"],
  "P1-05-yarn-claim": ["control", "claimBatchA", "claimBatchB"],
  "P2-stability-soak": ["walCrashBranch", "dupCallbackBranch", "concurrentSettleBranch"],
});

export const PERSISTED_DB_PROVENANCE_ARTIFACTS_BY_SCENARIO: Readonly<Partial<Record<ScenarioId, readonly string[]>>> = Object.freeze({
  "P2-stability-soak": ["03-plan-b-30day.json", "plan-b-30day-persisted-db.json"],
});

interface BranchOwnershipTuple {
  label: string;
  orderId: string;
  packageId: string;
  externalOrderId: string;
  fulfillWeaverId: string;
}

function readJsonObjectStrict(filePath: string): Record<string, unknown> {
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  assert(isRecord(parsed), `Expected JSON object at ${filePath}`);
  return parsed;
}

function requireExactNonEmptyString(value: unknown, label: string): string {
  assert(typeof value === "string", `${label} must be a non-empty string`);
  const trimmed = value.trim();
  assert(trimmed.length > 0 && trimmed === value, `${label} must be a non-empty trimmed string`);
  return value;
}

function normalizeExactStringSet(raw: unknown, label: string): string[] {
  assert(Array.isArray(raw) && raw.length > 0, `${label} must be a non-empty string array`);
  return [...new Set(raw.map((item, idx) => requireExactNonEmptyString(item, `${label}[${idx}]`)))].sort((a, b) =>
    a.localeCompare(b),
  );
}

function assertHexGitHeadPrefix(actual: unknown, expected: string, label: string): void {
  const act = typeof actual === "string" ? actual.trim().toLowerCase() : "";
  const exp = expected.trim().toLowerCase();
  assert(/^[0-9a-f]{7,40}$/.test(act), `${label}: invalid gitHead "${act}"`);
  assert(
    act.startsWith(exp) || exp.startsWith(act),
    `${label}: gitHead "${act}" does not match summary.gitHead "${exp}"`,
  );
}

function extractBranchOwnershipTuples(scenarioId: ScenarioId, summary: Record<string, unknown>): BranchOwnershipTuple[] {
  const primaryBranchKey = Object.hasOwn(PRIMARY_BRANCH_BY_SCENARIO, scenarioId)
    ? PRIMARY_BRANCH_BY_SCENARIO[scenarioId]
    : undefined;
  if (primaryBranchKey !== undefined) {
    assert(isRecord(summary.branches), `${scenarioId}: summary.json missing branches object`);
    const out: BranchOwnershipTuple[] = [];
    let primaryTuple: BranchOwnershipTuple | null = null;
    for (const [label, raw] of Object.entries(summary.branches)) {
      assert(isRecord(raw), `${scenarioId}: summary.branches.${label} must be an object`);
      const orderId = requireExactNonEmptyString(raw.orderId, `${scenarioId}: summary.branches.${label}.orderId`);
      const packageId = requireExactNonEmptyString(raw.packageId, `${scenarioId}: summary.branches.${label}.packageId`);
      const externalOrderId = requireExactNonEmptyString(
        raw.externalOrderId,
        `${scenarioId}: summary.branches.${label}.externalOrderId`,
      );
      const fulfillWeaverId = requireExactNonEmptyString(
        raw.fulfillWeaverId,
        `${scenarioId}: summary.branches.${label}.fulfillWeaverId`,
      );
      const tuple: BranchOwnershipTuple = { label, orderId, packageId, externalOrderId, fulfillWeaverId };
      if (label === primaryBranchKey) primaryTuple = tuple;
      out.push(tuple);
    }
    assert(out.length > 0, `${scenarioId}: summary.branches cannot be empty`);
    assert(
      primaryTuple !== null,
      `${scenarioId}: summary.branches missing required primary branch "${primaryBranchKey}"`,
    );
    const requiredBranchKeys = REQUIRED_BRANCH_KEYS_BY_SCENARIO[scenarioId];
    assert(requiredBranchKeys !== undefined, `${scenarioId}: missing required branch key contract`);
    assert.deepEqual(
      Object.keys(summary.branches).sort((a, b) => a.localeCompare(b)),
      [...requiredBranchKeys].sort((a, b) => a.localeCompare(b)),
      `${scenarioId}: summary.branches keys must exactly match [${requiredBranchKeys.join(", ")}]`,
    );
    const seenOrders = new Set<string>();
    const seenPackages = new Set<string>();
    const seenExternalOrders = new Set<string>();
    for (const tuple of out) {
      assert(!seenOrders.has(tuple.orderId), `${scenarioId}: duplicate orderId "${tuple.orderId}" across summary.branches`);
      assert(!seenPackages.has(tuple.packageId), `${scenarioId}: duplicate packageId "${tuple.packageId}" across summary.branches`);
      assert(
        !seenExternalOrders.has(tuple.externalOrderId),
        `${scenarioId}: duplicate externalOrderId "${tuple.externalOrderId}" across summary.branches`,
      );
      seenOrders.add(tuple.orderId);
      seenPackages.add(tuple.packageId);
      seenExternalOrders.add(tuple.externalOrderId);
    }

    const chain = isRecord(summary.chain) ? summary.chain : null;
    assert(chain, `${scenarioId}: summary.json missing chain object`);
    assert.equal(
      summary.externalOrderId,
      primaryTuple.externalOrderId,
      `${scenarioId}: summary.externalOrderId must equal summary.branches.${primaryBranchKey}.externalOrderId`,
    );
    assert.equal(
      chain.orderId,
      primaryTuple.orderId,
      `${scenarioId}: summary.chain.orderId must equal summary.branches.${primaryBranchKey}.orderId`,
    );
    assert.equal(
      chain.packageId,
      primaryTuple.packageId,
      `${scenarioId}: summary.chain.packageId must equal summary.branches.${primaryBranchKey}.packageId`,
    );
    if (chain.weaverId !== undefined) {
      assert.equal(
        chain.weaverId,
        primaryTuple.fulfillWeaverId,
        `${scenarioId}: summary.chain.weaverId must equal summary.branches.${primaryBranchKey}.fulfillWeaverId`,
      );
    }
    return out;
  }

  assert.equal(
    scenarioId,
    "P0-single-order",
    `${scenarioId}: unsupported scenario for cross-snapshot ownership check`,
  );
  assert(
    summary.branches === undefined,
    `${scenarioId}: single-chain scenario must not declare summary.branches`,
  );
  const chain = isRecord(summary.chain) ? summary.chain : null;
  assert(chain, `${scenarioId}: summary.json missing chain object`);
  const orderId = requireExactNonEmptyString(chain.orderId, `${scenarioId}: summary.chain.orderId`);
  const packageId = requireExactNonEmptyString(chain.packageId, `${scenarioId}: summary.chain.packageId`);
  const externalOrderId = requireExactNonEmptyString(summary.externalOrderId, `${scenarioId}: summary.externalOrderId`);
  const fulfillWeaverId = requireExactNonEmptyString(chain.weaverId, `${scenarioId}: summary.chain.weaverId`);
  return [{ label: "chain", orderId, packageId, externalOrderId, fulfillWeaverId }];
}

function assertDoctorAndAllowedOrderIdsBinding(params: {
  scenarioId: ScenarioId;
  doctorDoc: Record<string, unknown>;
  summary: Record<string, unknown>;
  tuples: readonly BranchOwnershipTuple[];
}): void {
  const { scenarioId, doctorDoc, summary, tuples } = params;
  const isMultiBranch = Object.hasOwn(PRIMARY_BRANCH_BY_SCENARIO, scenarioId);
  if (isMultiBranch) {
    const expectedIds = tuples.map((t) => t.externalOrderId);
    if (scenarioId === "P1-04-return-resale" && isRecord(summary.branches) && isRecord(summary.branches.returnResaleBranch)) {
      const resaleExt = summary.branches.returnResaleBranch.resaleExternalOrderId;
      if (resaleExt !== undefined) {
        expectedIds.push(
          requireExactNonEmptyString(resaleExt, `${scenarioId}: summary.branches.returnResaleBranch.resaleExternalOrderId`),
        );
      }
    }
    const expectedAllowed = [...new Set(expectedIds)].sort((a, b) => a.localeCompare(b));
    const doctorAllowed = normalizeExactStringSet(doctorDoc.allowedOrderIds, `${scenarioId}: 00-doctor.json allowedOrderIds`);
    const summaryAllowed = normalizeExactStringSet(summary.allowedOrderIds, `${scenarioId}: summary.allowedOrderIds`);
    assert.deepEqual(
      doctorAllowed,
      summaryAllowed,
      `${scenarioId}: 00-doctor.json allowedOrderIds mismatch against summary.allowedOrderIds`,
    );
    assert.deepEqual(
      summaryAllowed,
      expectedAllowed,
      `${scenarioId}: summary.allowedOrderIds must exactly match scenario branch externalOrderIds`,
    );
    return;
  }

  const expectedExtId = tuples[0]!.externalOrderId;
  const hasDoctorExt = doctorDoc.externalOrderId !== undefined;
  const hasDoctorAllowed = doctorDoc.allowedOrderIds !== undefined;
  assert(
    hasDoctorExt || hasDoctorAllowed,
    `${scenarioId}: 00-doctor.json must bind externalOrderId or allowedOrderIds`,
  );
  if (hasDoctorExt) {
    assert.equal(
      doctorDoc.externalOrderId,
      expectedExtId,
      `${scenarioId}: 00-doctor.json externalOrderId mismatch against summary.externalOrderId`,
    );
  }
  if (hasDoctorAllowed) {
    assert.deepEqual(
      normalizeExactStringSet(doctorDoc.allowedOrderIds, `${scenarioId}: 00-doctor.json allowedOrderIds`),
      [expectedExtId],
      `${scenarioId}: 00-doctor.json allowedOrderIds must exactly match [summary.externalOrderId]`,
    );
  }
  if (summary.allowedOrderIds !== undefined) {
    assert.deepEqual(
      normalizeExactStringSet(summary.allowedOrderIds, `${scenarioId}: summary.allowedOrderIds`),
      [expectedExtId],
      `${scenarioId}: summary.allowedOrderIds must exactly match [summary.externalOrderId]`,
    );
  }
}

export function assertBundleCrossSnapshotProvenanceAndOwnership(params: {
  scenarioId: ScenarioId;
  runDir: string;
  summary: Record<string, unknown>;
}): void {
  const { scenarioId, runDir, summary } = params;
  const runId = typeof summary.runId === "string" ? summary.runId.trim() : "";
  const gitHead = typeof summary.gitHead === "string" ? summary.gitHead.trim() : "";
  assert(runId.length > 0 && !runId.includes(".."), `${scenarioId}: summary.json missing valid runId`);
  assert(/^[0-9a-f]{7,40}$/i.test(gitHead), `${scenarioId}: summary.json missing valid gitHead`);

  const doctorPath = path.join(runDir, "00-doctor.json");
  assert(fs.existsSync(doctorPath), `${scenarioId}: missing required 00-doctor.json`);
  assert(fs.lstatSync(doctorPath).isFile(), `${scenarioId}: 00-doctor.json must be a regular file`);
  const doctorDoc = readJsonObjectStrict(doctorPath);
  assert.equal(doctorDoc.strictAuth, true, `${scenarioId}: 00-doctor.json strictAuth must be true`);
  assert.equal(doctorDoc.runId, runId, `${scenarioId}: 00-doctor.json runId mismatch`);
  assertHexGitHeadPrefix(doctorDoc.gitHead, gitHead, `${scenarioId}:00-doctor.json`);

  const tuples = extractBranchOwnershipTuples(scenarioId, summary);
  assertDoctorAndAllowedOrderIdsBinding({ scenarioId, doctorDoc, summary, tuples });

  for (const artName of PERSISTED_DB_PROVENANCE_ARTIFACTS_BY_SCENARIO[scenarioId] ?? []) {
    const artPath = path.join(runDir, artName);
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(artPath);
    } catch {
      stat = null;
    }
    assert(stat, `${scenarioId}: missing required provenance artifact ${artName}`);
    assert(stat.isFile(), `${scenarioId}: ${artName} must be a regular file`);
    const artDoc = readJsonObjectStrict(artPath);
    assert.equal(artDoc.runId, runId, `${scenarioId}:${artName} runId mismatch`);
    assertHexGitHeadPrefix(artDoc.gitHead, gitHead, `${scenarioId}:${artName}`);
  }

  const snapshotEntries = fs
    .readdirSync(runDir, { withFileTypes: true })
    .filter((entry) => /^db-snapshot-.*\.json$/.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const snapshotFiles = snapshotEntries.map((entry) => {
    assert(entry.isFile(), `${scenarioId}: ${entry.name} must be a regular file`);
    return entry.name;
  });
  assert(snapshotFiles.length >= 1, `${scenarioId}: expected >= 1 db-snapshot-*.json in ${runDir}`);

  for (const snapFile of snapshotFiles) {
    const snap = readJsonObjectStrict(path.join(runDir, snapFile));
    assert.equal(snap.runId, runId, `${scenarioId}:${snapFile} runId mismatch`);
    assertHexGitHeadPrefix(snap.gitHead, gitHead, `${scenarioId}:${snapFile}`);
    const cols = isRecord(snap.collections) ? snap.collections : null;
    assert(cols, `${scenarioId}:${snapFile} missing collections object`);
    const orders = Array.isArray(cols.orders) ? cols.orders.filter(isRecord) : [];
    const orderPackages = Array.isArray(cols.orderPackages) ? cols.orderPackages.filter(isRecord) : [];
    const externalOrderIndex = Array.isArray(cols.externalOrderIndex) ? cols.externalOrderIndex.filter(isRecord) : [];

    for (const br of tuples) {
      const ordMatches = orders.filter((o) => o._id === br.orderId || o.externalOrderId === br.externalOrderId);
      assert.equal(
        ordMatches.length,
        1,
        `${scenarioId}:${snapFile}:${br.label} expected 1 unique order for (${br.orderId}, ${br.externalOrderId}), got ${ordMatches.length}`,
      );
      const ord = ordMatches[0]!;
      assert.equal(ord._id, br.orderId, `${scenarioId}:${snapFile}:${br.label} order._id mismatch`);
      assert.equal(ord.externalOrderId, br.externalOrderId, `${scenarioId}:${snapFile}:${br.label} order.externalOrderId mismatch`);

      const pkgMatches = orderPackages.filter(
        (p) =>
          p._id === br.packageId ||
          (Array.isArray(p.orderIds) && p.orderIds.map(String).includes(br.orderId)) ||
          (Array.isArray(p.externalOrderIds) && p.externalOrderIds.map(String).includes(br.externalOrderId)),
      );
      assert.equal(
        pkgMatches.length,
        1,
        `${scenarioId}:${snapFile}:${br.label} expected 1 unique package for (${br.packageId}, ${br.orderId}, ${br.externalOrderId}), got ${pkgMatches.length}`,
      );
      const pkg = pkgMatches[0]!;
      assert.equal(pkg._id, br.packageId, `${scenarioId}:${snapFile}:${br.label} package._id mismatch`);
      assert.deepEqual(
        Array.isArray(pkg.orderIds) ? pkg.orderIds.map(String) : [],
        [br.orderId],
        `${scenarioId}:${snapFile}:${br.label} package.orderIds mismatch`,
      );
      assert.deepEqual(
        Array.isArray(pkg.externalOrderIds) ? pkg.externalOrderIds.map(String) : [],
        [br.externalOrderId],
        `${scenarioId}:${snapFile}:${br.label} package.externalOrderIds mismatch`,
      );
      assert.equal(
        pkg.assignedWeaverId,
        br.fulfillWeaverId,
        `${scenarioId}:${snapFile}:${br.label} package.assignedWeaverId mismatch`,
      );

      const extIdxMatches = externalOrderIndex.filter(
        (x) =>
          x._id === `douyin_online:${br.externalOrderId}` ||
          (x.indexPurpose !== "resale_dedup" && (x.orderId === br.orderId || x.packageId === br.packageId)),
      );
      assert.equal(
        extIdxMatches.length,
        1,
        `${scenarioId}:${snapFile}:${br.label} expected 1 unique externalOrderIndex for (${br.externalOrderId}, ${br.orderId}, ${br.packageId}), got ${extIdxMatches.length}`,
      );
      const extIdx = extIdxMatches[0]!;
      assert.equal(extIdx._id, `douyin_online:${br.externalOrderId}`, `${scenarioId}:${snapFile}:${br.label} externalOrderIndex._id mismatch`);
      assert.equal(extIdx.orderId, br.orderId, `${scenarioId}:${snapFile}:${br.label} externalOrderIndex.orderId mismatch`);
      assert.equal(extIdx.packageId, br.packageId, `${scenarioId}:${snapFile}:${br.label} externalOrderIndex.packageId mismatch`);
    }
  }
}
