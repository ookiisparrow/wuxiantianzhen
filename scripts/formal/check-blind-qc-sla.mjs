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
  collectSidecarScanFiles,
  evaluateFormalDrift as evaluateFormalDriftCommon,
  isMainModule,
  readInvariantsFromCfg,
  runFormalCheck,
  runFormalCli,
  runSanySyntaxCheck as runSanySyntaxCheckCommon,
  validateFormalConfigs,
} from "./formal-runner-common.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_REL_DIR = "formal/blind-qc-sla";
const SPEC_FILENAME = "BlindQcSla.tla";
const MAIN_CFG_FILENAME = "BlindQcSla.cfg";
const SKILL_REL = ".agents/skills/verify-blind-qc-sla-formal/SKILL.md";
const TLA_SHA256 = DEFAULT_TLA_SHA256;

export const COVERED_FILES = Object.freeze([
  "packages/cloud/src/services/fulfillment/photoReviewOps.ts",
  "packages/cloud/src/services/fulfillment.ts",
  "packages/cloud/src/kit/orderLifecycle.ts",
  "formal/blind-qc-sla/BlindQcSla.tla",
  "formal/blind-qc-sla/BlindQcSla.cfg",
  "formal/blind-qc-sla/mutants/allow_self_review.cfg",
  "formal/blind-qc-sla/mutants/cancelled_pkg_to_ready_to_ship.cfg",
  "formal/blind-qc-sla/mutants/drop_photo_review_cas.cfg",
  "formal/blind-qc-sla/mutants/sla_timeout_auto_approves.cfg",
]);

export const REQUIRED_MAIN_INVARIANTS = Object.freeze([
  "TypeOK",
  "SingleFinalDecisionPerReview",
  "NoSelfReviewEverDecides",
  "SlaTimeoutNeverAutoApproves",
  "CancelledPackageNeverEntersReadyToShip",
]);

export const MUTANT_EXPECTATIONS = Object.freeze({
  allow_self_review: ["NoSelfReviewEverDecides"],
  sla_timeout_auto_approves: ["SlaTimeoutNeverAutoApproves"],
  drop_photo_review_cas: ["SingleFinalDecisionPerReview"],
  cancelled_pkg_to_ready_to_ship: ["CancelledPackageNeverEntersReadyToShip"],
});

export const TRANSITIVE_COVERED_PREFIXES = Object.freeze([
  "packages/cloud/src/",
  "packages/shared/src/",
]);

export const UNRELATED_HUB_IMPORTS = new Set([
  "packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts",
  "packages/cloud/src/services/fulfillment/pickupOps.ts",
  "packages/cloud/src/services/fulfillment/sharedHelpers.ts",
  "packages/cloud/src/ports/wxpay.ts",
  "packages/cloud/src/ports/kuaidi100.ts",
  "packages/cloud/src/ports/wechat.ts",
  "packages/cloud/src/ports/http.ts",
  "packages/cloud/src/ports/index.ts",
  "packages/cloud/src/ports/webhooks.ts",
  "packages/cloud/src/kit/address.ts",
  "packages/cloud/src/kit/capacity.ts",
  "packages/cloud/src/kit/concurrency.ts",
  "packages/cloud/src/kit/config.ts",
  "packages/cloud/src/kit/crypto.ts",
  "packages/cloud/src/kit/doudian.ts",
  "packages/cloud/src/kit/ids.ts",
  "packages/cloud/src/kit/ledger.ts",
  "packages/cloud/src/kit/parse.ts",
  "packages/cloud/src/kit/queue.ts",
  "packages/cloud/src/kit/resilience.ts",
  "packages/cloud/src/kit/speed.ts",
  "packages/cloud/src/kit/stockLock.ts",
  "packages/cloud/src/kit/worldInvariants.ts",
  "packages/shared/src/regions.ts",
  "packages/shared/src/money.ts",
  "packages/shared/src/errors.ts",
  "packages/shared/src/ids.ts",
  "packages/shared/src/cst.ts",
  "packages/shared/src/businessClock.ts",
  "packages/shared/src/collections.ts",
  "packages/shared/src/clientPrimitives.ts",
  "packages/shared/src/capacity.ts",
  "packages/shared/src/channelPort.ts",
  "packages/shared/src/crochetValidator.ts",
  "packages/shared/src/envStage.ts",
  "packages/shared/src/indexes.ts",
  "packages/shared/src/outcome.ts",
  "packages/shared/src/packageInvariants.ts",
  "packages/shared/src/patternComposer.ts",
  "packages/shared/src/shippingSchedule.ts",
  "packages/shared/src/stateWatch.ts",
  "packages/shared/src/doudian/alertWebhook.ts",
  "packages/shared/src/doudian/autonomy.ts",
  "packages/shared/src/doudian/bizCode.ts",
  "packages/shared/src/doudian/csvParsers.ts",
  "packages/shared/src/doudian/edgePackSchema.ts",
  "packages/shared/src/doudian/endpoints.ts",
  "packages/shared/src/doudian/extractors.ts",
  "packages/shared/src/doudian/faultClassifier.ts",
  "packages/shared/src/doudian/orderIdentity.ts",
  "packages/shared/src/doudian/packageAftersale.ts",
  "packages/shared/src/doudian/riskTokens.ts",
  "packages/shared/src/doudian/rulesCore.ts",
  "packages/shared/src/doudian/types.ts",
  "packages/shared/src/doudian/urls.ts",
  "packages/shared/src/contracts/cloudContracts.ts",
  "packages/shared/src/contracts/adminContracts.ts",
  "packages/shared/src/contracts/buyerContracts.ts",
  "packages/shared/src/contracts/metaContracts.ts",
  "packages/shared/src/contracts/sharedContractTypes.ts",
  "packages/shared/src/contracts/weaverContracts.ts",
]);

