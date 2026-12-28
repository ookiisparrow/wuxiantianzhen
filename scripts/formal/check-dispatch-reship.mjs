#!/usr/bin/env node
/**
 * Formal verification runner for:
 *   抖店发件 WAL × 售后退单撤件 × 换快递 (DispatchReship.tla)
 *
 * Usage:
 *   npm run formal:dispatch-reship
 *   node scripts/formal/check-dispatch-reship.mjs [--bootstrap-only] [--main-only] [--mutant <name>] [--trace]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { lexJsTs, scanJsTsModuleSpecifiers } from "../audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_DIR = path.join(ROOT, "formal/dispatch-reship");
const SPEC_FILE = path.join(MODEL_DIR, "DispatchReship.tla");
const MAIN_CFG = path.join(MODEL_DIR, "DispatchReship.cfg");
const MUTANTS_DIR = path.join(MODEL_DIR, "mutants");
const TOOLS_DIR = path.join(ROOT, ".tools/formal");
const JDK_DIR = path.join(TOOLS_DIR, "jdk");
const TLA_JAR = path.join(TOOLS_DIR, "tla2tools.jar");
const STATES_DIR = path.join(TOOLS_DIR, "states");

// Keep SYNC_COMMIT, SYNC_COVERED_SHA256, and COVERED_FILES (Tier-1) in sync with .agents/skills/verify-dispatch-reship-formal/SKILL.md
export const SYNC_COMMIT = "685dce1";
export const SYNC_COVERED_SHA256 = "f89a33932e3ca02f9884280d83dda3b879154dd65b86cdeca917b9b3ef1872cb";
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
    "packages/shared/src/cst.ts",
    "packages/shared/src/schemas.ts",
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

function inOrder(code, markers) {
  let pos = 0;
  for (const m of markers) {
    const idx = typeof m === "string" ? code.indexOf(m, pos) : code.slice(pos).search(m) + pos;
    if (idx < pos || (typeof m !== "string" && !m.test(code.slice(pos)))) return false;
    pos = idx + 1;
  }
  return true;
}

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

// Pinned toolchain versions
const JDK_VERSION_TAG = "jdk-21.0.5+11";
const TLA_RELEASE_TAG = "v1.7.4";
const TLA_DOWNLOAD_URL = `https://github.com/tlaplus/tlaplus/releases/download/${TLA_RELEASE_TAG}/tla2tools.jar`;
const TLA_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

// Known findings documented in .agents/skills/verify-dispatch-reship-formal/SKILL.md.
// Updated only when a finding is confirmed against real code or fixed in product code.
const EXPECTED_MAIN_VIOLATIONS = new Set([]);

// Expected invariant violations for each mutant config (filename without .cfg)
export const MUTANT_EXPECTATIONS = Object.freeze({
  no_wal_stuck_fail_closed: ["NoSilentLiveBooking", "AtMostOneLiveBooking"],
  no_cancelled_live_track_alert: ["NoSilentLiveBooking"],
  no_pre_gate_wal_reconcile: ["AtMostOneLiveBooking"],
  no_reship_cancel_before_book: ["AtMostOneLiveBooking"],
  no_skip_voided_track_on_active: ["NoSilentLiveBooking"],
});

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "bootstrap-only": { type: "boolean", default: false },
      "drift-only": { type: "boolean", default: false },
      "allow-drift": { type: "boolean", default: false },
      "main-only": { type: "boolean", default: false },
      trace: { type: "boolean", default: false },
      mutant: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  return {
    bootstrapOnly: Boolean(values["bootstrap-only"]),
    driftOnly: Boolean(values["drift-only"]),
    allowDrift: Boolean(values["allow-drift"]),
    mainOnly: Boolean(values["main-only"]),
    showTrace: Boolean(values.trace),
    onlyMutant: values.mutant ?? null,
  };
}

function parseJavaMajorVersion(javaBin) {
  const res = spawnSync(javaBin, ["-version"], { encoding: "utf8", timeout: 10_000 });
  if (res.status !== 0) return null;
  const text = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
  const m = text.match(/version\s+"(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  const major = Number(m[1]);
  if (major === 1 && m[2]) return Number(m[2]);
  return Number.isFinite(major) ? major : null;
}

function findJavaInDir(dir) {
  if (!fs.existsSync(dir)) return null;
  const candidates = [
    path.join(dir, "bin", process.platform === "win32" ? "java.exe" : "java"),
    path.join(dir, "Contents/Home/bin/java"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = path.join(dir, entry.name);
    for (const rel of [
      path.join("bin", process.platform === "win32" ? "java.exe" : "java"),
      "Contents/Home/bin/java",
    ]) {
      const p = path.join(sub, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

async function downloadFile(url, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.part-${process.pid}`;
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} downloading ${url}`);
    }
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpPath));
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    throw err;
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function mapAdoptiumPlatform() {
  const osMap = { darwin: "mac", linux: "linux", win32: "windows" };
  const archMap = { arm64: "aarch64", x64: "x64" };
  const adoptOs = osMap[process.platform];
  const adoptArch = archMap[process.arch];
  if (!adoptOs || !adoptArch) {
    throw new Error(`Unsupported platform/arch for Adoptium JDK bootstrap: ${process.platform}/${process.arch}`);
  }
  return { adoptOs, adoptArch };
}

async function ensureJava() {
  if (process.env.JAVA_HOME) {
    const candidate = findJavaInDir(process.env.JAVA_HOME);
    const ver = candidate ? parseJavaMajorVersion(candidate) : null;
    if (candidate && ver !== null && ver >= 11) return { bin: candidate, source: `JAVA_HOME (JDK ${ver})` };
  }
  const pathVer = parseJavaMajorVersion("java");
  if (pathVer !== null && pathVer >= 11) {
    return { bin: "java", source: `PATH (JDK ${pathVer})` };
  }
  const localJava = findJavaInDir(JDK_DIR);
  const localVer = localJava ? parseJavaMajorVersion(localJava) : null;
  if (localJava && localVer !== null && localVer >= 11) {
    return { bin: localJava, source: `.tools/formal/jdk (JDK ${localVer})` };
  }

  const { adoptOs, adoptArch } = mapAdoptiumPlatform();
  const ext = adoptOs === "windows" ? "zip" : "tar.gz";
  const url = `https://api.adoptium.net/v3/binary/version/${encodeURIComponent(JDK_VERSION_TAG)}/${adoptOs}/${adoptArch}/jdk/hotspot/normal/eclipse`;
  const archivePath = path.join(TOOLS_DIR, `temurin-${JDK_VERSION_TAG}-${adoptOs}-${adoptArch}.${ext}`);
  console.log(`[bootstrap] Downloading pinned Temurin ${JDK_VERSION_TAG} (${adoptOs}/${adoptArch})...`);
  await downloadFile(url, archivePath);
  fs.rmSync(JDK_DIR, { recursive: true, force: true });
  fs.mkdirSync(JDK_DIR, { recursive: true });
  if (ext === "tar.gz") {
    execFileSync("tar", ["-xzf", archivePath, "-C", JDK_DIR], { stdio: "inherit" });
  } else {
    execFileSync("unzip", ["-q", archivePath, "-d", JDK_DIR], { stdio: "inherit" });
  }
  fs.unlinkSync(archivePath);
  const extracted = findJavaInDir(JDK_DIR);
  const ver = extracted ? parseJavaMajorVersion(extracted) : null;
  if (!extracted || ver === null || ver < 11) {
    throw new Error(`Downloaded JDK in ${JDK_DIR} failed version check`);
  }
  return { bin: extracted, source: `.tools/formal/jdk (${JDK_VERSION_TAG}, JDK ${ver})` };
}

async function ensureTlaJar() {
  if (!fs.existsSync(TLA_JAR)) {
    console.log(`[bootstrap] Downloading pinned tla2tools.jar (${TLA_RELEASE_TAG})...`);
    await downloadFile(TLA_DOWNLOAD_URL, TLA_JAR);
  }
  const actualHash = sha256File(TLA_JAR);
  if (TLA_SHA256 === "PENDING_PIN") {
    console.log(`[bootstrap] tla2tools.jar SHA-256: ${actualHash}`);
  } else if (actualHash !== TLA_SHA256) {
    throw new Error(`tla2tools.jar SHA-256 mismatch!\n  expected: ${TLA_SHA256}\n  actual:   ${actualHash}\nDelete ${TLA_JAR} and retry.`);
  }
  return { jar: TLA_JAR, sha256: actualHash };
}

function stripTlaComments(src) {
  // Strip TLA+ block comments `(* ... *)` and line comments `\* ...`
  return src.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\\\*[^\n]*/g, "");
}

