#!/usr/bin/env node
/**
 * Formal verification runner for:
 *   dispatchTick cron lease x 5-min catch-up watchdog
 *   (formal/cron-lease-watchdog/CronLeaseWatchdog.tla)
 *
 * Usage:
 *   node scripts/formal/check-cron-lease-watchdog.mjs [--bootstrap-only] [--drift-only] [--allow-drift] [--cfg-only] [--main-only] [--mutant <name>] [--trace]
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
const MODEL_REL_DIR = "formal/cron-lease-watchdog";
const SPEC_FILENAME = "CronLeaseWatchdog.tla";
const MAIN_CFG_FILENAME = "CronLeaseWatchdog.cfg";
const SKILL_REL = ".agents/skills/verify-cron-lease-watchdog-formal/SKILL.md";
const TLA_SHA256 = DEFAULT_TLA_SHA256;

export const SYNC_COMMIT = "7ac60bf";
export const SYNC_COVERED_SHA256 = "a10b2e3f098e27a39722d95137589ef8ccbbb3784ffee16e7f094b51d84028f2";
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

export const TIER2_SHELL_GUARDS = Object.freeze([
  tier2Shell("packages/cloud/src/services/dispatch.ts", [
    tier2Rule(
      "dispatch_tick_lock_ttl_3min",
      "dispatchTickLock keeps canonical lock key and 3-minute TTL (180_000ms) aligned with LeaseTTL",
      (c) =>
        /const\s+DISPATCH_TICK_LOCK_ID\s*=\s*["']dispatchTickLock["']\s*;/.test(c)
        && /const\s+DISPATCH_TICK_LOCK_TTL_MS\s*=\s*180_000\s*;/.test(c),
    ),
    tier2Rule(
      "acquire_dispatch_tick_lock_cas_and_ttl_reclaim",
      "acquireDispatchTickLock delegates dispatchTickLock acquire to kit/db.ts acquireConfigLease with 3-minute TTL",
      (c) =>
        inOrder(
          sliceBetween(c, "async function acquireDispatchTickLock(", "async function releaseDispatchTickLock("),
          [
            "acquireConfigLease<DispatchTickLockDoc>(db, {",
            "key: DISPATCH_TICK_LOCK_ID,",
            "holderId,",
            "ttlMs: DISPATCH_TICK_LOCK_TTL_MS,",
            "nowUtcMs: now,",
            "return res.acquired;",
          ],
        ),
    ),
    tier2Rule(
      "release_dispatch_tick_lock_fenced_by_holder",
      "releaseDispatchTickLock delegates holder-fenced release to kit/db.ts releaseConfigLease and clears holderId/expiresAt",
      (c) =>
        inOrder(
          sliceBetween(c, "async function releaseDispatchTickLock(", "const EMPTY_ORDER_IDS_HOLD_REASON"),
          [
            "releaseConfigLease<DispatchTickLockDoc>(db, {",
            "key: DISPATCH_TICK_LOCK_ID,",
            "holderId,",
            "nowUtcMs: now,",
            'holderId: "", expiresAt: 0, value: { holderId: "", expiresAt: 0 }',
          ],
        ),
    ),
    tier2Rule(
      "dispatch_pool_tick_acquires_lock_and_releases_in_finally",
      "dispatchPoolTick acquires dispatchTickLock before dispatchPoolTickLocked and releases it in finally",
      (c) =>
        inOrder(
          sliceBetween(c, "export async function dispatchPoolTick(", "async function dispatchPoolTickLocked("),
          [
            "if (!(await acquireDispatchTickLock(db, lockHolderId, now))) {",
            "lockContended: true",
            "try {",
            "return await dispatchPoolTickLocked(db, params, now);",
            "} finally {",
            "await releaseDispatchTickLock(db, lockHolderId, now);",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/runtime/routes/system.ts", [
    tier2Rule(
      "cron_route_enforces_assert_cron_caller",
      "cronRoute verifies assertCronCaller before executing any scheduled cron handler",
      (c) => inOrder(c, ["const cronRoute =", "await assertCronCaller(rc.ctx, rc.now);", "return fn(rc, p);"]),
    ),
    tier2Rule(
      "cron_dispatch_tick_wired_via_run_dispatch_tick_cron",
      "cron.dispatchTick routes through cronRoute -> systemOps.runDispatchTickCron -> dispatch.dispatchPoolTick",
      (c) =>
        inOrder(c, [
          '"cron.dispatchTick": cronRoute(',
          "systemOps.runDispatchTickCron(ctx.db, { now,",
          "dispatchTick: (params) => dispatch.dispatchPoolTick(ctx.db, params)",
        ]),
    ),
    tier2Rule(
      "cron_five_minute_watchdog_wired_with_dispatch_tick_catchup",
      "cron.fiveMinuteWatchdog routes through cronRoute -> systemOps.runFiveMinuteWatchdog with envStage and runDispatchTick catchup",
      (c) =>
        inOrder(c, [
          '"cron.fiveMinuteWatchdog": cronRoute(',
          "systemOps.runFiveMinuteWatchdog(ctx.db, {",
          "now, requestId, envStage: ctx.envStage,",
          "runDispatchTick: (dc, dispatchWindow) => dispatch.dispatchPoolTick(ctx.db, { nowUtcMs: now,",
          "dispatchWindow })",
        ]),
    ),
    tier2Rule(
      "scheduled_crons_wired_via_run_tracked_cron_job",
      "dailySettleAndReconcile, dailyDueAndStockAlert, and weeklyGovernance all route through cronRoute -> systemOps.runTrackedCronJob",
      (c) =>
        inOrder(c, [
          '"cron.dailySettleAndReconcile": cronRoute(',
          "systemOps.runTrackedCronJob(ctx.db, {",
          'jobKey: "dailySettleAndReconcile"',
          '"cron.dailyDueAndStockAlert": cronRoute(',
          "systemOps.runTrackedCronJob(ctx.db, {",
          'jobKey: "dailyDueAndStockAlert"',
          '"cron.weeklyGovernance": cronRoute(',
          "systemOps.runTrackedCronJob(ctx.db, {",
          'jobKey: "weeklyGovernance"',
        ]),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/resilience.ts", [
    tier2Rule(
      "cron_health_stale_thresholds_preserved",
      "Watchdog and dispatchTick stale health thresholds stay pinned at 20m / 90m / 14h",
      (c) =>
        /export\s+const\s+FIVE_MINUTE_WATCHDOG_STALE_MS\s*=\s*20\s*\*\s*MINUTE_MS\s*;/.test(c)
        && /export\s+const\s+DISPATCH_TICK_STALE_MS\s*=\s*90\s*\*\s*MINUTE_MS\s*;/.test(c)
        && /export\s+const\s+DISPATCH_TICK_OFFHOURS_STALE_MS\s*=\s*14\s*\*\s*HOUR_MS\s*;/.test(c),
    ),
    tier2Rule(
      "health_check_reads_cron_lease_docs_and_escalates_stale_or_failed",
      "runSystemHealthCheck inspects cronJob_dispatchTick & cronJob_fiveMinuteWatchdog and escalates stale/failed/exhausted runs",
      (c) =>
        inOrder(c, [
          "export async function runSystemHealthCheck(",
          'db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dispatchTick")',
          'db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_fiveMinuteWatchdog")',
          "now - wdLastOkAt > FIVE_MINUTE_WATCHDOG_STALE_MS",
          'if (cronDispatchInfo?.status === "failed") {',
          'escalateCloudCrons(failCount >= 3 ? "red" : "yellow",',
          'const dtFailed = cronDispatchInfo.status === "failed";',
          'const dtStaleRunning = cronDispatchInfo.status === "running" && cronDispatchInfo.startedAt !== null && now - cronDispatchInfo.startedAt > 10 * MINUTE_MS;',
          'escalateCloudCrons(failCount >= 3 ? "red" : "yellow",',
          "const dtStaleThreshold = inDispatchWindow ? DISPATCH_TICK_STALE_MS : DISPATCH_TICK_OFFHOURS_STALE_MS;",
          "if (now - effectiveDtLastOk > dtStaleThreshold)",
        ]),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/config.ts", [
    tier2Rule(
      "dispatch_tick_lock_hard_protected",
      "dispatchTickLock stays hard-protected in HARD_EXACT_CATEGORY enforced by isHardProtectedConfigKey",
      (c) =>
        /\bdispatchTickLock\s*:\s*["']lease["']/.test(sliceBetween(c, "const HARD_EXACT_CATEGORY", "const HARD_PREFIX_CATEGORY"))
        && inOrder(sliceBetween(c, "export function classifyReservedConfigKey(", "export function assertConfigWriteAllowed("), [
          "Object.hasOwn(HARD_EXACT_CATEGORY, key)",
          "hardProtected: true",
          "export const isHardProtectedConfigKey = (k: string): boolean => classifyReservedConfigKey(k)?.hardProtected === true;",
        ]),
    ),
    tier2Rule(
      "merge_system_config_blocks_non_cron_lease_and_alert_writes",
      "mergeSystemConfig enforces assertConfigWriteAllowed for dispatchTickLock, cronJob_*, cronFailWebhook_*, and cronExhaustedWebhook_*",
      (c) =>
        inOrder(sliceBetween(c, "export const LEGACY_OUTBOX_CONFIG_PREFIXES", "export type ReservedConfigCategory"), [
          '"cronFailWebhook_"',
          '"cronExhaustedWebhook_"',
        ])
        && inOrder(sliceBetween(c, "const CRON_WRITERS", "async function upsertConfigDocAtomicRaw("), [
          'const CRON_WRITERS = ["system_cron"] as const;',
          '["cronJob_", "lease", CRON_WRITERS]',
          "...LEGACY_OUTBOX_CONFIG_PREFIXES.map((p) => [p, SYS, CRON_WRITERS] as const)",
          "for (const [p, category, allowedWriters] of SCOPED_PREFIX_POLICY)",
          "export function assertConfigWriteAllowed(",
          "if (ordinaryOnly || policy.hardProtected || !updatedBy || !policy.allowedWriters?.includes(updatedBy))",
          "throw new AppError(ERROR_CODES.FORBIDDEN,",
        ])
        && inOrder(
          sliceBetween(c, "export async function mergeSystemConfig(", "export async function getDefaultSampleWarehouseAddress("),
          ["assertConfigWriteAllowed(cleanKey, updatedBy, opts?.ordinaryOnly);"],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/db.ts", [
    tier2Rule(
      "retryable_tx_conflict_classifier_preserved",
      "isRetryableTxConflictError preserves CloudBase/SQL conflict classification for atomicUpdate retries",
      (c) =>
        inOrder(c, [
          "export const isRetryableTxConflictError =",
          "TRANSACTION_CONFLICT|DATABASE_TRANSACTION_CONFLICT",
        ]),
    ),
    tier2Rule(
      "config_lease_sole_entry_cas_ttl_and_holder_fence",
      "kit/db.ts sole config lease entry enforces TTL expiry check (<= now), atomicUpdate -> insert -> retry CAS, active renewal, holder-fenced release, and direct-write rejection",
      (c) =>
        inOrder(
          sliceBetween(c, "export const CRON_JOB_LEASE_PREFIX", "export type StateDocNonStatusPatch<"),
          [
            'export const CRON_JOB_LEASE_PREFIX = "cronJob_" as const;',
            'export const DISPATCH_TICK_LOCK_KEY = "dispatchTickLock" as const;',
            "export const isConfigLeaseKey =",
            "id.startsWith(CRON_JOB_LEASE_PREFIX) || id === DISPATCH_TICK_LOCK_KEY;",
            "export function assertConfigLeaseWriteAllowed(",
            "if (authorizedConfigLeaseKey.getStore() === id) return;",
            "throw new AppError(",
            "ERROR_CODES.FORBIDDEN,",
            "readLeaseExpiry(doc, fallbackTtlMs) <= now;",
            "async function upsertConfigLeaseCas<",
            "raw.atomicUpdate<T>(COLLECTIONS.CONFIG, key, guard, buildDoc)",
            "if ((await raw.insert<T>(COLLECTIONS.CONFIG, fresh)).inserted) return { updated: true, doc: fresh };",
            "return raw.atomicUpdate<T>(COLLECTIONS.CONFIG, key, guard, buildDoc);",
            "export async function acquireConfigLease<",
            "export async function renewConfigLease<",
            "(cur) => readLeaseHolder(cur) === holderId && !isLeaseExpiredOrFree(cur, opts.nowUtcMs, opts.ttlMs),",
            "export async function releaseConfigLease<",
            "(cur) => readLeaseHolder(cur) === holderId,",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/inMemoryDb.ts", [
    tier2Rule(
      "in_memory_db_atomic_update_and_insert_cas_semantics",
      "MemoryDocBase insertDoc enforces duplicate rejection and atomicUpdateDoc freezes and evaluates guard before mutate",
      (c) =>
        inOrder(
          sliceBetween(c, "class MemoryDocBase {", "const WORLD_INVARIANT_COLLECTIONS"),
          [
            "protected async insertDoc<",
            "assertConfigLeaseWriteAllowed(col, doc._id);",
            "if (this.ops.read(col, doc._id) !== null) return { inserted: false };",
            "protected async putDoc<",
            "assertConfigLeaseWriteAllowed(col, doc._id);",
            "protected async atomicUpdateDoc<",
            "assertConfigLeaseWriteAllowed(col, id);",
            "if (!existing) return { updated: false, doc: null };",
            "if (!guard(deepFreeze(structuredClone(existing)))) return { updated: false, doc: structuredClone(existing) };",
            "const next = mutate(structuredClone(existing));",
            "protected async removeDoc(",
            "assertConfigLeaseWriteAllowed(col, id);",
          ],
        ),
    ),
  ]),
]);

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

export function checkTier2ShellGuards(rootDir = ROOT) {
  return checkTier2ShellGuardsCommon(rootDir, TIER2_SHELL_GUARDS);
}

export function computeCoveredFilesHash(
  rootDir = ROOT,
  effectiveCoveredFiles = collectEffectiveCronLeaseCoveredFiles(rootDir),
) {
  return computeCoveredFilesHashCommon(rootDir, effectiveCoveredFiles);
}

export function runSanySyntaxCheck(rootDir = ROOT, opts = {}) {
  return runSanySyntaxCheckCommon(rootDir, RUNNER_CONFIG, opts);
}

export function checkSkillSyncParity(rootDir = ROOT, syncCommit = SYNC_COMMIT, opts = {}) {
  return checkSkillSyncParityCommon(rootDir, RUNNER_CONFIG, syncCommit, opts);
}

export function evaluateCronLeaseWatchdogDrift(opts = {}) {
  return evaluateFormalDriftCommon(RUNNER_CONFIG, opts);
}

export function runCronLeaseWatchdogCheck(opts = {}) {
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