export const TIER1_ALLOWED_SUPPORT_IMPORTS = Object.freeze(
  new Set([
    "packages/cloud/src/kit/address.ts",
    "packages/cloud/src/kit/alerts.ts",
    "packages/cloud/src/kit/concurrency.ts",
    "packages/cloud/src/kit/config.ts",
    "packages/cloud/src/kit/crypto.ts",
    "packages/cloud/src/kit/db.ts",
    "packages/cloud/src/kit/funnelTransition.ts",
    "packages/cloud/src/kit/ids.ts",
    "packages/cloud/src/kit/ledger.ts",
    "packages/cloud/src/kit/queue.ts",
    "packages/cloud/src/kit/resilience.ts",
    "packages/cloud/src/kit/speed.ts",
    "packages/cloud/src/kit/stockLock.ts",
    "packages/cloud/src/kit/transition.ts",
    "packages/cloud/src/ports/index.ts",
    "packages/cloud/src/services/fulfillment/keptStock.ts",
    "packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts",
    "packages/cloud/src/services/fulfillment/pickupOps.ts",
    "packages/cloud/src/services/fulfillment/sharedHelpers.ts",
    "packages/shared/src/clientPrimitives.ts",
    "packages/shared/src/collections.ts",
    "packages/shared/src/cst.ts",
    "packages/shared/src/doudian/packageAftersale.ts",
    "packages/shared/src/doudian/rulesCore.ts",
    "packages/shared/src/errors.ts",
    "packages/shared/src/ids.ts",
    "packages/shared/src/indexes.ts",
    "packages/shared/src/money.ts",
    "packages/shared/src/outcome.ts",
    "packages/shared/src/packageInvariants.ts",
    "packages/shared/src/schemas.ts",
    "packages/shared/src/shippingSchedule.ts",
    "packages/shared/src/stateWatch.ts",
    "packages/shared/src/status.ts",
  ]),
);

export const RUNNER_CONFIG = Object.freeze({
  rootDir: ROOT,
  slug: "blind-qc-sla",
  moduleName: "BlindQcSla",
  scriptName: "check-blind-qc-sla.mjs",
  modelRelDir: MODEL_REL_DIR,
  specFilename: SPEC_FILENAME,
  mainCfgFilename: MAIN_CFG_FILENAME,
  skillRel: SKILL_REL,
  tlaSha256: TLA_SHA256,
  coveredFiles: COVERED_FILES,
  tier1AllowedSupportImports: TIER1_ALLOWED_SUPPORT_IMPORTS,
  transitiveCoveredPrefixes: TRANSITIVE_COVERED_PREFIXES,
  unrelatedHubImports: UNRELATED_HUB_IMPORTS,
  requiredMainInvariants: REQUIRED_MAIN_INVARIANTS,
  mutantExpectations: MUTANT_EXPECTATIONS,
  scanModuleSpecifiers: scanJsTsModuleSpecifiers,
});

export { readInvariantsFromCfg };

export function findToolchain(rootDir = ROOT) {
  return findFormalToolchain(rootDir, { expectedSha256: TLA_SHA256 });
}

export function validateBlindQcSlaConfigs(rootDir = ROOT) {
  return validateFormalConfigs(rootDir, RUNNER_CONFIG);
}

export function collectEffectiveBlindQcSlaCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
  return collectEffectiveCoveredFiles(rootDir, MODEL_REL_DIR, rootFiles, {
    transitivePrefixes: TRANSITIVE_COVERED_PREFIXES,
    unrelatedHubImports: UNRELATED_HUB_IMPORTS,
    scanModuleSpecifiers: scanJsTsModuleSpecifiers,
  });
}

export function checkTier1RelativeSidecars(
  rootDir = ROOT,
  rootFiles = COVERED_FILES,
  allowedImports = TIER1_ALLOWED_SUPPORT_IMPORTS,
) {
  const filesToScan = collectSidecarScanFiles(rootDir, rootFiles, {
    transitivePrefixes: TRANSITIVE_COVERED_PREFIXES,
    unrelatedHubImports: UNRELATED_HUB_IMPORTS,
    scanModuleSpecifiers: scanJsTsModuleSpecifiers,
  });
  return checkTier1Sidecars(rootDir, rootFiles, allowedImports, {
    scanModuleSpecifiers: scanJsTsModuleSpecifiers,
    filesToScan,
  });
}

export function runSanySyntaxCheck(rootDir = ROOT, opts = {}) {
  return runSanySyntaxCheckCommon(rootDir, RUNNER_CONFIG, opts);
}

export function checkSkillSyncParity(rootDir = ROOT, opts = {}) {
  return checkSkillSyncParityCommon(rootDir, RUNNER_CONFIG, opts);
}

export function evaluateBlindQcSlaDrift(opts = {}) {
  return evaluateFormalDriftCommon(RUNNER_CONFIG, opts);
}

export function runBlindQcSlaCheck(opts = {}) {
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
