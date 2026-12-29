#!/usr/bin/env node
/**
 * Formal verification runner for:
 *   Whole-Parent Poison-SKU Isolation x Partial Refund Split x Ready-Stock Reservation
 *   (formal/order-split-stock/OrderSplitStock.tla)
 *
 * Usage:
 *   node scripts/formal/check-order-split-stock.mjs [--drift-only] [--allow-drift] [--cfg-only] [--main-only] [--mutant <name>] [--trace]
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
  tier2Rule,
  tier2Shell,
  validateFormalConfigs,
} from "./formal-runner-common.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_REL_DIR = "formal/order-split-stock";
const SPEC_FILENAME = "OrderSplitStock.tla";
const MAIN_CFG_FILENAME = "OrderSplitStock.cfg";
const SKILL_REL = ".agents/skills/verify-order-split-stock-formal/SKILL.md";
const TLA_SHA256 = DEFAULT_TLA_SHA256;

export const SYNC_COMMIT = "7d6be97";
export const SYNC_COVERED_SHA256 = "a3f78888e1696b37ea47cfc6e0c055de52e2a00db5f5900f2008e152d271c695";
export const COVERED_FILES = Object.freeze([
  "packages/shared/src/status.ts",
  "packages/shared/src/outcome.ts",
  "packages/shared/src/doudian/orderIdentity.ts",
  "packages/shared/src/doudian/packageAftersale.ts",
  "packages/cloud/src/kit/stockLock.ts",
  "packages/cloud/src/kit/orderLifecycle.ts",
  "packages/cloud/src/services/douyinCsv.ts",
  "packages/cloud/src/services/douyinCsv/logisticsSync.ts",
  "packages/cloud/src/services/buyerMall.ts",
  "packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts",
  "packages/cloud/src/services/buyerMall/sweeps.ts",
  "packages/cloud/src/services/buyerPortalService.ts",
  "packages/cloud/src/services/fulfillment/keptStock.ts",
  "formal/order-split-stock/OrderSplitStock.tla",
  "formal/order-split-stock/OrderSplitStock.cfg",
]);

export const TIER1_ALLOWED_SUPPORT_IMPORTS = Object.freeze(
  new Set([
    "packages/shared/src/clientPrimitives.ts",
    "packages/shared/src/collections.ts",
    "packages/shared/src/contracts/buyerContracts.ts",
    "packages/shared/src/contracts/metaContracts.ts",
    "packages/shared/src/cst.ts",
    "packages/shared/src/doudian/csvParsers.ts",
    "packages/shared/src/doudian/extractors.ts",
    "packages/shared/src/doudian/rulesCore.ts",
    "packages/shared/src/doudian/types.ts",
    "packages/shared/src/errors.ts",
    "packages/shared/src/ids.ts",
    "packages/shared/src/money.ts",
    "packages/shared/src/regions.ts",
    "packages/shared/src/schemas.ts",
    "packages/shared/src/shippingSchedule.ts",
    "packages/shared/src/stateWatch.ts",
    "packages/cloud/src/kit/address.ts",
    "packages/cloud/src/kit/alerts.ts",
    "packages/cloud/src/kit/auth.ts",
    "packages/cloud/src/kit/capacity.ts",
    "packages/cloud/src/kit/concurrency.ts",
    "packages/cloud/src/kit/config.ts",
    "packages/cloud/src/kit/db.ts",
    "packages/cloud/src/kit/eligibility.ts",
    "packages/cloud/src/kit/ids.ts",
    "packages/cloud/src/kit/ledger.ts",
    "packages/cloud/src/kit/queue.ts",
    "packages/cloud/src/kit/resilience.ts",
    "packages/cloud/src/kit/speed.ts",
    "packages/cloud/src/kit/transition.ts",
    "packages/cloud/src/ports/index.ts",
    "packages/cloud/src/services/buyerMall/helpers.ts",
    "packages/cloud/src/services/douyinCsv/dispatchQueue.ts",
    "packages/cloud/src/services/douyinCsv/mergeBudget.ts",
    "packages/cloud/src/services/douyinCsv/reshipAndReset.ts",
    "packages/cloud/src/services/douyinCsv/shared.ts",
    "packages/cloud/src/services/douyinCsv/shippingBills.ts",
  ]),
);

export const TIER2_SHELL_GUARDS = Object.freeze([
  tier2Shell("packages/cloud/src/services/catalogAdmin.ts", [
    tier2Rule(
      "reassign_manual_hold_blocks_aftersale_freeze",
      "reassignManualHoldPackage rejects non-manual_hold and active aftersale freeze before and inside tx",
      (c) => inOrder(c, [
        "export async function reassignManualHoldPackage(",
        'if (pkg.status !== "manual_hold") throw new AppError(',
        "if (hasActiveAftersaleFreeze(pkg)) throw new AppError(",
        "await db.transaction(",
        'if (!freshPkg || freshPkg.status !== "manual_hold") throw new AppError(',
        "if (hasActiveAftersaleFreeze(freshPkg)) throw new AppError(",
        'mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "waiting_dispatch"',
      ]),
    ),
    tier2Rule(
      "reassign_manual_hold_tx_order_cancel_and_release_stock",
      "reassignManualHoldPackage transitions package then cancels shipment, releases reservations, and restocks finished items only when releasedUnits === 0",
      (c) => inOrder(c, [
        'mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "waiting_dispatch"',
        "cancelPackageShipmentAndStickerTx(tx, pkg, now)",
        "const releaseRes = await releaseReservationsByDocIdsTx(tx, stockDocIdsToRelease, matchesReservation, now);",
        "if (hasFinishedPhysicalItem && releaseRes.releasedUnits === 0) {",
        "await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, restockStyleMap.get(it.skuCode)), now);",
      ]),
    ),
    tier2Rule(
      "release_manual_hold_blocks_aftersale_freeze_and_void_ship",
      "releaseManualHoldPackage blocks active aftersale freeze and refuses ready_to_ship restore when bag or shipment is cancelled",
      (c) => inOrder(c, [
        "export async function releaseManualHoldPackage(",
        'if (pkg.status !== "manual_hold") throw new AppError(',
        "if (hasActiveAftersaleFreeze(pkg)) throw new AppError(",
        'pkg.preHoldStatus === "ready_to_ship" && (!pkg.assignedWeaverId || !pkg.bagQrCode || ship?.status === "cancelled")',
      ]),
    ),
    tier2Rule(
      "hold_package_by_admin_releases_offered_stock",
      "holdPackageByAdmin blocks scheduled/in-transit hold and releases offered dispatch offers and stock reservations in tx",
      (c) => inOrder(c, [
        "export async function holdPackageByAdmin(",
        'ship.status === "pickup_scheduled" || ship.status === "in_transit" || ship.status === "signed"',
        'mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", extraPatch, now',
        'if (pkg.status === "offered") {',
        'await revokePackageActiveOfferTx(tx, pkg._id, "cancelled", now, { expectedAttemptNo: pkg.attemptCount });',
        "await releaseReservationsByDocIdsTx(tx, [...stockDocIds], (r) => orderSet.has(r.orderId) || r.packageId === pkg._id, now);",
      ]),
    ),
  ]),
  tier2Shell("packages/cloud/src/services/dispatch.ts", [
    tier2Rule(
      "offer_revoke_releases_reserved_stock",
      "Offer revoke transitions package back to waiting_dispatch before releasing reserved stock in tx",
      (c) => inOrder(c, [
        'transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "waiting_dispatch", UNASSIGN_OFFERED_PATCH, now)',
        "await releasePackageStockReservationsTx(tx, pkg, now, offer.weaverId);",
      ]),
    ),
    tier2Rule(
      "dispatch_pool_skips_aftersale_freeze",
      "dispatchPoolTickLocked filters out packages with active aftersale freeze in confirming and waiting_dispatch queries",
      (c) =>
        /const\s+isDispatchEligiblePkg\s*=\s*\(\s*pkg\s*:\s*OrderPackageDoc\s*\)\s*:\s*boolean\s*=>\s*!hasActiveAftersaleFreeze\s*\(\s*pkg\s*\)\s*;/.test(c)
        && inOrder(c, [
          '{ status: "confirming", dispatchableAt: { $lte: now } }, isDispatchEligiblePkg',
          '{ status: "waiting_dispatch", dispatchableAt: { $lte: now } }, isDispatchEligiblePkg',
        ]),
    ),
    tier2Rule(
      "manual_hold_paths_release_stock_reservation",
      "All three dispatch manual_hold paths clear ready-stock fields and release stock reservations",
      (c) =>
        (c.match(/await\s+releaseStockReservationForOrderOrPackage\s*\(\s*db\s*,\s*\{\s*orderIds\s*:/g) ?? []).length >= 3
        && inOrder(c, [
          'transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", clearStockPatch, now)',
          "releaseStockReservationForOrderOrPackage(db, { orderIds: normalizeOrderIdList(pkg.orderIds), packageId: pkg._id, nowUtcMs: now })",
          'transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", clearStockPatch, now)',
          "releaseStockReservationForOrderOrPackage(db, { orderIds: pkg.orderIds, packageId: pkg._id, nowUtcMs: now })",
          'transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "manual_hold", clearStockPatch, now)',
          "releaseStockReservationForOrderOrPackage(db, { orderIds: normalizeOrderIdList(pkg.orderIds), packageId: pkg._id, nowUtcMs: now })",
        ]),
    ),
    tier2Rule(
      "dispatch_offer_tx_releases_stale_and_commits_strict_stock",
      "Dispatch offer tx releases stale paid reservations and commits stock strictly before transitioning package to offered",
      (c) => inOrder(c, [
        "await releaseReservationsByDocIdsTx(tx, staleStockDocIds, (r) => pkgOrderSet.has(r.orderId) || r.packageId === pkg._id, now);",
        'if ((await commitPaidStockReservationStrict(tx, { orderId: primaryOrderId, packageId: pkg._id, stockDocId: chosen.stockDocId, qty: singleItem.qty, nowUtcMs: now })).status === "exhausted") throw new TxAbortSentinel();',
        'const tr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "offered",',
      ]),
    ),
  ]),
  tier2Shell("packages/cloud/src/services/systemOpsService.ts", [
    tier2Rule(
      "watchdog_runs_release_expired_reservations",
      "runFiveMinuteWatchdog runs releaseExpiredReservations(db, now) under stock subtask",
      (c) => /sub\s*\(\s*["']stock["']\s*,\s*\(\s*\)\s*=>\s*releaseExpiredReservations\s*\(\s*db\s*,\s*now\s*\)\s*\)/.test(c),
    ),
    tier2Rule(
      "watchdog_runs_unpaid_orders_sweep_and_flags_heal_failures",
      "runFiveMinuteWatchdog runs opts.runUnpaidOrders() and throws on healFailedOrders > 0",
      (c) => /sub\s*\(\s*["']unpaidOrders["']\s*,\s*async\s*\(\s*\)\s*=>\s*\{\s*const\s+res\s*=\s*await\s+opts\.runUnpaidOrders\s*\(\s*\)\s*;\s*if\s*\(\s*\(\s*res\.healFailedOrders\s*\?\?\s*0\s*\)\s*>\s*0\s*\)\s*throw\s+new\s+Error\s*\(/.test(c),
    ),
  ]),
  tier2Shell("packages/cloud/src/runtime/routes/system.ts", [
    tier2Rule(
      "watchdog_route_wires_sweep_expired_unpaid_orders",
      "cron.fiveMinuteWatchdog wires runUnpaidOrders to mall.sweepExpiredUnpaidOrders with paymentPort",
      (c) => /runUnpaidOrders\s*:\s*\(\s*\)\s*=>\s*mall\.sweepExpiredUnpaidOrders\s*\(\s*ctx\.db\s*,\s*now\s*,\s*\{\s*paymentPort\s*:\s*ctx\.ports\.payment\s*\}\s*\)/.test(c),
    ),
    tier2Rule(
      "wxpay_webhook_route_wires_handle_wxpay_success",
      "webhook.wxpay wires handleWxPaySuccess to mall.handleWxPaySuccessWebhook",
      (c) => /handleWxPaySuccess\s*:\s*\(\s*\{\s*orderId\s*,\s*wxTransactionId\s*\}\s*\)\s*=>\s*mall\.handleWxPaySuccessWebhook\s*\(\s*ctx\.db\s*,\s*\{\s*orderId\s*,\s*wxTransactionId\s*,\s*nowUtcMs\s*:\s*now\s*\}\s*\)/.test(c),
    ),
  ]),
  tier2Shell("packages/cloud/src/runtime/routes/buyer.ts", [
    tier2Rule(
      "buyer_create_order_uses_prepay_rollback_wrapper",
      "buyer.createOrder routes through createBuyerOrderWithPrepay so gateway failed/circuit_open rolls back stock reservation",
      (c) => inOrder(c, [
        '"buyer.createOrder":',
        "await createBuyerOrderWithPrepay(ctx.db, ctx.ports.payment,",
        "createOrder: (args) => mall.createMpBuyerOrder(ctx.db,",
      ]),
    ),
    tier2Rule(
      "buyer_create_order_strips_weaver_and_stock_links",
      "buyer.createOrder projects response via explicit allowlist without reservedStockWeaverId, reservedStockDocId, or preferredWeaverId",
      (c) =>
        /const\s+projectOrder\s*=\s*\([^)]*\)\s*(?::[^=]+)?=>\s*pick\s*\(\s*order\s*,\s*["'][^"']+["']\s*\)/.test(c)
        && /return\s*\{\s*\.\.\.pick\s*\(\s*res\s*,\s*["']timeExpireIso reused["']\s*\)\s*,\s*order\s*:\s*projectOrder\s*\(\s*res\.order\s*\)\s*,\s*payment\s*:\s*\{\s*\.\.\.pick\s*\(\s*res\.payment\s*,/.test(c)
        && !/\b(?:reservedStockWeaverId|reservedStockDocId|preferredWeaverId)\b/.test(c)
        && !/\bObject\.assign\b/.test(c)
        && !/\.\.\.(?!pick\s*\(|optPayParams\s*\(|parseSaveAddressPayload\s*\(|args\b|\((?:latestRefund\b|preferredWeaverShortCode\b|res\.sellabilityByProductId\b|Object\.keys\(payload\)))/.test(c),
    ),
  ]),
  tier2Shell("packages/cloud/src/services/buyerMall/helpers.ts", [
    tier2Rule(
      "transition_shipment_cancelled_voids_tracking",
      "transitionShipmentIfAllowedTx records cancelled trackingNo in voidedTrackingNos",
      (c) => inOrder(c, [
        "export async function transitionShipmentIfAllowedTx(",
        "await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, sh, toStatus,",
        'toStatus === "cancelled" ? voidedTrackingPatch(sh) : {}',
      ]),
    ),
    tier2Rule(
      "cancel_scheduled_mp_pickup_voids_tracking",
      "cancelScheduledMpPickupForRefund cancels pickup and appends cur.trackingNo to voidedTrackingNos",
      (c) => inOrder(c, [
        "export async function cancelScheduledMpPickupForRefund(",
        "await logisticsPort.cancelPickup(ship.kuaidi100TaskId,",
        /transitionDoc\s*\(\s*db\s*,\s*COLLECTIONS\.SHIPMENTS\s*,\s*freshShip\s*,\s*["']ready_to_ship["']\s*,/,
        "...voidedTrackingPatch(cur)",
      ]),
    ),
    tier2Rule(
      "partition_package_partial_return_uses_detach_and_requires_nonempty_sides",
      "partitionPackageForPartialReturn detaches items via detachOrderFromItems and splits only when both sides are non-empty",
      (c) => inOrder(c, [
        "export function partitionPackageForPartialReturn(",
        "const det = detachOrderFromItems(curItems, ord.skuCode, ord.qty);",
        "const canSplit = returnedItems.length > 0 && survivingItems.length > 0;",
        "returnedMin: sumItemsMin(returnedItems), survivingMin: sumItemsMin(survivingItems)",
      ]),
    ),
    tier2Rule(
      "resolve_pending_refund_releases_stock_and_cancels_shipment",
      "resolvePendingRefundByAdmin cancels shipment on buyer_in_making, releases stock on buyer_pre_dispatch, and restocks QC-passed items",
      (c) => inOrder(c, [
        "export async function resolvePendingRefundByAdmin(",
        'if (rule.toStatus === "cancelled_made") {',
        "await reversePackageInTx(tx, freshPkg, {",
        'ref.trigger === "buyer_in_making" ? { cancelShipmentAndSticker: true,',
        'if (ref.trigger === "buyer_pre_dispatch") await releaseStockReservationForOrderOrPackage(db, { orderIds: [ref.orderId], packageId: ref.packageId, nowUtcMs: now });',
        'if (ref.trigger === "buyer_in_making" && qcPassedForStock) await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)), now);',
      ]),
    ),
  ]),
  tier2Shell("packages/cloud/src/services/fulfillment.ts", [
    tier2Rule(
      "reseal_preserves_voided_tracking_nos",
      "sealAndSubmitShipment preserves prior voidedTrackingNos and replaced trackingNo before replaceShipmentOnResealTx",
      (c) => inOrder(c, [
        "const prevShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipDoc._id);",
        "voidedTrackingPatch(prevShip, { activeTrackingNo: shipDoc.trackingNo, extraVoided: shipDoc.voidedTrackingNos })",
        "await replaceShipmentOnResealTx(tx, prevShip.version, targetShipDoc)",
      ]),
    ),
    tier2Rule(
      "kept_stock_qc_delegates_to_kept_stock_module",
      "submitFinishedWork delegates isKeptStockQc to submitKeptStockQcWork",
      (c) => /if\s*\(\s*isKeptStockQc\s*\)\s*return\s+submitKeptStockQcWork\s*\(\s*db\s*,/.test(c),
    ),
    tier2Rule(
      "early_refund_keep_as_stock_requires_approved_qc_before_restock",
      "weaverResolveEarlyRefundChoice restocks cancelled_made only with approved QC and otherwise marks pendingStockQcAt",
      (c) => inOrder(c, [
        "export async function weaverResolveEarlyRefundChoice(",
        'const keptQcPatch = targetStatus === "cancelled_made" && approvedQcReviews.length === 0 && hasRestockable ? { pendingStockQcAt: now } : {};',
        'if (targetStatus === "cancelled_made" && approvedQcReviews.length > 0) stockRegistered = await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)), now);',
      ]),
    ),
  ]),
  tier2Shell("packages/cloud/src/services/douyinCsv/shared.ts", [
    tier2Rule(
      "resolve_douyin_indices_falls_back_to_parent_external_order_id",
      "resolveDouyinExternalOrderIndices falls back to parentExternalOrderId lookup for parent-level refund rows",
      (c) => inOrder(c, [
        "export async function resolveDouyinExternalOrderIndices(",
        'findWhereChunked<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, "parentExternalOrderId", missedIds)',
        "pushToMapList(resolved, parentId, doc);",
      ]),
    ),
  ]),
]);

export const REQUIRED_MAIN_INVARIANTS = Object.freeze([
  "TypeOK",
  "SkuQuantityConservation",
  "NoPoisonedSiblingDispatched",
  "NoStaleWaybillShippedAfterSplit",
  "StockReservationConservation",
]);

export const MUTANT_EXPECTATIONS = Object.freeze({
  no_sibling_poison_isolation: ["NoPoisonedSiblingDispatched"],
  no_partial_refund_split_freeze: ["NoStaleWaybillShippedAfterSplit"],
  no_circuit_open_stock_rollback: ["StockReservationConservation"],
  no_sku_qty_conservation: ["SkuQuantityConservation"],
});

const RUNNER_CONFIG = Object.freeze({
  rootDir: ROOT,
  slug: "order-split-stock",
  moduleName: "OrderSplitStock",
  scriptName: "check-order-split-stock.mjs",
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
  allowBootstrap: false,
  allowCfgOnly: true,
  bootstrapHint: "Run `npm run formal:dispatch-reship -- --bootstrap-only` first.",
});

export { readInvariantsFromCfg };

export function findToolchain(rootDir = ROOT) {
  return findFormalToolchain(rootDir, { expectedSha256: TLA_SHA256 });
}

export function validateOrderSplitStockConfigs(rootDir = ROOT) {
  return validateFormalConfigs(rootDir, RUNNER_CONFIG);
}

export function collectEffectiveOrderSplitCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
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
  effectiveCoveredFiles = collectEffectiveOrderSplitCoveredFiles(rootDir),
) {
  return computeCoveredFilesHashCommon(rootDir, effectiveCoveredFiles);
}

export function runSanySyntaxCheck(rootDir = ROOT, opts = {}) {
  return runSanySyntaxCheckCommon(rootDir, RUNNER_CONFIG, opts);
}

export function checkSkillSyncParity(rootDir = ROOT, syncCommit = SYNC_COMMIT, opts = {}) {
  return checkSkillSyncParityCommon(rootDir, RUNNER_CONFIG, syncCommit, opts);
}

export function evaluateOrderSplitStockDrift(opts = {}) {
  return evaluateFormalDriftCommon(RUNNER_CONFIG, opts);
}

export function runOrderSplitStockCheck(opts = {}) {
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
