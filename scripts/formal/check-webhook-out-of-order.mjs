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
const MODEL_REL_DIR = "formal/webhook-out-of-order";
const SPEC_FILENAME = "WebhookOutOfOrder.tla";
const MAIN_CFG_FILENAME = "WebhookOutOfOrder.cfg";
const SKILL_REL = ".agents/skills/verify-webhook-out-of-order-formal/SKILL.md";
const TLA_SHA256 = DEFAULT_TLA_SHA256;

export const COVERED_FILES = Object.freeze([
  "packages/cloud/src/services/buyerMall.ts",
  "packages/cloud/src/services/buyerMall/sweeps.ts",
  "packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts",
  "packages/cloud/src/services/fulfillment/pickupOps.ts",
  "packages/cloud/src/kit/orderLifecycle.ts",
  "formal/webhook-out-of-order/WebhookOutOfOrder.tla",
  "formal/webhook-out-of-order/WebhookOutOfOrder.cfg",
]);

export const TIER1_ALLOWED_SUPPORT_IMPORTS = Object.freeze(
  new Set([
    "packages/shared/src/clientPrimitives.ts",
    "packages/shared/src/collections.ts",
    "packages/shared/src/contracts/buyerContracts.ts",
    "packages/shared/src/contracts/metaContracts.ts",
    "packages/shared/src/cst.ts",
    "packages/shared/src/doudian/packageAftersale.ts",
    "packages/shared/src/errors.ts",
    "packages/shared/src/ids.ts",
    "packages/shared/src/money.ts",
    "packages/shared/src/outcome.ts",
    "packages/shared/src/regions.ts",
    "packages/shared/src/schemas.ts",
    "packages/shared/src/stateWatch.ts",
    "packages/shared/src/status.ts",
    "packages/cloud/src/kit/address.ts",
    "packages/cloud/src/kit/alerts.ts",
    "packages/cloud/src/kit/auth.ts",
    "packages/cloud/src/kit/capacity.ts",
    "packages/cloud/src/kit/concurrency.ts",
    "packages/cloud/src/kit/config.ts",
    "packages/cloud/src/kit/db.ts",
    "packages/cloud/src/kit/eligibility.ts",
    "packages/cloud/src/kit/funnelTransition.ts",
    "packages/cloud/src/kit/ids.ts",
    "packages/cloud/src/kit/ledger.ts",
    "packages/cloud/src/kit/queue.ts",
    "packages/cloud/src/kit/resilience.ts",
    "packages/cloud/src/kit/speed.ts",
    "packages/cloud/src/kit/stockLock.ts",
    "packages/cloud/src/kit/transition.ts",
    "packages/cloud/src/ports/index.ts",
    "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts",
    "packages/cloud/src/services/buyerMall/helpers.ts",
    "packages/cloud/src/services/fulfillment/sharedHelpers.ts",
  ]),
);

export const REQUIRED_MAIN_INVARIANTS = Object.freeze([
  "TypeOK",
  "PayLedgerIdempotent",
  "LatePayNeverDispatchesSilently",
  "StaleCourierGenerationIgnored",
  "ShipmentMonotonicAfterTerminal",
]);

export const MUTANT_EXPECTATIONS = Object.freeze({
  allow_signed_regress: ["ShipmentMonotonicAfterTerminal"],
  no_gen_guard: ["StaleCourierGenerationIgnored"],
  no_late_pay_manual_hold: ["LatePayNeverDispatchesSilently"],
  no_pay_ledger_idempotency: ["PayLedgerIdempotent"],
  no_task_id_guard: ["StaleCourierGenerationIgnored"],
  no_tx_recheck_toctou: ["StaleCourierGenerationIgnored"],
});

const RUNNER_CONFIG = Object.freeze({
  rootDir: ROOT,
  slug: "webhook-out-of-order",
  moduleName: "WebhookOutOfOrder",
  scriptName: "check-webhook-out-of-order.mjs",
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

export function validateWebhookOutOfOrderConfigs(rootDir = ROOT) {
  return validateFormalConfigs(rootDir, RUNNER_CONFIG);
}

export function collectEffectiveWebhookOutOfOrderCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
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

export function evaluateWebhookOutOfOrderDrift(opts = {}) {
  return evaluateFormalDriftCommon(RUNNER_CONFIG, opts);
}

export function runWebhookOutOfOrderCheck(opts = {}) {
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
