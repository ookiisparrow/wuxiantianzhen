#!/usr/bin/env node
/**
 * Formal verification runner for:
 *   抖店发件 WAL × 售后退单撤件 × 换快递 (DispatchReship.tla)
 *
 * Usage:
 *   npm run formal:dispatch-reship
 *   node scripts/formal/check-dispatch-reship.mjs [--bootstrap-only] [--drift-only] [--allow-drift] [--main-only] [--mutant <name>] [--trace]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lexJsTs, scanJsTsModuleSpecifiers } from "../audit/js-lexer.mjs";
import { TLA_JAR_SHA256 } from "./java-locator.mjs";
import {
  checkSkillSyncParity as checkSkillSyncParityCommon,
  checkTier1Sidecars,
  checkTier2ShellGuards as checkTier2ShellGuardsCommon,
  collectEffectiveCoveredFiles as collectEffectiveCoveredFilesCommon,
  computeCoveredFilesHash as computeCoveredFilesHashCommon,
  evaluateFormalDrift as evaluateFormalDriftCommon,
  inOrder,
  readInvariantsFromCfg,
  runFormalCli,
  stripTlaComments,
  validateMainInvariants as validateMainInvariantsCommon,
  validateMutantConfigs as validateMutantConfigsCommon,
} from "./formal-runner-common.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_REL_DIR = "formal/dispatch-reship";
const SPEC_FILENAME = "DispatchReship.tla";
const MAIN_CFG_FILENAME = "DispatchReship.cfg";
const SKILL_REL = ".agents/skills/verify-dispatch-reship-formal/SKILL.md";
const TLA_SHA256 = TLA_JAR_SHA256;

// Keep SYNC_COMMIT, SYNC_COVERED_SHA256, and COVERED_FILES (Tier-1) in sync with .agents/skills/verify-dispatch-reship-formal/SKILL.md
export const SYNC_COMMIT = "7d6be97";
export const SYNC_COVERED_SHA256 = "5de54852d45a1e181deeb12b04f688295df8b5e44f2d53c99cc34fc31d8484b6";
export const COVERED_FILES = Object.freeze([
  "packages/shared/src/shippingSchedule.ts",
  "packages/workstation/src/ego/bookingOutcome.ts",
  "packages/workstation/src/kernel/dispatchReship.kernel.ts",
  "packages/cloud/src/services/douyinCsv/reshipAndReset.ts",
  "packages/cloud/src/services/douyinCsv/logisticsSync.ts",
  "packages/cloud/src/services/douyinCsv/dispatchQueue.ts",
  "packages/cloud/src/services/douyinCsv.ts",
  "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts",
  "formal/dispatch-reship/DispatchReship.tla",
  "formal/dispatch-reship/DispatchReship.cfg",
]);

// Explicit direct-import allowlist for Tier-1 files (fail-closed sidecar guard):
// any newly added local sidecar imported by a Tier-1 file trips drift immediately
// unless formally audited into COVERED_FILES or added here.
export const TIER1_ALLOWED_SUPPORT_IMPORTS = Object.freeze(
  new Set([
    "packages/shared/src/businessClock.ts",
    "packages/shared/src/clientPrimitives.ts",
    "packages/shared/src/collections.ts",
    "packages/shared/src/cst.ts",
    "packages/shared/src/doudian/bizCode.ts",
    "packages/shared/src/doudian/csvParsers.ts",
    "packages/shared/src/doudian/extractors.ts",
    "packages/shared/src/doudian/orderIdentity.ts",
    "packages/shared/src/doudian/packageAftersale.ts",
    "packages/shared/src/doudian/rulesCore.ts",
    "packages/shared/src/doudian/types.ts",
    "packages/shared/src/errors.ts",
    "packages/shared/src/ids.ts",
    "packages/shared/src/money.ts",
    "packages/shared/src/regions.ts",
    "packages/shared/src/schemas.ts",
    "packages/shared/src/stateWatch.ts",
    "packages/shared/src/status.ts",
    "packages/workstation/src/fsUtils.ts",
    "packages/workstation/src/outcome.ts",
    "packages/workstation/src/rules/doudianRiskRules.ts",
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

// Tier-2 lexical shell invariants across all 11 imperative shells (comment-stripped via lexJsTs).
export const TIER2_SHELL_GUARDS = Object.freeze([
  {
    file: "packages/workstation/src/drivers/dispatchWalReconciler.ts",
    invariants: Object.freeze([
      {
        id: "extract_failed_logistics_cas_fallback",
        description: "casConflictIds without casConflictExternalOrderIds marks entire chunk failed",
        check: (c) => /casPkgIds\.length\s*>\s*0\s*&&\s*casExternal\.length\s*===\s*0/.test(c) && /failedExternalOrderIds\.add\s*\(\s*clean\s*\)/.test(c),
      },
      {
        id: "phase_a1_before_a2_before_b",
        description: "WAL reconcile runs Phase A1 recordAutoReship before Phase A2 importDouyinLogistics before Phase B captureParcelCenter",
        check: (c) => inOrder(c, ['"admin.recordAutoReship"', '"admin.importDouyinLogistics"', "deps.captureParcelCenter("]),
      },
      {
        id: "truncated_capture_fail_closed_throw",
        description: "Truncated parcel capture throws Fail-Closed instead of clearing WAL",
        check: (c) => /if\s*\(\s*cap\.truncated\s*\)\s*\{\s*throw\s+new\s+Error\s*\(/.test(c),
      },
      {
        id: "G_PreGateWalReconcile_polarity",
        description: "WAL reconcile early-return requires !forceReconcile && !hasSubmittingDispatchCheckpoint(walPath)",
        check: (c) => /if\s*\(\s*!forceReconcile\s*&&\s*!hasSubmittingDispatchCheckpoint\s*\(\s*walPath\s*\)\s*\)\s*return\s*;/.test(c),
      },
      {
        id: "G_WalStuckFailClosed_persist_remaining_no_wipe",
        description: "WAL reconcile persists postDecision.remainingCheckpoints and never wipes WAL with [] before DispatchWalStuckError",
        check: (c) =>
          /if\s*\(\s*walPath\s*\)\s*\{\s*saveDispatchCheckpoints\s*\(\s*walPath\s*,\s*postDecision\.remainingCheckpoints\s*\)\s*;\s*\}/.test(c)
          && !/saveDispatchCheckpoints\s*\(\s*[^,]+,\s*\[\s*\]/.test(c)
          && inOrder(c, [
            "saveDispatchCheckpoints(walPath, postDecision.remainingCheckpoints)",
            "throw new DispatchWalStuckError(postDecision.stuckEntries)",
          ]),
      },
      {
        id: "G_WalStuckFailClosed_throw",
        description: "Unresolved WAL checkpoints throw DispatchWalStuckError (Fail-Closed)",
        check: (c) => /if\s*\(\s*postDecision\.kind\s*===\s*["']stuck["']\s*\)\s*\{\s*throw\s+new\s+DispatchWalStuckError\s*\(\s*postDecision\.stuckEntries\s*\)/.test(c),
      },
    ]),
  },
  {
    file: "packages/workstation/src/drivers/egoCdpDriver.ts",
    invariants: Object.freeze([
      {
        id: "with_browser_lock_asserts_owned_token",
        description: "withBrowserLock verifies caller lockToken or serializes via runExclusive",
        check: (c) => /this\.browserSession\.assertOwnedLockToken\s*\(\s*providedToken\s*,\s*opName\s*\)/.test(c) && /this\.browserSession\.runExclusive\s*\(\s*opName\s*,\s*fn\s*\)/.test(c),
      },
      {
        id: "cancel_pickup_asserts_owned_token",
        description: "cancelScheduledPickup requires an owned BrowserLockToken",
        check: (c) => /this\.browserSession\.assertOwnedLockToken\s*\(\s*params\.lockToken\s*,\s*["']cancelScheduledPickup["']\s*\)/.test(c),
      },
      {
        id: "dispatch_and_reship_use_browser_lock",
        description: "executeDispatchWave and executeAutoReshipTasks serialize under withBrowserLock",
        check: (c) => /this\.withBrowserLock\s*\(\s*["']dispatch_wave["']/.test(c) && /this\.withBrowserLock\s*\(\s*["']auto_reship["']/.test(c),
      },
    ]),
  },
  {
    file: "packages/workstation/src/writers/dispatchWriter.ts",
    invariants: Object.freeze([
      {
        id: "assert_browser_lock_token",
        description: "runDispatchWaveWriter asserts owned BrowserLockToken",
        check: (c) => /assertBrowserLockToken\s*\(\s*opts\.lockToken\s*,\s*["']runDispatchWaveWriter["']\s*\)/.test(c),
      },
      {
        id: "on_before_submit_before_exec",
        description: "WAL onBeforeWeaverSubmit hook runs prior to submit in both direct and pipelined modes",
        check: (c) => inOrder(c, ["opts.onBeforeWeaverSubmit?.(submitHookInfo)", "opts.transport.executeOnlinePostGroup("]) && /beforeSubmitClick\s*:[\s\S]{0,400}opts\.onBeforeWeaverSubmit\?\.\(\s*submitHookInfo\s*\)[\s\S]{0,120}beforeSubmitCalled\s*=\s*true/.test(c),
      },
      {
        id: "ambiguous_guard_prevents_wal_clear",
        description: "onWeaverNotSubmitted never clears WAL when booking outcome is ambiguous/unknown",
        check: (c) => /const\s+isAmbiguous\s*=\s*Boolean\s*\(\s*exec\.ambiguous\s*\)\s*\|\|\s*execOutcome\.status\s*===\s*["']unknown["']/.test(c) && /if\s*\(\s*beforeSubmitCalled\s*&&\s*!isAmbiguous\s*\)\s*\{\s*await\s+opts\.onWeaverNotSubmitted\?\.\(\s*submitHookInfo\s*\)/.test(c),
      },
      {
        id: "uncertain_or_ambiguous_halts_wave",
        description: "Uncertain post-submit errors and ambiguous results halt the wave Fail-Closed",
        check: (c) => /if\s*\(\s*!isUncertainPostSubmit\s*\)\s*\{\s*throw\s+err\s*;\s*\}/.test(c) && /if\s*\(\s*isAmbiguous\s*\)\s*\{[\s\S]{0,260}haltedEarly\s*=\s*true\s*;\s*break\s*;/.test(c),
      },
    ]),
  },
  {
    file: "packages/workstation/src/stateStore.ts",
    invariants: Object.freeze([
      {
        id: "corrupt_wal_throws_stuck_error",
        description: "Corrupt, non-array, or partially invalid WAL files throw DispatchWalStuckError",
        check: (c) => (c.match(/throw\s+new\s+DispatchWalStuckError\s*\(/g) ?? []).length >= 3 && /valid\.length\s*!==\s*parsed\.length/.test(c),
      },
      {
        id: "save_checkpoints_throw_on_error",
        description: "saveDispatchCheckpoints persists atomically with throwOnError: true",
        check: (c) => /function\s+saveDispatchCheckpoints[\s\S]{0,260}writeFileAtomic0600\s*\([^;]*throwOnError\s*:\s*true/.test(c),
      },
      {
        id: "has_submitting_catch_fail_closed",
        description: "hasSubmittingDispatchCheckpoint checks submitting/pending_waybill_upload and returns true on error",
        check: (c) => /function\s+hasSubmittingDispatchCheckpoint[\s\S]{0,260}c\.status\s*===\s*["']submitting["']\s*\|\|\s*c\.status\s*===\s*["']pending_waybill_upload["'][\s\S]{0,240}catch\s*\([^)]*\)\s*\{[\s\S]{0,200}return\s+true\s*;/.test(c),
      },
    ]),
  },
  {
    file: "packages/cloud/src/services/fulfillment.ts",
    invariants: Object.freeze([
      {
        id: "noshow_checks_aftersale_freeze",
        description: "weaverReportCourierNoShow blocks auto-reship while aftersale freeze is active",
        check: (c) => /if\s*\(\s*hasActiveAftersaleFreeze\s*\(\s*pkg\s*\)\s*\)\s*throw\s+new\s+AppError\s*\(/.test(c),
      },
      {
        id: "noshow_enforces_auto_reship_max_count",
        description: "weaverReportCourierNoShow enforces AUTO_RESHIP_MAX_COUNT ceiling",
        check: (c) => /if\s*\(\s*\(\s*ship\.autoReshipCount\s*\?\?\s*0\s*\)\s*>=\s*AUTO_RESHIP_MAX_COUNT\s*\)/.test(c),
      },
      {
        id: "noshow_requires_pickup_scheduled",
        description: "weaverReportCourierNoShow requires pickup_scheduled status on check and CAS patch",
        check: (c) => /ship\.status\s*!==\s*["']pickup_scheduled["']/.test(c) && /mustCasPatchDoc\s*\([^;]*\(\s*cur\s*\)\s*=>\s*cur\.status\s*===\s*["']pickup_scheduled["']/.test(c),
      },
    ]),
  },
  {
    file: "packages/workstation/src/drivers/cdpAutoReshipOps.ts",
    invariants: Object.freeze([
      {
        id: "G_PreGateWalReconcile_reship",
        description: "Auto-reship reconciles pending WAL with positive checkpoint polarity before fetching copilot snapshot",
        check: (c) =>
          inOrder(c, [
            /if\s*\(\s*deps\.hasPendingDispatchCheckpoint\s*\(\s*\)\s*\|\|\s*hasSubmittingDispatchCheckpoint\s*\(\s*deps\.walPath\s*\)\s*\)\s*(?:\{\s*)?await\s+deps\.reconcilePendingDispatchWal\s*\(\s*false\s*\)\s*;/,
            '"admin.getCopilotStateSnapshot"',
          ]),
      },
      {
        id: "G_ReshipLiveRefundCheck",
        description: "Auto-reship passes matchedRows.length and unrecognizedAftersaleStatusCount to decideAutoReshipPreCancelGate and stops on block_before_cancel before cancelling old pickup",
        check: (c) =>
          /if\s*\(\s*aftersaleGate\.kind\s*===\s*["']block_before_cancel["']\s*\)\s*\{[\s\S]{0,600}\bcontinue\s*;/.test(c)
          && inOrder(c, [
            /const\s+aftersaleGate\s*=\s*decideAutoReshipPreCancelGate\s*\(\s*\{(?=[^}]*\bunrecognizedAftersaleStatusCount\s*(?:,|\}|:\s*unrecognizedAftersaleStatusCount\s*[,}]))(?=[^}]*\bmatchedActiveRefundCount\s*:\s*matchedRows\.length\s*[,}])[^}]*\}\s*\)/,
            /aftersaleGate\.kind\s*===\s*["']block_before_cancel["']/,
            "await deps.cancelScheduledPickup(",
          ]),
      },
      {
        id: "G_ReshipCancelBeforeBook_ordering",
        description: "Auto-reship cancels old pickup and evaluates post-cancel gate before booking new waybill",
        check: (c) => inOrder(c, ["await deps.cancelScheduledPickup(", "decideAutoReshipPostCancelStep(", "await deps.transport.executeOnlinePostGroup("]),
      },
      {
        id: "G_ReshipCancelBeforeBook_fail_cancel_stops",
        description: "fail_cancel branch continues loop without booking a replacement waybill",
        check: (c) => /if\s*\(\s*postCancelStep\.kind\s*===\s*["']fail_cancel["']\s*\)\s*\{[\s\S]{0,420}\bcontinue\s*;/.test(c),
      },
      {
        id: "reship_wal_submitting_and_pending_upload",
        description: "Auto-reship persists submitting before click and pending_waybill_upload before recordAutoReship",
        check: (c) => /beforeSubmitClick\s*:[\s\S]{0,500}status\s*:\s*["']submitting["']/.test(c) && inOrder(c, ['status: "pending_waybill_upload"', '"admin.recordAutoReship"']),
      },
      {
        id: "reship_rollback_cancel_on_invalid_state",
        description: "INVALID_STATE_TRANSITION triggers rollback cancel and clears WAL only when cancelled",
        check: (c) => /\/INVALID_STATE_TRANSITION[^/]*\/\.test\s*\(\s*errMsg\s*\(\s*err\s*\)\s*\)/.test(c) && /cancelNewRes\s*=\s*await\s+deps\.cancelScheduledPickup\s*\(/.test(c) && /cancelNewRes\?\.\s*outcome\s*===\s*["']cancelled["']\s*&&\s*deps\.walPath/.test(c),
      },
    ]),
  },
  {
    file: "packages/workstation/src/drivers/cdpDispatchWaveOps.ts",
    invariants: Object.freeze([
      {
        id: "G_PreGateWalReconcile_wave",
        description: "Dispatch wave reconciles pending WAL before fetching queue or invoking writer",
        check: (c) => inOrder(c, ["await deps.reconcilePendingDispatchWal(", "fetchQueue()", "runDispatchWaveWriter("]),
      },
      {
        id: "wave_wal_submitting_before_submit",
        description: "onBeforeWeaverSubmit persists submitting WAL checkpoint",
        check: (c) => /onBeforeWeaverSubmit\s*:[\s\S]{0,400}upsertDispatchCheckpoint\s*\([\s\S]{0,300}status\s*:\s*["']submitting["']/.test(c),
      },
      {
        id: "wave_not_submitted_only_clears_submitting",
        description: "onWeaverNotSubmitted removes checkpoint only when status === submitting",
        check: (c) => /onWeaverNotSubmitted\s*:[\s\S]{0,500}if\s*\(\s*existing\?\.\s*status\s*===\s*["']submitting["']\s*\)\s*\{\s*removeDispatchCheckpoint\s*\(/.test(c),
      },
      {
        id: "wave_after_submit_writes_pending_upload_and_uses_cas_check",
        description: "onAfterWeaverSubmitted writes pending_waybill_upload and verifies CAS conflict flags",
        check: (c) => /extractFailedLogisticsImportIds\s*\(/.test(c) && /!parsed\.hasAnyCasConflict/.test(c) && /status\s*:\s*["']pending_waybill_upload["']/.test(c),
      },
    ]),
  },
  {
    file: "packages/workstation/src/engine/cruiseAndStockOps.ts",
    invariants: Object.freeze([
      {
        id: "G_PreGateWalReconcile_autocancel",
        description: "processPendingAutoCancelsOp reconciles pending WAL with positive checkpoint polarity before reading admin.overview",
        check: (c) =>
          inOrder(c, [
            /if\s*\(\s*st\.config\.channelDriver\s*===\s*["']ego_cdp["']\s*&&\s*deps\.opts\.egoDriver\.hasPendingDispatchCheckpoint\s*\(\s*\)\s*\)\s*(?:\{\s*)?await\s+deps\.opts\.egoDriver\.reconcilePendingDispatchWal\s*\(\s*false\s*\)\s*;/,
            '"admin.overview"',
          ]),
      },
      {
        id: "autocancel_confirms_cloud_and_alerts_failures",
        description: "Auto-cancel reports outcome via confirmDouyinPickupCancelled and alerts on picked_up/failed",
        check: (c) => /["']admin\.confirmDouyinPickupCancelled["']/.test(c) && /["']auto_cancel_picked_up["']/.test(c) && /["']auto_cancel_failed["']/.test(c),
      },
      {
        id: "autoreship_alerts_wal_stuck_and_failures",
        description: "runAutoReshipIfEligibleOp alerts on pending WAL, DispatchWalStuckError, and reship failures",
        check: (c) => /res\.pendingWalEntries\?\.\s*length/.test(c) && /err\s+instanceof\s+DispatchWalStuckError/.test(c) && /["']dispatch_wal_stuck["']/.test(c) && /["']auto_reship_failed["']/.test(c),
      },
    ]),
  },
  {
    file: "packages/workstation/src/drivers/cdpCatalogAndPullOps.ts",
    invariants: Object.freeze([
      {
        id: "G_PreGateWalReconcile_pull",
        description: "pullOrdersAndAftersalesOp reconciles pending WAL with positive checkpoint polarity before delta probe / order pull",
        check: (c) =>
          inOrder(c, [
            /if\s*\(\s*!opts\?\.\s*skipPrePullWalReconcile\s*&&\s*deps\.hasPendingDispatchCheckpoint\s*\(\s*\)\s*\)\s*(?:\{\s*)?await\s+deps\.reconcilePendingDispatchWal\s*\(\s*false\s*\)\s*;/,
            "deps.transport.runDeltaProbe",
          ]),
      },
      {
        id: "post_parcel_import_wal_reconcile",
        description: "reconcileParcelsAndBillsOp extracts failed IDs and runs reconcileWalAfterParcelsImport",
        check: (c) => inOrder(c, ["extractFailedLogisticsImportIds(", "await reconcileWalAfterParcelsImport("]),
      },
    ]),
  },
  {
    file: "packages/workstation/src/server/cloudHttpClient.ts",
    invariants: Object.freeze([
      {
        id: "error_includes_code_bracket_prefix",
        description: "HTTP error message retains [${json.code ?? \"CLOUD_ERR\"}] bracket prefix for INVALID_STATE_TRANSITION matching",
        check: (c) => /new\s+Error\s*\(\s*`\[\$\{\s*json\.code\s*\?\?\s*["']CLOUD_ERR["']\s*\}\]\s*\$\{\s*json\.message\b/.test(c),
      },
      {
        id: "extract_cloud_error_parses_bracket_prefix",
        description: "extractCloudErrorInfo preserves leading [CODE] bracket parser",
        check: (c) => /\/\^\\s\*\\\[\(\[A-Z0-9_\]\+\)\\\]\\s\*\(\.\*\)\$\/i/.test(c),
      },
    ]),
  },
  {
    file: "packages/cloud/src/services/adminConsoleService.ts",
    invariants: Object.freeze([
      {
        id: "aftersale_cases_synthesizes_orphan_pickup_cancel",
        description: "admin.overview synthesizes cancel_pickup_pending for cancelled douyin_online packages still in pickup_scheduled",
        check: (c) => /db\.findWhere<ShipmentDoc>\s*\(\s*C\.SHIPMENTS\s*,\s*\{\s*status\s*:\s*["']pickup_scheduled["']\s*\}\s*\)/.test(c) && /p\.channel\s*===\s*["']douyin_online["']\s*&&\s*\(\s*p\.status\s*===\s*["']cancelled_full["']\s*\|\|\s*p\.status\s*===\s*["']cancelled_made["']\s*\|\|\s*Boolean\s*\(\s*p\.earlyRefundPendingAt\s*\)\s*\)/.test(c) && /aftersaleState\s*:\s*["']cancel_pickup_pending["']/.test(c),
      },
    ]),
  },
]);

export const REQUIRED_MAIN_INVARIANTS = Object.freeze([
  "TypeOK",
  "NoSilentLiveBooking",
  "AtMostOneLiveBooking",
]);

const EXPECTED_MAIN_VIOLATIONS = new Set([]);

export const MUTANT_EXPECTATIONS = Object.freeze({
  no_wal_stuck_fail_closed: ["NoSilentLiveBooking", "AtMostOneLiveBooking"],
  no_cancelled_live_track_alert: ["NoSilentLiveBooking"],
  no_pre_gate_wal_reconcile: ["AtMostOneLiveBooking"],
  no_reship_cancel_before_book: ["AtMostOneLiveBooking"],
  no_skip_voided_track_on_active: ["NoSilentLiveBooking"],
});

export function checkModelConstantParity(rootDir = ROOT) {
  const mismatches = [];
  const schedPath = path.join(rootDir, "packages/shared/src/shippingSchedule.ts");
  const tlaPath = path.join(rootDir, "formal/dispatch-reship/DispatchReship.tla");
  if (!fs.existsSync(schedPath) || !fs.existsSync(tlaPath)) {
    mismatches.push("Missing shippingSchedule.ts or DispatchReship.tla for constant parity check");
    return mismatches;
  }
  const schedCode = lexJsTs(fs.readFileSync(schedPath, "utf8")).codeNoComments;
  const tlaCode = stripTlaComments(fs.readFileSync(tlaPath, "utf8"));
  const codeMatch = schedCode.match(/export\s+const\s+AUTO_RESHIP_MAX_COUNT(?:\s*:\s*[^=]+)?\s*=\s*(\d+)(?:\s+as\s+const)?\s*;/);
  const tlaRangeMatches = [...tlaCode.matchAll(/reshipCount\s*\\in\s*0\.\.(\d+)/g)].map((m) => Number(m[1]));
  const tlaGuardMatches = [...tlaCode.matchAll(/reshipCount\s*<\s*(\d+)/g)].map((m) => Number(m[1]));

  if (!codeMatch) {
    mismatches.push("Could not parse AUTO_RESHIP_MAX_COUNT from packages/shared/src/shippingSchedule.ts");
  } else {
    const codeVal = Number(codeMatch[1]);
    const rangeOk = tlaRangeMatches.length > 0 && tlaRangeMatches.every((v) => v === codeVal);
    const guardOk = tlaGuardMatches.length > 0 && tlaGuardMatches.every((v) => v === codeVal);
    if (!rangeOk || !guardOk) {
      mismatches.push(
        `AUTO_RESHIP_MAX_COUNT mismatch: packages/shared/src/shippingSchedule.ts=${codeVal}, DispatchReship.tla has TypeOK 0..[${tlaRangeMatches.join(",")}] and InAutoReshipQueue <[${tlaGuardMatches.join(",")}] — update DispatchReship.tla and rerun npm run formal:dispatch-reship`,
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
  syncCommit: SYNC_COMMIT,
  syncCoveredSha256: SYNC_COVERED_SHA256,
  coveredFiles: COVERED_FILES,
  tier1AllowedSupportImports: TIER1_ALLOWED_SUPPORT_IMPORTS,
  tier2ShellGuards: TIER2_SHELL_GUARDS,
  requiredMainInvariants: REQUIRED_MAIN_INVARIANTS,
  mutantExpectations: MUTANT_EXPECTATIONS,
  expectedMainViolations: EXPECTED_MAIN_VIOLATIONS,
  scanModuleSpecifiers: scanJsTsModuleSpecifiers,
  checkConstants: checkModelConstantParity,
  checkSany: false,
  verifyListedFilesInSkill: false,
  includeMutantTla: false,
  checkMutantTla: false,
  perInvariantMain: true,
  tlcTimeoutMs: 600_000,
  tlcMaxBuffer: 32 * 1024 * 1024,
  allowBootstrap: true,
  allowCfgOnly: false,
});

export { readInvariantsFromCfg };

export function collectEffectiveCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
  return collectEffectiveCoveredFilesCommon(rootDir, MODEL_REL_DIR, rootFiles, { includeMutantTla: false });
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

export function computeCoveredFilesHash(rootDir = ROOT, effectiveCoveredFiles = collectEffectiveCoveredFiles(rootDir)) {
  return computeCoveredFilesHashCommon(rootDir, effectiveCoveredFiles);
}

export function checkSkillSyncParity(rootDir = ROOT, syncCommit = SYNC_COMMIT, opts = {}) {
  return checkSkillSyncParityCommon(rootDir, RUNNER_CONFIG, syncCommit, opts);
}

export function validateMainInvariants(mainInvs) {
  return validateMainInvariantsCommon(MAIN_CFG_FILENAME, REQUIRED_MAIN_INVARIANTS, mainInvs);
}

export function validateMutantConfigs(mutantsDir, targetMutant = null) {
  return validateMutantConfigsCommon(mutantsDir, MUTANT_EXPECTATIONS, targetMutant, { checkMutantTla: false });
}

export function evaluateFormalDrift(opts = {}) {
  return evaluateFormalDriftCommon(RUNNER_CONFIG, opts);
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
