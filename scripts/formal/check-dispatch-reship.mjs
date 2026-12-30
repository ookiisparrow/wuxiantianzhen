#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsTsAst, scanJsTsModuleSpecifiers } from "../audit/js-lexer.mjs";
import { TLA_JAR_SHA256, findFormalToolchain } from "./java-locator.mjs";
import {
  checkSkillSyncParity as checkSkillSyncParityCommon,
  checkTier1Sidecars,
  collectEffectiveCoveredFiles as collectEffectiveCoveredFilesCommon,
  evaluateFormalDrift as evaluateFormalDriftCommon,
  isMainModule,
  readInvariantsFromCfg,
  runFormalCheck,
  runFormalCli,
  runSanySyntaxCheck as runSanySyntaxCheckCommon,
  stripTlaComments,
  validateFormalConfigs,
  validateMainInvariants as validateMainInvariantsCommon,
  validateMutantConfigs as validateMutantConfigsCommon,
} from "./formal-runner-common.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_REL_DIR = "formal/dispatch-reship";
const SPEC_FILENAME = "DispatchReship.tla";
const MAIN_CFG_FILENAME = "DispatchReship.cfg";
const SKILL_REL = ".agents/skills/verify-dispatch-reship-formal/SKILL.md";
const TLA_SHA256 = TLA_JAR_SHA256;

export const COVERED_FILES = Object.freeze([
  "packages/shared/src/shippingSchedule.ts",
  "packages/workstation/src/ego/bookingOutcome.ts",
  "packages/workstation/src/kernel/dispatchReship.kernel.ts",
  "packages/workstation/src/drivers/dispatchWalReconciler.ts",
  "packages/cloud/src/services/douyinCsv/reshipAndReset.ts",
  "packages/cloud/src/services/douyinCsv/logisticsSync.ts",
  "packages/cloud/src/services/douyinCsv/dispatchQueue.ts",
  "packages/cloud/src/services/douyinCsv.ts",
  "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts",
  "formal/dispatch-reship/DispatchReship.tla",
  "formal/dispatch-reship/DispatchReship.cfg",
]);

export const TIER1_ALLOWED_SUPPORT_IMPORTS = Object.freeze(
  new Set([
    "packages/shared/src/businessClock.ts",
    "packages/shared/src/clientPrimitives.ts",
    "packages/shared/src/collections.ts",
    "packages/shared/src/cst.ts",
    "packages/shared/src/doudian/bizCode.ts",
    "packages/shared/src/doudian/csvParsers.ts",
    "packages/shared/src/doudian/extractors.ts",
    "packages/shared/src/doudian/faultClassifier.ts",
    "packages/shared/src/doudian/orderIdentity.ts",
    "packages/shared/src/doudian/packageAftersale.ts",
    "packages/shared/src/doudian/rulesCore.ts",
    "packages/shared/src/doudian/types.ts",
    "packages/shared/src/envStage.ts",
    "packages/shared/src/errors.ts",
    "packages/shared/src/ids.ts",
    "packages/shared/src/money.ts",
    "packages/shared/src/outcome.ts",
    "packages/shared/src/packageInvariants.ts",
    "packages/shared/src/regions.ts",
    "packages/shared/src/schemas.ts",
    "packages/shared/src/stateWatch.ts",
    "packages/shared/src/status.ts",
    "packages/workstation/src/drivers/cdpDriverTypes.ts",
    "packages/workstation/src/egoDriver.ts",
    "packages/workstation/src/fsUtils.ts",
    "packages/workstation/src/jsonParsers.ts",
    "packages/workstation/src/outcome.ts",
    "packages/workstation/src/rules/doudianRiskRules.ts",
    "packages/workstation/src/stateStore.ts",
    "packages/cloud/src/kit/address.ts",
    "packages/cloud/src/kit/alerts.ts",
    "packages/cloud/src/kit/auth.ts",
    "packages/cloud/src/kit/concurrency.ts",
    "packages/cloud/src/kit/config.ts",
    "packages/cloud/src/kit/db.ts",
    "packages/cloud/src/kit/ids.ts",
    "packages/cloud/src/kit/ledger.ts",
    "packages/cloud/src/kit/orderLifecycle.ts",
    "packages/cloud/src/kit/queue.ts",
    "packages/cloud/src/kit/resilience.ts",
    "packages/cloud/src/kit/speed.ts",
    "packages/cloud/src/kit/stockLock.ts",
    "packages/cloud/src/kit/transition.ts",
    "packages/cloud/src/ports/index.ts",
    "packages/cloud/src/services/douyinCsv/mergeBudget.ts",
    "packages/cloud/src/services/douyinCsv/shared.ts",
    "packages/cloud/src/services/douyinCsv/shippingBills.ts",
    "packages/cloud/src/services/buyerMall/helpers.ts",
  ]),
);

export const REQUIRED_MAIN_INVARIANTS = Object.freeze([
  "TypeOK",
  "NoSilentLiveBooking",
  "AtMostOneLiveBooking",
]);

export const MUTANT_EXPECTATIONS = Object.freeze({
  no_wal_stuck_fail_closed: ["NoSilentLiveBooking", "AtMostOneLiveBooking"],
  no_cancelled_live_track_alert: ["NoSilentLiveBooking"],
  no_pre_gate_wal_reconcile: ["AtMostOneLiveBooking"],
  no_reship_cancel_before_book: ["AtMostOneLiveBooking"],
  no_skip_voided_track_on_active: ["NoSilentLiveBooking"],
});

