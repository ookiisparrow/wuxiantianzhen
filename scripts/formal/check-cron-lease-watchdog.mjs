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
const MODEL_REL_DIR = "formal/cron-lease-watchdog";
const SPEC_FILENAME = "CronLeaseWatchdog.tla";
const MAIN_CFG_FILENAME = "CronLeaseWatchdog.cfg";
const SKILL_REL = ".agents/skills/verify-cron-lease-watchdog-formal/SKILL.md";
const TLA_SHA256 = DEFAULT_TLA_SHA256;

export const COVERED_FILES = Object.freeze([
  "packages/cloud/src/services/systemOpsService.ts",
  "packages/cloud/src/runtime/wxCloudAdapter.ts",
  "formal/cron-lease-watchdog/CronLeaseWatchdog.tla",
  "formal/cron-lease-watchdog/CronLeaseWatchdog.cfg",
]);

export const TIER1_ALLOWED_SUPPORT_IMPORTS = Object.freeze(
  new Set([
    "packages/shared/src/clientPrimitives.ts",
    "packages/shared/src/collections.ts",
    "packages/shared/src/cst.ts",
    "packages/shared/src/doudian/alertWebhook.ts",
    "packages/shared/src/errors.ts",
    "packages/shared/src/ids.ts",
    "packages/shared/src/packageInvariants.ts",
    "packages/shared/src/schemas.ts",
    "packages/shared/src/stateWatch.ts",
    "packages/cloud/src/kit/alertExit.ts",
    "packages/cloud/src/kit/alerts.ts",
    "packages/cloud/src/kit/analytics.ts",
    "packages/cloud/src/kit/concurrency.ts",
    "packages/cloud/src/kit/config.ts",
    "packages/cloud/src/kit/db.ts",
    "packages/cloud/src/kit/ids.ts",
    "packages/cloud/src/kit/ledger.ts",
    "packages/cloud/src/kit/parse.ts",
    "packages/cloud/src/kit/resilience.ts",
    "packages/cloud/src/kit/stateWatch.ts",
    "packages/cloud/src/kit/stockLock.ts",
    "packages/cloud/src/kit/transition.ts",
    "packages/cloud/src/kit/txInvariantCage.ts",
    "packages/cloud/src/ports/index.ts",
  ]),
);

export const REQUIRED_MAIN_INVARIANTS = Object.freeze([
  "TypeOK",
  "NoDualValidLeaseInCritical",
  "LeaseTokenOwnership",
  "WatchdogNoActiveOverlap",
  "NoSwallowedExpiredLease",
  "ExhaustedFailureAlerts",
  "RunningLeaseWellFormed",
]);

export const MUTANT_EXPECTATIONS = Object.freeze({
  no_cas_acquire: ["NoDualValidLeaseInCritical"],
  no_fenced_release: ["LeaseTokenOwnership"],
  watchdog_ignores_active_lease: ["WatchdogNoActiveOverlap"],
  no_ttl_expiry_reclaim: ["NoSwallowedExpiredLease"],
  no_exhaustion_alert: ["ExhaustedFailureAlerts"],
});

const RUNNER_CONFIG = Object.freeze({
  rootDir: ROOT,
  slug: "cron-lease-watchdog",
  moduleName: "CronLeaseWatchdog",
  scriptName: "check-cron-lease-watchdog.mjs",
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

export function validateCronLeaseWatchdogConfigs(rootDir = ROOT) {
  return validateFormalConfigs(rootDir, RUNNER_CONFIG);
}

export function collectEffectiveCronLeaseCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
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

export function evaluateCronLeaseWatchdogDrift(opts = {}) {
  return evaluateFormalDriftCommon(RUNNER_CONFIG, opts);
}

export function runCronLeaseWatchdogCheck(opts = {}) {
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
