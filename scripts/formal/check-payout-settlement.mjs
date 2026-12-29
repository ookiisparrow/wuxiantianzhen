#!/usr/bin/env node
/**
 * Formal verification runner for:
 *   14-day bank settlement batch x 5-min confirm lease x void/partial-bounce x double-entry ledger
 *   (formal/payout-settlement/PayoutSettlement.tla)
 *
 * Usage:
 *   node scripts/formal/check-payout-settlement.mjs [--bootstrap-only] [--drift-only] [--allow-drift] [--cfg-only] [--main-only] [--mutant <name>] [--trace]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanJsTsModuleSpecifiers } from "../audit/js-lexer.mjs";
import { findFormalToolchain } from "./java-locator.mjs";
import {
  DEFAULT_TLA_SHA256,
  checkSkillSyncParity as checkSkillSyncParityCommon,
  checkTier1Sidecars,
  checkTier2ShellGuards as checkTier2ShellGuardsCommon,
  collectEffectiveCoveredFiles,
  computeCoveredFilesHash as computeCoveredFilesHashCommon,
  evaluateFormalDrift as evaluateFormalDriftCommon,
  inOrder,
  readInvariantsFromCfg,
  runFormalCheck,
  runFormalCli,
  runSanySyntaxCheck as runSanySyntaxCheckCommon,
  sliceBetween,
  tier2Rule,
  tier2Shell,
  validateFormalConfigs,
} from "./formal-runner-common.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_REL_DIR = "formal/payout-settlement";
const SPEC_FILENAME = "PayoutSettlement.tla";
const MAIN_CFG_FILENAME = "PayoutSettlement.cfg";
const SKILL_REL = ".agents/skills/verify-payout-settlement-formal/SKILL.md";
const TLA_SHA256 = DEFAULT_TLA_SHA256;

export const SYNC_COMMIT = "91243e8";
export const SYNC_COVERED_SHA256 = "b49958f1383727ef0abe05efa53f3cd94bcdedde4fed1422d3199476f5ad9df0";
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

export const TIER2_SHELL_GUARDS = Object.freeze([
  tier2Shell("packages/cloud/src/kit/ids.ts", [
    tier2Rule(
      "ledger_key_payout_deterministic",
      "ledgerKeyPayout deterministically keys payout ledger entries by payout:${batchId}:${payeeId}",
      (c) =>
        /export\s+const\s+ledgerKeyPayout\s*=\s*\(\s*batchId\s*:[^,]+,\s*payeeId\s*:[^)]+\)\s*:\s*LedgerEntryId\s*=>\s*asLedgerEntryId\s*\(\s*`payout:\$\{batchId\}:\$\{payeeId\}`\s*\)\s*;/.test(
          c,
        ),
    ),
    tier2Rule(
      "ledger_key_accrue_and_loss_comp_deterministic",
      "ledgerKeyAccrue and ledgerKeyLossComp stay deterministic per packageId",
      (c) =>
        /export\s+const\s+ledgerKeyAccrue\s*=\s*\(\s*pkgId\s*:[^)]+\)\s*:\s*LedgerEntryId\s*=>\s*asLedgerEntryId\s*\(\s*`accrue:\$\{pkgId\}`\s*\)\s*;/.test(
          c,
        )
        && /export\s+const\s+ledgerKeyLossComp\s*=\s*\(\s*pkgId\s*:[^)]+\)\s*:\s*LedgerEntryId\s*=>\s*asLedgerEntryId\s*\(\s*`loss_comp:\$\{pkgId\}`\s*\)\s*;/.test(
          c,
        ),
    ),
  ]),
  tier2Shell("packages/shared/src/status.ts", [
    tier2Rule(
      "package_status_payout_and_settled_terminal",
      "ORDER_PACKAGE_STATUS_SPEC blocks direct signed->settled early payout, restricts settled_ready/lost_compensated->settled, and keeps settled terminal",
      (c) => {
        const spec = sliceBetween(c, "export const ORDER_PACKAGE_STATUS_SPEC =", "export type OrderPackageStatus");
        const signedMatch = /\bsigned\s*:\s*\[([^\]]*)\]/.exec(spec);
        return Boolean(signedMatch)
          && /["']settled_ready["']/.test(signedMatch[1])
          && !/["']settled["']/.test(signedMatch[1])
          && /\bsettled_ready\s*:\s*\[\s*["']settled["']\s*,?\s*\]/.test(spec)
          && /\blost_compensated\s*:\s*\[\s*["']settled["']\s*,?\s*\]/.test(spec)
          && /\bsettled\s*:\s*\[\s*\]/.test(spec);
      },
    ),
  ]),
  tier2Shell("packages/shared/src/stateWatch.ts", [
    tier2Rule(
      "payout_eligible_group_restricted",
      "PACKAGE_STATUS_GROUPS.PAYOUT_ELIGIBLE allows only settled_ready and lost_compensated",
      (c) =>
        /PAYOUT_ELIGIBLE\s*:\s*Object\.freeze\s*\(\s*\[\s*["']settled_ready["']\s*,\s*["']lost_compensated["']\s*,?\s*\]/.test(
          c,
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/services/fulfillment.ts", [
    tier2Rule(
      "confirm_package_signed_sets_7d_cooling",
      "confirmPackageSigned requires shipped status and sets settleEligibleAt = signedAt + 7 * DAY_MS",
      (c) =>
        inOrder(
          sliceBetween(c, "export async function confirmPackageSigned(", "export async function sweepSettleEligiblePackages("),
          [
            "const settleEligibleAt = signedAt + 7 * DAY_MS;",
            'if (pkg.status !== "shipped") throw new AppError(',
            'mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "signed", { signedAt, settleEligibleAt,',
          ],
        ),
    ),
    tier2Rule(
      "sweep_settle_eligible_enforces_7d_cooling_and_accrues_tx",
      "sweepSettleEligiblePackages filters signed packages with settleEligibleAt <= nowUtcMs, skips open refunds/aftersale freeze, transitions to settled_ready, and accrues in same tx",
      (c) =>
        inOrder(
          sliceBetween(c, "export async function sweepSettleEligiblePackages(", "export async function weaverReportTrackingNo("),
          [
            'COLLECTIONS.REFUNDS, { status: { $in: ["pending_review", "refunding"] } }',
            'COLLECTIONS.ORDER_PACKAGES, { status: "signed", settleEligibleAt: { $lte: nowUtcMs } },',
            "if (openRefundPkgIds.has(p._id) || hasActiveAftersaleFreeze(p))",
            'if (!freshPkg || freshPkg.status !== "signed" || hasActiveAftersaleFreeze(freshPkg) || !(await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "settled_ready", undefined, nowUtcMs)).moved) return false;',
            "await accrueSettledPackage(tx, { packageId: pkg._id, weaverId: pkg.assignedWeaverId!,",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/transition.ts", [
    tier2Rule(
      "transition_status_enforces_spec_and_cas",
      "transitionStatus enforces canTransition(spec, from, to) and status+version CAS",
      (c) =>
        inOrder(
          sliceBetween(c, "export async function transitionStatus<", "export async function transitionOrderStatus("),
          [
            "if (!canTransition(spec, from, to)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION,",
            "atomicTransitionStateDoc(",
            "(cur as StatusCollectionDocMap[C]).status === from && (cur as StatusCollectionDocMap[C]).version === expectedVersion",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/config.ts", [
    tier2Rule(
      "settlement_batch_lock_and_checkpoint_hard_protected",
      "settlementBatchLock and ledgerReconcileCheckpoint stay hard-protected in HARD_EXACT_CATEGORY enforced by isHardProtectedConfigKey",
      (c) => {
        const hardExact = sliceBetween(c, "const HARD_EXACT_CATEGORY", "const HARD_PREFIX_CATEGORY");
        return /\bsettlementBatchLock\s*:\s*["']lease["']/.test(hardExact)
          && /\bledgerReconcileCheckpoint\s*:\s*(?:["']system_internal["']|SYS\b)/.test(hardExact)
          && inOrder(sliceBetween(c, "export function classifyReservedConfigKey(", "export function assertConfigWriteAllowed("), [
            "Object.hasOwn(HARD_EXACT_CATEGORY, key)",
            "hardProtected: true",
            "export const isHardProtectedConfigKey = (k: string): boolean => classifyReservedConfigKey(k)?.hardProtected === true;",
          ]);
      },
    ),
    tier2Rule(
      "merge_system_config_blocks_protected_settlement_keys",
      "mergeSystemConfig rejects normal config writes to hard-protected settlement keys via assertConfigWriteAllowed",
      (c) =>
        inOrder(sliceBetween(c, "export function assertConfigWriteAllowed(", "async function upsertConfigDocAtomicRaw("), [
          "if (ordinaryOnly || policy.hardProtected || !updatedBy || !policy.allowedWriters?.includes(updatedBy))",
          "throw new AppError(ERROR_CODES.FORBIDDEN,",
        ])
        && inOrder(
          sliceBetween(c, "export async function mergeSystemConfig(", "export async function getDefaultSampleWarehouseAddress("),
          ["assertConfigWriteAllowed(cleanKey, updatedBy, opts?.ordinaryOnly);"],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/runtime/routes/admin.ts", [
    tier2Rule(
      "admin_export_bank_payout_route_wiring",
      "admin.exportBankPayoutCsv routes through auditedCall to createSettlementBatchAndExportBankCsv with legalEntityId scoping",
      (c) =>
        inOrder(
          sliceBetween(c, '"admin.exportBankPayoutCsv":', '"admin.redownloadBankPayoutCsv":'),
          [
            'auditedCall("exportBankPayoutCsv",',
            "supply.createSettlementBatchAndExportBankCsv(ctx.db, now, bankCryptoSecret,",
            'getConfigString(ctx.db, "finance", "legalEntityId", ctx.legalEntityId)',
          ],
        ),
    ),
    tier2Rule(
      "admin_void_settlement_batch_route_wiring",
      "admin.voidSettlementBatch routes through auditedCall to supply.voidSettlementBatch",
      (c) =>
        inOrder(
          sliceBetween(c, '"admin.voidSettlementBatch":', '"admin.confirmBankPayoutPaid":'),
          [
            'auditedCall("voidSettlementBatch",',
            'supply.voidSettlementBatch(ctx.db, { batchId: asSettlementBatchId(reqS(p, "batchId")), reason: reqS(p, "reason", 500), now })',
          ],
        ),
    ),
    tier2Rule(
      "admin_confirm_bank_payout_paid_route_wiring",
      "admin.confirmBankPayoutPaid parses and forwards failedWeaverIds and failReasons to supply.confirmSettlementBatchPaid",
      (c) =>
        inOrder(
          sliceBetween(c, '"admin.confirmBankPayoutPaid":', '"admin.resolveRefund":'),
          [
            'auditedAdmin("confirmBankPayoutPaid",',
            "const { batchId, failedWeaverIds, failReasons } = adminConsole.parseConfirmBankPayoutPaidArgs(p);",
            "supply.confirmSettlementBatchPaid(ctx.db, batchId, now, failedWeaverIds !== undefined || failReasons !== undefined ? { failedWeaverIds, failReasons } : undefined)",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/services/adminConsoleService.ts", [
    tier2Rule(
      "parse_confirm_bank_payout_paid_args_preserves_failed_weavers",
      "parseConfirmBankPayoutPaidArgs preserves batchId, failedWeaverIds, and failReasons",
      (c) =>
        inOrder(
          sliceBetween(c, "export function parseConfirmBankPayoutPaidArgs(", "export function parseGenerateBagStickersArgs("),
          [
            'const batchId = asSettlementBatchId(reqS(p.batchId, "batchId", 80)),',
            'failedWeaverIds = p.failedWeaverIds !== undefined ? optSA(p.failedWeaverIds, "failedWeaverIds", 500, 80)?.map((id) => asUserId(id)) : undefined;',
            "const failReasons =",
            "return compact({ batchId, failedWeaverIds, failReasons });",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/runtime/routes/system.ts", [
    tier2Rule(
      "daily_settle_helper_wires_sweep_settle",
      "runDailySettle wires executeDailySettleAndReconcile to fulfillment.sweepSettleEligiblePackages",
      (c) =>
        inOrder(
          sliceBetween(c, "const runDailySettle =", "const runDailyDue ="),
          [
            "systemOps.executeDailySettleAndReconcile(ctx.db, {",
            "sweepSettle: () => fulfillment.sweepSettleEligiblePackages(ctx.db, now)",
          ],
        ),
    ),
    tier2Rule(
      "cron_daily_settle_route_wires_tracked_job",
      "cron.dailySettleAndReconcile runs under cronRoute + runTrackedCronJob and escalates settle failures or ledger mismatches",
      (c) =>
        inOrder(
          sliceBetween(c, '"cron.dailySettleAndReconcile":', '"cron.dailyDueAndStockAlert":'),
          [
            "cronRoute(",
            "systemOps.runTrackedCronJob(ctx.db, {",
            'jobKey: "dailySettleAndReconcile"',
            "r.failedCount > 0 ?",
            "r.mismatches.length > 0 ?",
            "() => runDailySettle(ctx, now, p.forceFullScan === true)",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/services/systemOpsService.ts", [
    tier2Rule(
      "execute_daily_settle_runs_sweep_and_ledger_reconcile",
      "executeDailySettleAndReconcile sweeps 7d-eligible packages, runs reconcileAllWeaverAccounts, and alerts on mismatches or failures",
      (c) =>
        inOrder(
          sliceBetween(c, "export async function executeDailySettleAndReconcile<", "export async function executeDailyDueAndStockAlert<"),
          [
            "settle = await opts.sweepSettle();",
            "const rec = await reconcileAllWeaverAccounts(db, undefined, { incremental: true, nowUtcMs: now, forceFullScan: opts.forceFullScan });",
            "const hasRec = !rec.ok || rec.mismatches.length > 0, hasSettleFail = settle.failedCount > 0;",
            "if (hasRec || hasSettleFail) {",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/worldInvariants.ts", [
    tier2Rule(
      "law1_checks_double_entry_replay_and_active_batch_uniqueness",
      "checkLaw1LedgerAndSettlements enforces balanced ledger lines, snapshot==replay, and unique active settlement batch per package",
      (c) =>
        inOrder(
          sliceBetween(c, "function checkLaw1LedgerAndSettlements(", "function checkLaw2ReadyStock("),
          [
            "if (!lineInvalid && (!Number.isSafeInteger(totalDebit) || !Number.isSafeInteger(totalCredit) || totalDebit !== totalCredit || totalDebit <= 0))",
            "if (snapYarn !== calc.yarn || snapPayable !== calc.payable || snapDeposit !== calc.deposit || snapPrepaidYarn !== calc.prepaidYarn)",
            'if (batch.status === "voided") continue;',
            'if (item.status === "failed") continue;',
            "if (prev !== undefined) {",
            "violations.push(`Law1: package ${pkgId} appears in multiple active settlement batches",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/inMemoryDb.ts", [
    tier2Rule(
      "in_memory_db_insert_and_atomic_update_cas",
      "MemoryDocBase insertDoc rejects duplicates and atomicUpdateDoc evaluates guard on frozen snapshot before mutate",
      (c) =>
        inOrder(
          sliceBetween(c, "class MemoryDocBase {", "const WORLD_INVARIANT_COLLECTIONS"),
          [
            "protected async insertDoc<",
            "if (this.ops.read(col, doc._id) !== null) return { inserted: false };",
            "protected async atomicUpdateDoc<",
            "if (!existing) return { updated: false, doc: null };",
            "if (!guard(deepFreeze(structuredClone(existing)))) return { updated: false, doc: structuredClone(existing) };",
            "const next = mutate(structuredClone(existing));",
          ],
        ),
    ),
  ]),
]);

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
  syncCommit: SYNC_COMMIT,
  syncCoveredSha256: SYNC_COVERED_SHA256,
  coveredFiles: COVERED_FILES,
  tier1AllowedSupportImports: TIER1_ALLOWED_SUPPORT_IMPORTS,
  tier2ShellGuards: TIER2_SHELL_GUARDS,
  requiredMainInvariants: REQUIRED_MAIN_INVARIANTS,
  mutantExpectations: MUTANT_EXPECTATIONS,
  scanModuleSpecifiers: scanJsTsModuleSpecifiers,
  checkSany: true,
  allowBootstrap: true,
  allowCfgOnly: true,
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

export function checkTier2ShellGuards(rootDir = ROOT) {
  return checkTier2ShellGuardsCommon(rootDir, TIER2_SHELL_GUARDS);
}

export function computeCoveredFilesHash(
  rootDir = ROOT,
  effectiveCoveredFiles = collectEffectivePayoutSettlementCoveredFiles(rootDir),
) {
  return computeCoveredFilesHashCommon(rootDir, effectiveCoveredFiles);
}

export function runSanySyntaxCheck(rootDir = ROOT, opts = {}) {
  return runSanySyntaxCheckCommon(rootDir, RUNNER_CONFIG, opts);
}

export function checkSkillSyncParity(rootDir = ROOT, syncCommit = SYNC_COMMIT, opts = {}) {
  return checkSkillSyncParityCommon(rootDir, RUNNER_CONFIG, syncCommit, opts);
}

export function evaluatePayoutSettlementDrift(opts = {}) {
  return evaluateFormalDriftCommon(RUNNER_CONFIG, opts);
}

export function runPayoutSettlementCheck(opts = {}) {
  return runFormalCheck(RUNNER_CONFIG, opts);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  runFormalCli(RUNNER_CONFIG)
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`[error] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