function resolveLocalModule(fromAbs, spec) {
  const base = path.resolve(path.dirname(fromAbs), spec);
  const candidates = [base];
  // NodeNext .js/.mjs/.cjs specifier -> .ts/.mts/.cts source resolution
  if (/\.[cm]?js$/.test(base)) {
    candidates.push(
      base.replace(/\.js$/, ".ts"),
      base.replace(/\.js$/, ".tsx"),
      base.replace(/\.mjs$/, ".mts"),
      base.replace(/\.cjs$/, ".cts"),
    );
  }
  candidates.push(
    `${base}.ts`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.mts"),
    path.join(base, "index.js"),
  );
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

export function collectEffectiveCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
  const seen = new Set(rootFiles);

  // Always track mutant configs on disk so tampering/deleting mutants trips drift
  const mutantsDir = path.join(rootDir, "formal/dispatch-reship/mutants");
  if (fs.existsSync(mutantsDir)) {
    for (const f of fs.readdirSync(mutantsDir).sort()) {
      if (f.endsWith(".cfg")) {
        seen.add(`formal/dispatch-reship/mutants/${f}`);
      }
    }
  }
  return [...seen].sort();
}

export function checkTier1RelativeSidecars(
  rootDir = ROOT,
  rootFiles = COVERED_FILES,
  allowedImports = TIER1_ALLOWED_SUPPORT_IMPORTS,
) {
  const errors = [];
  const tier1Set = new Set(rootFiles);
  for (const rel of [...rootFiles].sort()) {
    if (!/\.(?:[cm]?[tj]s|[tj]sx)$/.test(rel)) continue;
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const scan = scanJsTsModuleSpecifiers(fs.readFileSync(abs, "utf8"), {
      includeRequire: true,
      includeTypeOnly: true,
    });
    if (scan.unresolvableDynamicCount > 0) {
      errors.push(`Tier-1 file ${rel} has unresolvable dynamic import(...) (fail-closed)`);
    }
    for (const s of scan.specifiers) {
      const spec = s.cleanSpec;
      if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
      const resolved = resolveLocalModule(abs, spec);
      if (!resolved) {
        errors.push(`Tier-1 file ${rel} has unresolved relative import "${spec}" (fail-closed)`);
        continue;
      }
      const targetRel = path.relative(rootDir, resolved).replace(/\\/g, "/");
      if (tier1Set.has(targetRel) || allowedImports.has(targetRel)) continue;
      errors.push(
        `Tier-1 file ${rel} imports unlisted local sidecar ${targetRel} — audit it into COVERED_FILES or TIER1_ALLOWED_SUPPORT_IMPORTS`,
      );
    }
  }
  return [...new Set(errors)];
}

