#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanJsTsModuleSpecifiers } from "../audit/js-lexer.mjs";
import { findFormalToolchain } from "./java-locator.mjs";
import {
  DEFAULT_TLA_SHA256,
  checkSkillSyncParity as checkSkillSyncParityCommon,
  checkTier1Sidecars,
  collectEffectiveCoveredFiles,
  evaluateFormalDrift as evaluateFormalDriftCommon,
  isMainModule,
  readInvariantsFromCfg,
  runFormalCheck,
  runFormalCli,
  runSanySyntaxCheck as runSanySyntaxCheckCommon,
  validateFormalConfigs,
} from "./formal-runner-common.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_REL_DIR = "formal/payout-settlement";
const SPEC_FILENAME = "PayoutSettlement.tla";
const MAIN_CFG_FILENAME = "PayoutSettlement.cfg";
const SKILL_REL = ".agents/skills/verify-payout-settlement-formal/SKILL.md";
const TLA_SHA256 = DEFAULT_TLA_SHA256;

export const COVERED_FILES = Object.freeze([
  "packages/cloud/src/services/supplyAndPayout.ts",
  "packages/cloud/src/kit/ledger.ts",
  "formal/payout-settlement/PayoutSettlement.tla",
  "formal/payout-settlement/PayoutSettlement.cfg",
]);

export const TIER1_ALLOWED_SUPPORT_IMPORTS = Object.freeze(
  new Set([
    "packages/shared/src/clientPrimitives.ts",
    "packages/shared/src/collections.ts",
    "packages/shared/src/cst.ts",
    "packages/shared/src/errors.ts",
    "packages/shared/src/ids.ts",
    "packages/shared/src/money.ts",
    "packages/shared/src/regions.ts",
    "packages/shared/src/schemas.ts",
    "packages/shared/src/stateWatch.ts",
    "packages/cloud/src/kit/address.ts",
    "packages/cloud/src/kit/concurrency.ts",
    "packages/cloud/src/kit/config.ts",
    "packages/cloud/src/kit/crypto.ts",
    "packages/cloud/src/kit/db.ts",
    "packages/cloud/src/kit/doudian.ts",
    "packages/cloud/src/kit/ids.ts",
    "packages/cloud/src/kit/orderLifecycle.ts",
    "packages/cloud/src/kit/transition.ts",
  ]),
);

export const REQUIRED_MAIN_INVARIANTS = Object.freeze([
  "TypeOK",
  "DoubleEntryLedgerBalanced",
  "NoDuplicatePayoutPerPackage",
  "NoSupersededLeaseOrVoidedConfirm",
  "PartialBouncePreservesUnpaidObligation",
]);

export const MUTANT_EXPECTATIONS = Object.freeze({
  no_idempotent_payout_key: ["NoDuplicatePayoutPerPackage"],
  no_lease_fence_on_commit: ["NoSupersededLeaseOrVoidedConfirm"],
  no_balanced_bounce_ledger: ["DoubleEntryLedgerBalanced"],
  allow_bounce_after_payout: ["PartialBouncePreservesUnpaidObligation"],
  no_void_payout_guard: ["NoSupersededLeaseOrVoidedConfirm"],
});

const RUNNER_CONFIG = Object.freeze({
  rootDir: ROOT,
  slug: "payout-settlement",
  moduleName: "PayoutSettlement",
  scriptName: "check-payout-settlement.mjs",
  modelRelDir: MODEL_REL_DIR,
  specFilename: SPEC_FILENAME,
  mainCfgFilename: MAIN_CFG_FILENAME,
  skillRel: SKILL_REL,
  tlaSha256: TLA_SHA256,
  coveredFiles: COVERED_FILES,
  tier1AllowedSupportImports: TIER1_ALLOWED_SUPPORT_IMPORTS,
  requiredMainInvariants: REQUIRED_MAIN_INVARIANTS,
  mutantExpectations: MUTANT_EXPECTATIONS,
  scanModuleSpecifiers: scanJsTsModuleSpecifiers,
});

export { readInvariantsFromCfg };

export function findToolchain(rootDir = ROOT) {
  return findFormalToolchain(rootDir, { expectedSha256: TLA_SHA256 });
}

export function validatePayoutSettlementConfigs(rootDir = ROOT) {
  return validateFormalConfigs(rootDir, RUNNER_CONFIG);
}

export function collectEffectivePayoutSettlementCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
  return collectEffectiveCoveredFiles(rootDir, MODEL_REL_DIR, rootFiles);
}

export function checkTier1RelativeSidecars(
  rootDir = ROOT,
  rootFiles = COVERED_FILES,
  allowedImports = TIER1_ALLOWED_SUPPORT_IMPORTS,
) {
  return checkTier1Sidecars(rootDir, rootFiles, allowedImports, { scanModuleSpecifiers: scanJsTsModuleSpecifiers });
}

export function runSanySyntaxCheck(rootDir = ROOT, opts = {}) {
  return runSanySyntaxCheckCommon(rootDir, RUNNER_CONFIG, opts);
}

export function checkSkillSyncParity(rootDir = ROOT, opts = {}) {
  return checkSkillSyncParityCommon(rootDir, RUNNER_CONFIG, opts);
}

export function evaluatePayoutSettlementDrift(opts = {}) {
  return evaluateFormalDriftCommon(RUNNER_CONFIG, opts);
}

export function runPayoutSettlementCheck(opts = {}) {
  return runFormalCheck(RUNNER_CONFIG, opts);
}

if (isMainModule(import.meta.url)) {
  runFormalCli(RUNNER_CONFIG).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`[error] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