function readExportedIntConstant(filePath, constName) {
  const parsed = parseJsTsAst(fs.readFileSync(filePath, "utf8"), filePath, { sourceType: "module" });
  if (parsed.errors.length > 0) return null;
  for (const stmt of parsed.program.body) {
    if (stmt.type !== "ExportNamedDeclaration" || stmt.declaration?.type !== "VariableDeclaration") continue;
    for (const decl of stmt.declaration.declarations ?? []) {
      if (decl.id?.type !== "Identifier" || decl.id.name !== constName) continue;
      let init = decl.init;
      while (init && (init.type === "TSAsExpression" || init.type === "TSSatisfiesExpression" || init.type === "ParenthesizedExpression")) {
        init = init.expression;
      }
      if (init?.type === "Literal" && typeof init.value === "number" && Number.isInteger(init.value)) {
        return init.value;
      }
    }
  }
  return null;
}

export function checkModelConstantParity(rootDir = ROOT) {
  const mismatches = [];
  const schedPath = path.join(rootDir, "packages/shared/src/shippingSchedule.ts");
  const tlaPath = path.join(rootDir, "formal/dispatch-reship/DispatchReship.tla");
  if (!fs.existsSync(schedPath) || !fs.existsSync(tlaPath)) {
    mismatches.push("Missing shippingSchedule.ts or DispatchReship.tla for constant parity check");
    return mismatches;
  }
  const codeVal = readExportedIntConstant(schedPath, "AUTO_RESHIP_MAX_COUNT");
  const tlaCode = stripTlaComments(fs.readFileSync(tlaPath, "utf8"));
  const tlaRangeMatches = [...tlaCode.matchAll(/reshipCount\s*\\in\s*0\.\.(\d+)/g)].map((m) => Number(m[1]));
  const tlaGuardMatches = [...tlaCode.matchAll(/reshipCount\s*<\s*(\d+)/g)].map((m) => Number(m[1]));
  const inQueueBlock = tlaCode.match(/^\s*InAutoReshipQueue\s*==([\s\S]*?)(?=^\s*[A-Za-z_]\w*\s*(?:\([^)]*\))?\s*==|(?![\s\S]))/m)?.[1] ?? "";
  const inQueueMatches = [...inQueueBlock.matchAll(/reshipCount\s*<\s*(\d+)/g)].map((m) => Number(m[1]));
  const inQueueOtherCmp = /\breshipCount\s*(?:<=|>=|>|=)\s*\d+/.test(inQueueBlock);

  if (codeVal === null) {
    mismatches.push("Could not parse AUTO_RESHIP_MAX_COUNT from packages/shared/src/shippingSchedule.ts");
  } else {
    const rangeOk = tlaRangeMatches.length > 0 && tlaRangeMatches.every((v) => v === codeVal);
    const guardOk =
      tlaGuardMatches.length > 0 &&
      tlaGuardMatches.every((v) => v === codeVal) &&
      inQueueMatches.length === 1 &&
      inQueueMatches[0] === codeVal &&
      !inQueueOtherCmp;
    if (!rangeOk || !guardOk) {
      mismatches.push(
        `AUTO_RESHIP_MAX_COUNT mismatch: packages/shared/src/shippingSchedule.ts=${codeVal}, DispatchReship.tla has TypeOK 0..[${tlaRangeMatches.join(",")}] and InAutoReshipQueue <[${inQueueMatches.join(",") || "missing"}] (all guards: [${tlaGuardMatches.join(",")}]) — update DispatchReship.tla and rerun npm run formal:dispatch-reship`,
      );
    }
    if (codeVal > 1 && /\breshipCount'\s*=\s*1\b/.test(tlaCode)) {
      mismatches.push(
        `DispatchReship.tla still hardcodes reshipCount' = 1 while AUTO_RESHIP_MAX_COUNT=${codeVal} — update transitions to reshipCount' = reshipCount + 1`,
      );
    }
  }
  return mismatches;
}

const RUNNER_CONFIG = Object.freeze({
  rootDir: ROOT,
  slug: "dispatch-reship",
  moduleName: "DispatchReship",
  scriptName: "check-dispatch-reship.mjs",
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
  checkConstants: checkModelConstantParity,
  tlcTimeoutMs: 600_000,
  tlcMaxBuffer: 32 * 1024 * 1024,
});

export { readInvariantsFromCfg };

export function findToolchain(rootDir = ROOT) {
  return findFormalToolchain(rootDir, { expectedSha256: TLA_SHA256 });
}

export function validateDispatchReshipConfigs(rootDir = ROOT) {
  return validateFormalConfigs(rootDir, RUNNER_CONFIG);
}

export function collectEffectiveCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
  return collectEffectiveCoveredFilesCommon(rootDir, MODEL_REL_DIR, rootFiles);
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

export function validateMainInvariants(mainInvs) {
  return validateMainInvariantsCommon(MAIN_CFG_FILENAME, REQUIRED_MAIN_INVARIANTS, mainInvs);
}

export function validateMutantConfigs(mutantsDir, targetMutant = null) {
  return validateMutantConfigsCommon(mutantsDir, MUTANT_EXPECTATIONS, targetMutant, {
    mainSpecPath: path.join(ROOT, MODEL_REL_DIR, SPEC_FILENAME),
  });
}

export function evaluateFormalDrift(opts = {}) {
  return evaluateFormalDriftCommon(RUNNER_CONFIG, opts);
}

export function runDispatchReshipCheck(opts = {}) {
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