export function checkTier2ShellGuards(rootDir = ROOT) {
  const checkedFiles = TIER2_SHELL_GUARDS.map((entry) => entry.file).sort();
  const failures = [];
  for (const entry of TIER2_SHELL_GUARDS) {
    const abs = path.join(rootDir, entry.file);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      failures.push(`${entry.file}: missing Tier-2 shell file`);
      continue;
    }
    const { codeNoComments } = lexJsTs(fs.readFileSync(abs, "utf8"));
    for (const inv of entry.invariants) {
      if (!inv.check(codeNoComments)) {
        failures.push(`${entry.file} [${inv.id}]: ${inv.description}`);
      }
    }
  }
  return { ok: failures.length === 0, checkedFiles, failures };
}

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

export function computeCoveredFilesHash(rootDir = ROOT, effectiveCoveredFiles = collectEffectiveCoveredFiles(rootDir)) {
  const hash = crypto.createHash("sha256");
  for (const rel of [...effectiveCoveredFiles].sort()) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      hash.update(`${rel}\0MISSING\n`);
      continue;
    }
    hash.update(`${rel}\0${sha256File(abs)}\n`);
  }
  return hash.digest("hex");
}

export function checkSkillSyncParity(rootDir = ROOT, syncCommit = SYNC_COMMIT, opts = {}) {
  const skillPath = path.join(rootDir, ".agents/skills/verify-dispatch-reship-formal/SKILL.md");
  if (!fs.existsSync(skillPath)) return [`Missing ${path.relative(rootDir, skillPath)}`];
  const src = fs.readFileSync(skillPath, "utf8");
  const errors = [];
  const m = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COMMIT\*\*[:：]\s*`([0-9a-f]{7,40})`/m);
  if (!m) {
    errors.push("Could not parse anchored `- **SYNC_COMMIT**：`<hash>`` from .agents/skills/verify-dispatch-reship-formal/SKILL.md");
  } else {
    const skillHash = m[1];
    if (opts.skipGit) {
      if (skillHash !== syncCommit) {
        errors.push(`SYNC_COMMIT mismatch: check-dispatch-reship.mjs="${syncCommit}" vs SKILL.md="${skillHash}" — keep both synchronized`);
      }
    } else {
      try {
        const resolvedScript = execFileSync("git", ["rev-parse", "--verify", `${syncCommit}^{commit}`], {
          cwd: rootDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        const resolvedSkill = execFileSync("git", ["rev-parse", "--verify", `${skillHash}^{commit}`], {
          cwd: rootDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        if (resolvedScript !== resolvedSkill) {
          errors.push(
            `SYNC_COMMIT mismatch: check-dispatch-reship.mjs="${syncCommit}" (${resolvedScript.slice(0, 12)}) vs SKILL.md="${skillHash}" (${resolvedSkill.slice(0, 12)}) — keep both synchronized`,
          );
        }
      } catch (err) {
        errors.push(
          `SYNC_COMMIT git resolution failed (script="${syncCommit}", SKILL.md="${skillHash}"): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : SYNC_COVERED_SHA256;
  if (typeof syncCoveredSha256 !== "string" || !/^[0-9a-f]{64}$/.test(syncCoveredSha256)) {
    errors.push(`SYNC_COVERED_SHA256 is missing or invalid ("${String(syncCoveredSha256 ?? "")}") — refusing fail-open`);
  } else {
    const hm = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COVERED_SHA256\*\*[:：]\s*`([0-9a-f]{64})`/m);
    if (!hm) {
      errors.push("Could not parse anchored `- **SYNC_COVERED_SHA256**：`<sha256>`` from .agents/skills/verify-dispatch-reship-formal/SKILL.md");
    } else if (hm[1] !== syncCoveredSha256) {
      errors.push(
        `SYNC_COVERED_SHA256 mismatch: check-dispatch-reship.mjs="${syncCoveredSha256.slice(0, 12)}" vs SKILL.md="${hm[1].slice(0, 12)}" — keep both synchronized`,
      );
    }
  }
  return errors;
}

export function readInvariantsFromCfg(cfgPath) {
  if (!fs.existsSync(cfgPath)) return [];
  const raw = stripTlaComments(fs.readFileSync(cfgPath, "utf8"));
  const lines = raw.split(/\r?\n/);
  const invs = [];
  let inInvariantsBlock = false;
  const CFG_SECTION_RE =
    /^\s*(?:SPECIFICATION|INIT|NEXT|CONSTANTS?|PROPERTIES|PROPERTY|SYMMETRY|VIEW|CONSTRAINTS?|ACTION_CONSTRAINTS?|CHECK_DEADLOCK|POSTCONDITION|ALIAS|INVARIANT|INVARIANTS)\b/;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const singleM = trimmed.match(/^INVARIANT\s+(\w+)/);
    if (singleM) {
      invs.push(singleM[1]);
      inInvariantsBlock = false;
      continue;
    }
    const blockM = trimmed.match(/^INVARIANTS(?:\s+(.*))?$/);
    if (blockM) {
      inInvariantsBlock = true;
      const rest = (blockM[1] ?? "").trim();
      if (rest) {
        for (const tok of rest.split(/\s+/)) {
          if (/^\w+$/.test(tok)) invs.push(tok);
        }
      }
      continue;
    }
    if (CFG_SECTION_RE.test(trimmed)) {
      inInvariantsBlock = false;
      continue;
    }
    if (inInvariantsBlock) {
      for (const tok of trimmed.split(/\s+/)) {
        if (/^\w+$/.test(tok)) invs.push(tok);
      }
    }
  }
  return [...new Set(invs)];
}

export function validateMainInvariants(mainInvs) {
  const errors = [];
  if (mainInvs.length === 0) {
    errors.push("DispatchReship.cfg declares 0 invariants — refusing silent pass");
  }
  for (const req of REQUIRED_MAIN_INVARIANTS) {
    if (!mainInvs.includes(req)) {
      errors.push(`DispatchReship.cfg missing required invariant '${req}' (found: [${mainInvs.join(", ")}])`);
    }
  }
  return errors;
}

export function validateMutantConfigs(mutantsDir, targetMutant = null) {
  const errors = [];
  if (!fs.existsSync(mutantsDir)) {
    return { ok: false, files: [], errors: [`Missing mutants directory: ${mutantsDir}`] };
  }
  const allCfgFiles = fs
    .readdirSync(mutantsDir)
    .filter((f) => f.endsWith(".cfg"))
    .sort();
  if (targetMutant) {
    const matched = allCfgFiles.filter((f) => f === `${targetMutant}.cfg` || f === targetMutant);
    if (matched.length === 0) {
      errors.push(`--mutant '${targetMutant}' matched 0 mutant configs in ${mutantsDir}`);
    }
    return { ok: errors.length === 0, files: matched, errors };
  }
  const presentNames = new Set(allCfgFiles.map((f) => f.replace(/\.cfg$/, "")));
  for (const expectedName of Object.keys(MUTANT_EXPECTATIONS)) {
    if (!presentNames.has(expectedName)) {
      errors.push(`Missing required mutant config '${expectedName}.cfg' in ${mutantsDir}`);
    }
  }
  if (allCfgFiles.length === 0) {
    errors.push(`No mutant .cfg files found in ${mutantsDir}`);
  }
  return { ok: errors.length === 0, files: allCfgFiles, errors };
}

function filterSourceCoveredFiles(files) {
  return files.filter((f) => !/\.(?:tla|cfg|mmd)$/.test(f) && path.posix.basename(f) !== "README.md");
}

export function evaluateFormalDrift(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const rootFiles = opts.coveredFiles ?? COVERED_FILES;
  const syncCommit = opts.syncCommit ?? SYNC_COMMIT;
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : SYNC_COVERED_SHA256;
  const effectiveCoveredFiles = collectEffectiveCoveredFiles(rootDir, rootFiles);
  const actualCoveredSha256 = computeCoveredFilesHash(rootDir, effectiveCoveredFiles);
  const coveredHashMatched = Boolean(syncCoveredSha256) && actualCoveredSha256 === syncCoveredSha256;
  const sidecarMismatches = checkTier1RelativeSidecars(rootDir, rootFiles);
  const tier2Report = checkTier2ShellGuards(rootDir);
  const constantMismatches = checkModelConstantParity(rootDir);
  const skillMismatches = checkSkillSyncParity(rootDir, syncCommit, {
    skipGit: opts.skipGit,
    syncCoveredSha256,
  });
  const cfgMismatches = [
    ...validateMainInvariants(readInvariantsFromCfg(path.join(rootDir, "formal/dispatch-reship/DispatchReship.cfg"))),
    ...validateMutantConfigs(path.join(rootDir, "formal/dispatch-reship/mutants")).errors,
  ];
  let committedDiff = "";
  let workingDiff = "";
  let staleSyncCommits = [];
  let gitError = null;

  if (!opts.skipGit) {
    try {
      // Fail closed if SYNC_COMMIT is not a real ancestor of HEAD (prevents spoofing future/side-branch commits)
      execFileSync("git", ["merge-base", "--is-ancestor", syncCommit, "HEAD"], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      committedDiff = execFileSync("git", ["diff", "--stat", `${syncCommit}..HEAD`, "--", ...effectiveCoveredFiles], {
        cwd: rootDir,
        encoding: "utf8",
      }).trim();
      workingDiff = execFileSync("git", ["status", "--short", "--", ...effectiveCoveredFiles], {
        cwd: rootDir,
        encoding: "utf8",
      }).trim();
      const sourceCoveredFiles = filterSourceCoveredFiles(effectiveCoveredFiles);
      if (sourceCoveredFiles.length > 0) {
        const revListOut = execFileSync("git", ["rev-list", "--oneline", `${syncCommit}..HEAD`, "--", ...sourceCoveredFiles], {
          cwd: rootDir,
          encoding: "utf8",
        }).trim();
        staleSyncCommits = revListOut ? revListOut.split(/\r?\n/).filter(Boolean) : [];
      }
    } catch (err) {
      gitError = err instanceof Error ? err.message : String(err);
    }
  }

  const fileDrift = !coveredHashMatched;
  const coveredHashMismatch = coveredHashMatched
    ? null
    : `Covered files SHA-256 mismatch: expected="${String(syncCoveredSha256).slice(0, 12)}" vs actual="${actualCoveredSha256.slice(0, 12)}"`;
  const staleSyncMismatch = staleSyncCommits.length === 0
    ? null
    : `SYNC_COMMIT ${syncCommit} is stale: ${staleSyncCommits.length} commit(s) modified covered source files since SYNC_COMMIT (${staleSyncCommits.join("; ")}) — audit diffs, run full TLC, and advance SYNC_COMMIT`;
  const hasDrift = Boolean(
    fileDrift
    || staleSyncCommits.length > 0
    || gitError
    || sidecarMismatches.length > 0
    || !tier2Report.ok
    || constantMismatches.length > 0
    || skillMismatches.length > 0
    || cfgMismatches.length > 0,
  );
  return {
    ok: !hasDrift,
    hasDrift,
    syncCommit,
    syncCoveredSha256,
    actualCoveredSha256,
    coveredHashMatched,
    coveredHashMismatch,
    staleSyncCommits,
    staleSyncMismatch,
    effectiveCoveredFiles,
    sidecarMismatches,
    tier2CheckedFiles: tier2Report.checkedFiles,
    tier2Failures: tier2Report.failures,
    committedDiff,
    workingDiff,
    constantMismatches,
    skillMismatches,
    cfgMismatches,
    gitError,
  };
}

function printDriftReport() {
  const report = evaluateFormalDrift();
  console.log(`\n=== Dual-Tier Drift & Parity Check (SYNC_COMMIT=${report.syncCommit}, tier1Sha256=${report.actualCoveredSha256.slice(0, 12)}, ${report.effectiveCoveredFiles.length} Tier-1 files, ${report.tier2CheckedFiles.length} Tier-2 shells) ===`);
  if (report.coveredHashMismatch) {
    console.error(`[DRIFT] ${report.coveredHashMismatch}`);
  }
  if (report.staleSyncMismatch) {
    console.error(`[DRIFT] ${report.staleSyncMismatch}`);
  }
  if (report.committedDiff) {
    console.error("[DRIFT] Committed changes in Tier-1 covered files since SYNC_COMMIT:");
    console.error(report.committedDiff);
  }
  if (report.workingDiff) {
    console.error("[DRIFT] Uncommitted working-tree changes in Tier-1 covered files:");
    console.error(report.workingDiff);
  }
  for (const m of report.sidecarMismatches) console.error(`[SIDECAR] ${m}`);
  for (const m of report.tier2Failures) console.error(`[TIER2] ${m}`);
  for (const m of report.constantMismatches) console.error(`[PARITY] ${m}`);
  for (const m of report.skillMismatches) console.error(`[PARITY] ${m}`);
  for (const m of report.cfgMismatches) console.error(`[CONFIG] ${m}`);
  if (report.gitError) {
    console.error(`[DRIFT] Unable to verify SYNC_COMMIT ancestry / git diff (${report.gitError}) — failing closed`);
  }
  if (report.ok) {
    console.log("Clean: zero drift in Tier-1 covered files (non-transitive SHA-256 + fail-closed relative-sidecar guard), all Tier-2 shell invariants passed, and full model/constant/config/SKILL parity.");
  }
  return report;
}

function parseTlcOutput(output) {
  const violatedInvs = [];
  for (const m of output.matchAll(/Error:\s+Invariant\s+(\w+)\s+is\s+violated\./g)) {
    violatedInvs.push(m[1]);
  }
  const deadlock = /Error:\s+Deadlock reached\./.test(output);
  const syntaxOrSemanticErr =
    /Semantic errors:|Lexical error|Was expecting|Parsing or semantic analysis failed|Exception in thread|TLC threw an unexpected exception/i.test(
      output,
    );
  const modelCompletedOk = /Model checking completed\. No error has been found\./.test(output);
  const statesMatch = output.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found/);
  const states = statesMatch ? { generated: Number(statesMatch[1]), distinct: Number(statesMatch[2]) } : null;
  const elapsedMatch = output.match(/Finished in\s+(.+?)\s+at/);
  const elapsed = elapsedMatch ? elapsedMatch[1] : null;
  return { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed };
}

function runTlc(javaBin, cfgPath, label) {
  const metaDir = path.join(STATES_DIR, `${label}-${process.pid}`);
  fs.rmSync(metaDir, { recursive: true, force: true });
  fs.mkdirSync(metaDir, { recursive: true });
  const tlcArgs = [
    "-XX:+UseParallelGC",
    "-cp",
    TLA_JAR,
    "tlc2.TLC",
    "-workers",
    "auto",
    "-cleanup",
    "-metadir",
    metaDir,
    "-config",
    path.relative(MODEL_DIR, cfgPath),
    path.basename(SPEC_FILE),
  ];
  const res = spawnSync(javaBin, tlcArgs, {
    cwd: MODEL_DIR,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 600_000,
  });
  fs.rmSync(metaDir, { recursive: true, force: true });
  for (const f of fs.readdirSync(MODEL_DIR)) {
    if (f.startsWith("DispatchReship_TTrace_")) {
      fs.rmSync(path.join(MODEL_DIR, f), { force: true });
    }
  }
  const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  return { status: res.status, output, parsed: parseTlcOutput(output) };
}

function makeSingleInvariantCfg(baseCfgPath, invName, outPath) {
  const lines = fs.readFileSync(baseCfgPath, "utf8").split(/\r?\n/);
  const kept = [];
  let skippingInvariantsBlock = false;
  const CFG_SECTION_RE =
    /^\s*(?:SPECIFICATION|INIT|NEXT|CONSTANTS?|PROPERTIES|PROPERTY|SYMMETRY|VIEW|CONSTRAINTS?|ACTION_CONSTRAINTS?|CHECK_DEADLOCK|POSTCONDITION|ALIAS|INVARIANT|INVARIANTS)\b/;
  for (const l of lines) {
    if (/^\s*INVARIANT\s+/.test(l)) {
      skippingInvariantsBlock = false;
      continue;
    }
    if (/^\s*INVARIANTS\b/.test(l)) {
      skippingInvariantsBlock = true;
      continue;
    }
    if (skippingInvariantsBlock) {
      if (CFG_SECTION_RE.test(l)) {
        skippingInvariantsBlock = false;
        kept.push(l);
      }
      continue;
    }
    kept.push(l);
  }
  kept.push(`INVARIANT ${invName}`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${kept.join("\n")}\n`, "utf8");
}

async function main() {
  const { bootstrapOnly, driftOnly, allowDrift, mainOnly, showTrace, onlyMutant } = parseCliArgs(process.argv.slice(2));
  if (driftOnly) {
    const driftReport = printDriftReport();
    if (!driftReport.ok) {
      console.error("\n[FAIL] Formal dispatch-reship drift/parity check failed. Update formal/dispatch-reship/DispatchReship.tla if needed, run `npm run formal:dispatch-reship -- --allow-drift`, and sync SYNC_COMMIT & SYNC_COVERED_SHA256 in both scripts/formal/check-dispatch-reship.mjs and .agents/skills/verify-dispatch-reship-formal/SKILL.md.");
      process.exit(1);
    }
    process.exit(0);
  }

  const java = await ensureJava();
  const tla = await ensureTlaJar();
  console.log(`[toolchain] Java: ${java.source}`);
  console.log(`[toolchain] TLC:  ${TLA_RELEASE_TAG} (sha256:${tla.sha256.slice(0, 12)}...)`);

  if (bootstrapOnly) {
    console.log("[bootstrap] Toolchain ready.");
    return;
  }

  const driftReport = printDriftReport();

  let exitCode = 0;
  if (!driftReport.ok) {
    if (allowDrift) {
      console.warn("[WARN] --allow-drift active; proceeding with TLC for iterative modeling ONLY (NOT valid for gate pass).");
    } else {
      console.error("[FAIL] Covered source/model drift detected — refusing to exit 0 until DispatchReship.tla & SYNC_COMMIT are reconciled (pass --allow-drift only while editing the model).");
      exitCode = 1;
    }
  }

  if (!onlyMutant) {
    console.log("\n=== Main Model (DispatchReship.cfg) ===");
    const mainInvs = readInvariantsFromCfg(MAIN_CFG);
    const invErrors = validateMainInvariants(mainInvs);
    if (invErrors.length > 0) {
      for (const e of invErrors) console.error(`  [FAIL] ${e}`);
      exitCode = 1;
    }
    for (const inv of mainInvs) {
      const singleCfg = path.join(STATES_DIR, `main-${inv}-${process.pid}.cfg`);
      makeSingleInvariantCfg(MAIN_CFG, inv, singleCfg);
      const run = runTlc(java.bin, singleCfg, `main-${inv}`);
      fs.rmSync(singleCfg, { force: true });
      const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
      const statsStr = states
        ? `${states.generated} generated, ${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}`
        : `exit=${run.status}`;

      if (syntaxOrSemanticErr) {
        console.error(`  [FAIL] ${inv}: TLA+ syntax/semantic error`);
        console.error(run.output);
        process.exit(1);
      }
      if (deadlock) {
        console.log(`  [FAIL] ${inv}: Deadlock reached [${statsStr}]`);
        if (showTrace) console.log(run.output);
        exitCode = 1;
      } else if (violatedInvs.includes(inv)) {
        if (EXPECTED_MAIN_VIOLATIONS.has(inv)) {
          console.log(`  [KNOWN FINDING] ${inv}: violated (documented baseline) [${statsStr}]`);
        } else {
          console.log(`  [FAIL] ${inv}: violated (UNEXPECTED) [${statsStr}]`);
          exitCode = 1;
        }
        if (showTrace) console.log(run.output);
      } else if (modelCompletedOk) {
        if (EXPECTED_MAIN_VIOLATIONS.has(inv)) {
          console.log(`  [PASS - RESOLVED!] ${inv}: previously documented finding now passes [${statsStr}]`);
        } else {
          console.log(`  [PASS] ${inv} [${statsStr}]`);
        }
      } else {
        console.log(`  [FAIL] ${inv}: unexpected TLC termination [${statsStr}]`);
        console.error(run.output);
        exitCode = 1;
      }
    }
  }

  if (!mainOnly) {
    const mutantValidation = validateMutantConfigs(MUTANTS_DIR, onlyMutant);
    const mutantFiles = mutantValidation.files;
    console.log(`\n=== Mutants (${mutantFiles.length}) ===`);
    if (!mutantValidation.ok) {
      for (const e of mutantValidation.errors) console.error(`  [FAIL] ${e}`);
      exitCode = 1;
    }
    for (const file of mutantFiles) {
      const name = file.replace(/\.cfg$/, "");
      const cfgPath = path.join(MUTANTS_DIR, file);
      const run = runTlc(java.bin, cfgPath, `mutant-${name}`);
      const { violatedInvs, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
      const expected = MUTANT_EXPECTATIONS[name];
      const statsStr = states ? `${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;

      if (syntaxOrSemanticErr) {
        console.log(`  [FAIL] ${name}: TLA+ syntax/semantic error`);
        console.error(run.output);
        exitCode = 1;
      } else if (violatedInvs.length > 0) {
        const matched = !expected || violatedInvs.some((v) => expected.includes(v));
        if (matched) {
          console.log(`  [PASS] ${name}: caught (${violatedInvs.join(", ")}) [${statsStr}]`);
        } else {
          console.log(`  [FAIL] ${name}: violated ${violatedInvs.join(", ")} (expected ${expected.join("|")}) [${statsStr}]`);
          exitCode = 1;
        }
      } else if (modelCompletedOk) {
        console.log(`  [FAIL] ${name}: NOT CAUGHT (model passed!) [${statsStr}]`);
        exitCode = 1;
      } else {
        console.log(`  [FAIL] ${name}: unexpected TLC termination [${statsStr}]`);
        console.error(run.output);
        exitCode = 1;
      }
      if (showTrace && onlyMutant) {
        console.log(run.output);
      }
    }
  }

  if (exitCode === 0 && !onlyMutant && !mainOnly) {
    console.log(`\n[formal] TLC verified covered files SHA-256: ${driftReport.actualCoveredSha256}`);
  }
  process.exit(exitCode);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
