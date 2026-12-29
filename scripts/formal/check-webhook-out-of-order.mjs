#!/usr/bin/env node
/**
 * Formal verification runner for:
 *   Out-of-order WeChat Pay & Kuaidi100 webhooks x pickup generation guards x terminal monotonicity
 *   (formal/webhook-out-of-order/WebhookOutOfOrder.tla)
 *
 * Usage:
 *   node scripts/formal/check-webhook-out-of-order.mjs [--bootstrap-only] [--drift-only] [--allow-drift] [--cfg-only] [--main-only] [--mutant <name>] [--trace]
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
const MODEL_REL_DIR = "formal/webhook-out-of-order";
const SPEC_FILENAME = "WebhookOutOfOrder.tla";
const MAIN_CFG_FILENAME = "WebhookOutOfOrder.cfg";
const SKILL_REL = ".agents/skills/verify-webhook-out-of-order-formal/SKILL.md";
const TLA_SHA256 = DEFAULT_TLA_SHA256;

export const SYNC_COMMIT = "7d6be97";
export const SYNC_COVERED_SHA256 = "b7d98b84da6609a38d507bf8197d47e95f92c8442dc8c66d2329a7f95581a059";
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

export const TIER2_SHELL_GUARDS = Object.freeze([
  tier2Shell("packages/cloud/src/kit/ids.ts", [
    tier2Rule(
      "ledger_key_pay_deterministic",
      "ledgerKeyPay deterministically keys mp_pay ledger entries by pay:${orderId}",
      (c) =>
        /export\s+const\s+ledgerKeyPay\s*=\s*\(\s*orderId\s*:[^)]+\)\s*:\s*LedgerEntryId\s*=>\s*asLedgerEntryId\s*\(\s*`pay:\$\{orderId\}`\s*\)\s*;/.test(
          c,
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/ledger.ts", [
    tier2Rule(
      "post_ledger_entry_idempotent_dedup",
      "postLedgerEntry deduplicates existing entry._id inside tx and translates DUPLICATE_IDEMPOTENCY_KEY to alreadyExists",
      (c) =>
        inOrder(
          sliceBetween(c, "async function runAtomicLedgerTx(", "export async function postLedgerEntry("),
          [
            "if (err instanceof AppError && err.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY) return { posted: false, alreadyExists: true };",
          ],
        )
        && inOrder(
          sliceBetween(c, "export async function postLedgerEntry(", "export function postLedgerPair("),
          [
            "return runAtomicLedgerTx(db, async (tx) => {",
            "if (await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryToInsert._id)) return { posted: false, alreadyExists: true };",
            "if (sortedDeltas.length > 0) await applyWeaverAccountDeltas(tx, sortedDeltas, entryToInsert.createdAt, yarnFloorFen);",
            "if (!(await tx.insert<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, entryToInsert)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,",
          ],
        ),
    ),
    tier2Rule(
      "post_ledger_pair_preserves_idempotency_key",
      "postLedgerPair forwards caller _id directly to postLedgerEntry",
      (c) =>
        inOrder(
          sliceBetween(c, "export function postLedgerPair(", "export async function syncShipFeeLedgerTx("),
          [
            "return postLedgerEntry(db, {",
            "_id: p._id, eventType: p.eventType, bizId: p.bizId,",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/shared/src/status.ts", [
    tier2Rule(
      "shipment_status_terminal_monotonic",
      "SHIPMENT_STATUS_SPEC keeps signed, lost_or_damaged, and cancelled strictly terminal",
      (c) => {
        const spec = sliceBetween(c, "export const SHIPMENT_STATUS_SPEC =", "export type ShipmentStatus");
        return /\bsigned\s*:\s*\[\s*\]/.test(spec)
          && /\blost_or_damaged\s*:\s*\[\s*\]/.test(spec)
          && /\bcancelled\s*:\s*\[\s*\]/.test(spec);
      },
    ),
    tier2Rule(
      "order_status_late_pay_and_refunded_terminal",
      "ORDER_STATUS_SPEC preserves closed->paid late-pay recovery and keeps refunded terminal",
      (c) => {
        const spec = sliceBetween(c, "export const ORDER_STATUS_SPEC =", "export type OrderStatus");
        return /\bunpaid\s*:\s*\[\s*["']paid["']\s*,\s*["']closed["']\s*\]/.test(spec)
          && /\bclosed\s*:\s*\[\s*["']unpaid["']\s*,\s*["']paid["']\s*\]/.test(spec)
          && /\brefunded\s*:\s*\[\s*\]/.test(spec);
      },
    ),
    tier2Rule(
      "refund_status_retry_and_succeeded_terminal",
      "REFUND_STATUS_SPEC preserves refunding<->failed retry cycle and keeps succeeded terminal",
      (c) => {
        const spec = sliceBetween(c, "export const REFUND_STATUS_SPEC =", "export type RefundStatus");
        return /\brefunding\s*:\s*\[\s*["']succeeded["']\s*,\s*["']failed["']\s*\]/.test(spec)
          && /\bfailed\s*:\s*\[\s*["']refunding["']\s*\]/.test(spec)
          && /\bsucceeded\s*:\s*\[\s*\]/.test(spec);
      },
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
    tier2Rule(
      "transition_order_status_enforces_spec_and_guard",
      "transitionOrderStatus checks guard(cur) and canTransition(ORDER_STATUS_SPEC, cur.status, to)",
      (c) =>
        inOrder(
          sliceBetween(c, "export async function transitionOrderStatus(", "export async function revokePackageActiveOfferTx("),
          [
            "if (!guard(cur)) return false;",
            "if (!canTransition(ORDER_STATUS_SPEC, cur.status, to)) {",
            "throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION,",
          ],
        ),
    ),
    tier2Rule(
      "reconcile_cancelled_shipment_strict_source_and_target",
      "reconcileCancelledShipmentPickupTx only allows cancelled source and pickup_scheduled/in_transit/signed target",
      (c) =>
        /const\s+RECONCILE_CANCELLED_TARGET_STATUSES\s*:\s*ReadonlySet<ShipmentDoc\["status"\]>\s*=\s*new\s+Set\s*\(\s*\[\s*["']pickup_scheduled["']\s*,\s*["']in_transit["']\s*,\s*["']signed["']\s*,?\s*\]\s*\)\s*;/.test(
          c,
        )
        && inOrder(
          sliceBetween(c, "export async function reconcileCancelledShipmentPickupTx(", "export async function reopenCancelledYarnClaimTx("),
          [
            "if (!RECONCILE_CANCELLED_TARGET_STATUSES.has(toStatus)) {",
            "throw new AppError(",
            'if (cur.status !== "cancelled") {',
            "throw new AppError(",
            "return guard(cur);",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/kit/stockLock.ts", [
    tier2Rule(
      "commit_paid_stock_strict_returns_exhausted_when_reclaimed",
      "commitPaidStockReservationStrict returns exhausted when stock lock was reclaimed and clears stale order stock ref",
      (c) =>
        inOrder(
          sliceBetween(c, "export async function commitPaidStockReservationStrict(", "export async function commitPaidStockReservation("),
          [
            'if ("stockDocId" in params && params.stockDocId === undefined) return { status: "exhausted" };',
            'if (!targetId) return { status: "exhausted" };',
            "if (cur.reservations.some((r) => r.orderId === params.orderId)) return true;",
            "if (fallbackQty === undefined) return false;",
            "return cur.availableQty + netGain >= fallbackQty;",
            "if (!res.updated && !res.doc?.reservations.some((r) => r.orderId === params.orderId)) {",
            "await clearOrderReservedStockRefsTx(tx, targetStockId, [params.orderId]);",
            'return !res.updated || !res.doc ? { status: "exhausted", stockDocId: targetId } : { status: state.outcome, stockDocId: targetId, weaverId: res.doc.weaverId };',
          ],
        ),
    ),
    tier2Rule(
      "release_reservations_clears_order_stock_refs",
      "releaseReservationsByDocIdsTx releases matched reservations and clears order reservedStockDocId refs",
      (c) =>
        inOrder(
          sliceBetween(c, "export async function releaseReservationsByDocIdsTx(", "async function releaseReservationsMatching("),
          [
            "partitionReservations(cur.reservations, matches)",
            "if (removedOrderIds.length > 0) await clearOrderReservedStockRefsTx(tx, stockId, removedOrderIds);",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/services/fulfillment/sharedHelpers.ts", [
    tier2Rule(
      "clear_pickup_task_patch_clears_generation_fields",
      "CLEAR_PICKUP_TASK_PATCH clears taskId, orderId, pickupSchedulingLockAt, and trackingNo on generation reset",
      (c) => {
        const block = sliceBetween(c, "export const CLEAR_PICKUP_TASK_PATCH =", "export async function syncWeChatShippingInfoBestEffort(");
        return /\bkuaidi100TaskId\s*:\s*undefined\b/.test(block)
          && /\bkuaidi100OrderId\s*:\s*undefined\b/.test(block)
          && /\bpickupSchedulingLockAt\s*:\s*undefined\b/.test(block)
          && /\btrackingNo\s*:\s*undefined\b/.test(block);
      },
    ),
  ]),
  tier2Shell("packages/cloud/src/services/buyerMall/helpers.ts", [
    tier2Rule(
      "execute_wx_refund_with_revert_transitions_failed",
      "executeWxRefundWithRevert moves refunding->failed on definitive gateway failure and raises alert",
      (c) =>
        inOrder(
          sliceBetween(c, "export async function executeWxRefundWithRevert<", "export async function transitionShipmentIfAllowedTx("),
          [
            'if (classifyGatewayError(gwErr) === "failed") {',
            'if (latest.status === "refunding") {',
            'transitionDoc(db, COLLECTIONS.REFUNDS, latest, "failed",',
            "await raiseRefundFailedAlert(db, latest,",
          ],
        ),
    ),
    tier2Rule(
      "resolve_pending_refund_reconciles_refunding_and_failed",
      "resolvePendingRefundByAdmin reconciles stuck refunding/failed docs via queryRefund, idempotent ledger, order refunded, and succeeded transition",
      (c) =>
        inOrder(
          sliceBetween(c, "export async function resolvePendingRefundByAdmin(", "export function partitionPackageForPartialReturn("),
          [
            'const isRetryFromFailed = ref?.status === "failed", isRecoverFromRefunding = ref?.status === "refunding";',
            "if (isRecoverFromRefunding && params.paymentPort!.queryRefund) {",
            "const [ord, pkg] = await Promise.all(",
            "if (isRecoverFromRefunding && params.paymentPort!.queryRefund) {",
            "await postLedgerPair(tx, { _id: asLedgerEntryId(ledgerSpec._id),",
            "if (ord) await markPackageOrdersRefundedTx(tx, [ord._id], now);",
            'return mustTransitionDoc(tx, COLLECTIONS.REFUNDS, tr1Doc, "succeeded",',
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/runtime/routes/system.ts", [
    tier2Rule(
      "wxpay_webhook_route_wires_success_and_refund",
      "webhook.wxpay blocks mini-program clients and wires handleWxPayWebhookRoute to handleWxPaySuccessWebhook & resolvePendingRefundByAdmin",
      (c) =>
        inOrder(
          sliceBetween(c, '"webhook.wxpay":', '"webhook.kuaidi100":'),
          [
            "assertNotMiniProgramClient(ctx);",
            "return systemOps.handleWxPayWebhookRoute(ctx.db, {",
            "resolvePendingRefund: ({ refundId, wxRefundIdHint }) => mall.resolvePendingRefundByAdmin(ctx.db,",
            "handleWxPaySuccess: ({ orderId, wxTransactionId }) => mall.handleWxPaySuccessWebhook(ctx.db, { orderId, wxTransactionId, nowUtcMs: now }),",
          ],
        ),
    ),
    tier2Rule(
      "kuaidi100_webhook_route_verifies_and_wires_handler",
      "webhook.kuaidi100 blocks mini-program clients, verifies signature/payload, and invokes handleKuaidi100Webhook",
      (c) =>
        inOrder(
          sliceBetween(c, '"webhook.kuaidi100":', '"cron.dispatchTick":'),
          [
            "assertNotMiniProgramClient(ctx);",
            "const n = systemOps.verifyAndNormalizeKuaidi100Webhook({",
            "return fulfillment.handleKuaidi100Webhook(ctx.db, { ...n, logisticsPort: ctx.ports.logistics, shippingPort: ctx.ports.shipping, nowUtcMs: now });",
          ],
        ),
    ),
    tier2Rule(
      "watchdog_route_wires_unpaid_and_stuck_refunds",
      "cron.fiveMinuteWatchdog wires sweepExpiredUnpaidOrders with paymentPort and runStuckRefundDrain",
      (c) =>
        inOrder(
          sliceBetween(c, '"cron.fiveMinuteWatchdog":', '"cron.dailySettleAndReconcile":'),
          [
            "runUnpaidOrders: () => mall.sweepExpiredUnpaidOrders(ctx.db, now, { paymentPort: ctx.ports.payment }),",
            "runStuckRefunds: () => runStuckRefundDrain(ctx, now, 25_000),",
          ],
        ),
    ),
  ]),
  tier2Shell("packages/cloud/src/services/systemOpsService.ts", [
    tier2Rule(
      "wxpay_webhook_verifies_amount_and_forwards_success_and_refund",
      "handleWxPayWebhookRoute verifies signature/envelope/amount/mchId and forwards REFUND/TRANSACTION.SUCCESS events",
      (c) =>
        inOrder(
          sliceBetween(c, "export async function handleWxPayWebhookRoute<", "export function verifyAndNormalizeKuaidi100Webhook("),
          [
            "verifyAndDecryptWxPayV3EnvelopeWithKeys(",
            'if (eventType?.startsWith("REFUND.")) {',
            "await opts.resolvePendingRefund({ refundId: refDoc._id,",
            'if (eventType && eventType !== "TRANSACTION.SUCCESS") return { ignoredEventType: eventType };',
            'if (tradeState !== "SUCCESS") return { ignoredTradeState: tradeState ?? "UNKNOWN" };',
            "const expectedFen = payDoc?.amountFen ?? ordDoc?.totalPaidFen;",
            "if (paidTotal !== expectedFen) throw fErr(",
            "return opts.handleWxPaySuccess({ orderId, wxTransactionId });",
          ],
        ),
    ),
    tier2Rule(
      "kuaidi100_webhook_verifies_signature_and_normalizes",
      "verifyAndNormalizeKuaidi100Webhook verifies salt signature before normalizing payload",
      (c) =>
        inOrder(
          sliceBetween(c, "export function verifyAndNormalizeKuaidi100Webhook(", "export async function runDispatchTickCron<"),
          [
            "verifyKuaidi100Signature({ paramRaw,",
            "return normalizeKuaidi100WebhookPayload(effective);",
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

export function checkTier2ShellGuards(rootDir = ROOT) {
  return checkTier2ShellGuardsCommon(rootDir, TIER2_SHELL_GUARDS);
}

export function computeCoveredFilesHash(
  rootDir = ROOT,
  effectiveCoveredFiles = collectEffectiveWebhookOutOfOrderCoveredFiles(rootDir),
) {
  return computeCoveredFilesHashCommon(rootDir, effectiveCoveredFiles);
}

export function runSanySyntaxCheck(rootDir = ROOT, opts = {}) {
  return runSanySyntaxCheckCommon(rootDir, RUNNER_CONFIG, opts);
}

export function checkSkillSyncParity(rootDir = ROOT, syncCommit = SYNC_COMMIT, opts = {}) {
  return checkSkillSyncParityCommon(rootDir, RUNNER_CONFIG, syncCommit, opts);
}

export function evaluateWebhookOutOfOrderDrift(opts = {}) {
  return evaluateFormalDriftCommon(RUNNER_CONFIG, opts);
}

export function runWebhookOutOfOrderCheck(opts = {}) {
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
