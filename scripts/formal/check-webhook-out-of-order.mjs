#!/usr/bin/env node
/**
 * Formal verification runner for:
 *   Out-of-order WeChat Pay & Kuaidi100 webhooks x pickup generation guards x terminal monotonicity
 *   (formal/webhook-out-of-order/WebhookOutOfOrder.tla)
 *
 * Usage:
 *   node scripts/formal/check-webhook-out-of-order.mjs [--bootstrap-only] [--drift-only] [--allow-drift] [--cfg-only] [--main-only] [--mutant <name>] [--trace]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { lexJsTs, scanJsTsModuleSpecifiers } from "../audit/js-lexer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_REL_DIR = "formal/webhook-out-of-order";
const SPEC_FILENAME = "WebhookOutOfOrder.tla";
const MAIN_CFG_FILENAME = "WebhookOutOfOrder.cfg";
const SKILL_REL = ".agents/skills/verify-webhook-out-of-order-formal/SKILL.md";
const JDK_VERSION_TAG = "jdk-21.0.5+11";
const TLA_RELEASE_TAG = "v1.7.4";
const TLA_DOWNLOAD_URL = `https://github.com/tlaplus/tlaplus/releases/download/${TLA_RELEASE_TAG}/tla2tools.jar`;
const TLA_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

export const SYNC_COMMIT = "73f95ca";
export const SYNC_COVERED_SHA256 = "834ecb54ddb4c024d4d349c4527028d2e2392c812cabff9cb8fd46c802ae057f";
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

function inOrder(code, markers) {
  let pos = 0;
  for (const m of markers) {
    if (typeof m === "string") {
      const idx = code.indexOf(m, pos);
      if (idx < 0) return false;
      pos = idx + m.length;
    } else {
      const slice = code.slice(pos);
      const match = m.exec(slice);
      if (!match) return false;
      pos += match.index + Math.max(1, match[0].length);
    }
  }
  return true;
}

function sliceBetween(code, startMarker, endMarker) {
  const start = code.indexOf(startMarker);
  if (start < 0) return "";
  const end = endMarker ? code.indexOf(endMarker, start + startMarker.length) : -1;
  return end > start ? code.slice(start, end) : code.slice(start);
}

const tier2Rule = (id, description, check) => Object.freeze({ id, description, check });
const tier2Shell = (file, invariants) => Object.freeze({ file, invariants: Object.freeze(invariants) });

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

function stripTlaComments(src) {
  return src.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\\\*[^\n]*/g, "");
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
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
  const exe = process.platform === "win32" ? "java.exe" : "java";
  const direct = [path.join(dir, "bin", exe), path.join(dir, "Contents/Home/bin/java")];
  for (const c of direct) {
    if (fs.existsSync(c)) return c;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = path.join(dir, entry.name);
    for (const rel of [path.join("bin", exe), "Contents/Home/bin/java"]) {
      const p = path.join(sub, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

export function findToolchain(rootDir = ROOT) {
  const toolsDir = path.join(rootDir, ".tools/formal");
  const jdkDir = path.join(toolsDir, "jdk");
  const tlaJar = path.join(toolsDir, "tla2tools.jar");
  let javaBin = null;
  let javaSource = null;
  const localJava = findJavaInDir(jdkDir);
  const localVer = localJava ? parseJavaMajorVersion(localJava) : null;
  if (localJava && localVer !== null && localVer >= 11) {
    javaBin = localJava;
    javaSource = `.tools/formal/jdk (JDK ${localVer})`;
  } else if (process.env.JAVA_HOME) {
    const envJava = findJavaInDir(process.env.JAVA_HOME);
    const envVer = envJava ? parseJavaMajorVersion(envJava) : null;
    if (envJava && envVer !== null && envVer >= 11) {
      javaBin = envJava;
      javaSource = `JAVA_HOME (JDK ${envVer})`;
    }
  }
  if (!javaBin) {
    const pathVer = parseJavaMajorVersion("java");
    if (pathVer !== null && pathVer >= 11) {
      javaBin = "java";
      javaSource = `PATH (JDK ${pathVer})`;
    }
  }
  const jarExists = fs.existsSync(tlaJar) && fs.statSync(tlaJar).isFile();
  const jarSha256 = jarExists ? sha256File(tlaJar) : null;
  const jarValid = jarExists && jarSha256 === TLA_SHA256;
  return { available: Boolean(javaBin && jarValid), javaBin, javaSource, tlaJar: jarExists ? tlaJar : null, jarSha256, jarValid };
}

async function downloadFile(url, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp-${process.pid}`;
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}) for ${url}`);
  try {
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpPath));
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    throw err;
  }
}

function mapAdoptiumPlatform() {
  const osMap = { darwin: "mac", linux: "linux", win32: "windows" };
  const archMap = { arm64: "aarch64", x64: "x64" };
  const adoptOs = osMap[process.platform];
  const adoptArch = archMap[process.arch];
  if (!adoptOs || !adoptArch) throw new Error(`Unsupported platform/arch: ${process.platform}/${process.arch}`);
  return { adoptOs, adoptArch };
}

async function bootstrapToolchain(rootDir = ROOT) {
  const toolsDir = path.join(rootDir, ".tools/formal");
  const jdkDir = path.join(toolsDir, "jdk");
  const tlaJar = path.join(toolsDir, "tla2tools.jar");
  const existing = findToolchain(rootDir);
  let javaSource = existing.javaSource;
  if (!existing.javaBin) {
    const { adoptOs, adoptArch } = mapAdoptiumPlatform();
    const ext = adoptOs === "windows" ? "zip" : "tar.gz";
    const url = `https://api.adoptium.net/v3/binary/version/${encodeURIComponent(JDK_VERSION_TAG)}/${adoptOs}/${adoptArch}/jdk/hotspot/normal/eclipse`;
    const archivePath = path.join(toolsDir, `temurin-${JDK_VERSION_TAG}-${adoptOs}-${adoptArch}.${ext}`);
    console.log(`[bootstrap] Downloading pinned Temurin ${JDK_VERSION_TAG} (${adoptOs}/${adoptArch})...`);
    await downloadFile(url, archivePath);
    fs.rmSync(jdkDir, { recursive: true, force: true });
    fs.mkdirSync(jdkDir, { recursive: true });
    if (ext === "tar.gz") execFileSync("tar", ["-xzf", archivePath, "-C", jdkDir], { stdio: "inherit" });
    else execFileSync("unzip", ["-q", archivePath, "-d", jdkDir], { stdio: "inherit" });
    fs.unlinkSync(archivePath);
    const extracted = findJavaInDir(jdkDir);
    const ver = extracted ? parseJavaMajorVersion(extracted) : null;
    if (!extracted || ver === null || ver < 11) throw new Error(`Downloaded JDK in ${jdkDir} failed version check`);
    javaSource = `.tools/formal/jdk (${JDK_VERSION_TAG}, JDK ${ver})`;
  }
  if (!fs.existsSync(tlaJar)) {
    console.log(`[bootstrap] Downloading pinned tla2tools.jar (${TLA_RELEASE_TAG})...`);
    await downloadFile(TLA_DOWNLOAD_URL, tlaJar);
  }
  const actualHash = sha256File(tlaJar);
  if (actualHash !== TLA_SHA256) {
    throw new Error(`tla2tools.jar SHA-256 mismatch (expected ${TLA_SHA256}, actual ${actualHash})`);
  }
  console.log(`[toolchain] Java: ${javaSource}`);
  console.log(`[toolchain] TLC:  ${TLA_RELEASE_TAG} (sha256:${actualHash.slice(0, 12)}...)`);
  console.log("[bootstrap] Toolchain ready.");
}

export function readInvariantsFromCfg(cfgPath) {
  if (!fs.existsSync(cfgPath)) return [];
  const raw = stripTlaComments(fs.readFileSync(cfgPath, "utf8"));
  const invs = [];
  let inBlock = false;
  const SECTION_RE = /^\s*(?:SPECIFICATION|INIT|NEXT|CONSTANTS?|PROPERTIES|PROPERTY|SYMMETRY|VIEW|CONSTRAINTS?|ACTION_CONSTRAINTS?|CHECK_DEADLOCK|POSTCONDITION|ALIAS|INVARIANT|INVARIANTS)\b/;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const singleM = trimmed.match(/^INVARIANT\s+(\w+)/);
    if (singleM) { invs.push(singleM[1]); inBlock = false; continue; }
    const blockM = trimmed.match(/^INVARIANTS(?:\s+(.*))?$/);
    if (blockM) {
      inBlock = true;
      for (const tok of (blockM[1] ?? "").trim().split(/\s+/)) if (/^\w+$/.test(tok)) invs.push(tok);
      continue;
    }
    if (SECTION_RE.test(trimmed)) { inBlock = false; continue; }
    if (inBlock) for (const tok of trimmed.split(/\s+/)) if (/^\w+$/.test(tok)) invs.push(tok);
  }
  return [...new Set(invs)];
}

export function validateWebhookOutOfOrderConfigs(rootDir = ROOT) {
  const modelDir = path.join(rootDir, MODEL_REL_DIR);
  const specPath = path.join(modelDir, SPEC_FILENAME);
  const mainCfgPath = path.join(modelDir, MAIN_CFG_FILENAME);
  const mutantsDir = path.join(modelDir, "mutants");
  const errors = [];
  if (!fs.existsSync(specPath) || !fs.statSync(specPath).isFile()) {
    errors.push(`Missing TLA+ spec: ${path.relative(rootDir, specPath)}`);
  }
  let mainInvariants = [];
  if (!fs.existsSync(mainCfgPath) || !fs.statSync(mainCfgPath).isFile()) {
    errors.push(`Missing main config: ${path.relative(rootDir, mainCfgPath)}`);
  } else {
    mainInvariants = readInvariantsFromCfg(mainCfgPath);
    if (mainInvariants.length === 0) errors.push(`${MAIN_CFG_FILENAME} declares 0 invariants — refusing silent pass`);
    for (const req of REQUIRED_MAIN_INVARIANTS) {
      if (!mainInvariants.includes(req)) {
        errors.push(`${MAIN_CFG_FILENAME} missing required invariant '${req}' (found: [${mainInvariants.join(", ")}])`);
      }
    }
  }
  let mutantFiles = [];
  if (!fs.existsSync(mutantsDir) || !fs.statSync(mutantsDir).isDirectory()) {
    errors.push(`Missing mutants directory: ${path.relative(rootDir, mutantsDir)}`);
  } else {
    mutantFiles = fs.readdirSync(mutantsDir).filter((f) => f.endsWith(".cfg")).sort();
    const presentNames = new Set(mutantFiles.map((f) => f.replace(/\.cfg$/, "")));
    for (const [expectedName, expectedInvs] of Object.entries(MUTANT_EXPECTATIONS)) {
      if (!presentNames.has(expectedName)) {
        errors.push(`Missing required mutant config '${expectedName}.cfg' in ${path.relative(rootDir, mutantsDir)}`);
        continue;
      }
      const mutantTla = path.join(mutantsDir, `${expectedName}.tla`);
      if (fs.existsSync(mutantTla) && !/^={4,}[ \t]*$/m.test(fs.readFileSync(mutantTla, "utf8"))) {
        errors.push(`Mutant spec '${expectedName}.tla' missing closing ==== module delimiter`);
      }
      const mutantInvs = readInvariantsFromCfg(path.join(mutantsDir, `${expectedName}.cfg`));
      for (const inv of expectedInvs) {
        if (!mutantInvs.includes(inv)) errors.push(`Mutant config '${expectedName}.cfg' missing expected invariant '${inv}'`);
      }
    }
    if (mutantFiles.length === 0) errors.push(`No mutant .cfg files found in ${path.relative(rootDir, mutantsDir)}`);
  }
  return { ok: errors.length === 0, errors, specPath, mainCfgPath, mutantsDir, mainInvariants, mutantFiles };
}

function parseTlcOutput(output) {
  const violatedInvs = [...output.matchAll(/Error:\s+Invariant\s+(\w+)\s+is\s+violated\./g)].map((m) => m[1]);
  const deadlock = /Error:\s+Deadlock reached\./.test(output);
  const syntaxOrSemanticErr = /Semantic errors:|Lexical error|Was expecting|Parsing or semantic analysis failed|Exception in thread|TLC threw an unexpected exception/i.test(output);
  const modelCompletedOk = /Model checking completed\. No error has been found\./.test(output);
  const statesMatch = output.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found/);
  const states = statesMatch ? { generated: Number(statesMatch[1]), distinct: Number(statesMatch[2]) } : null;
  const elapsedMatch = output.match(/Finished in\s+(.+?)\s+at/);
  const elapsed = elapsedMatch ? elapsedMatch[1] : null;
  return { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed };
}

function runTlcIsolated(javaBin, tlaJar, specPath, cfgPath, label, mutantTlaPath = null) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-tlc-${label}-`));
  try {
    const tmpSpec = path.join(workDir, SPEC_FILENAME);
    const tmpCfg = path.join(workDir, "run.cfg");
    const metaDir = path.join(workDir, "meta");
    fs.copyFileSync(specPath, tmpSpec);
    let runSpecName = SPEC_FILENAME;
    if (mutantTlaPath && fs.existsSync(mutantTlaPath)) {
      runSpecName = path.basename(mutantTlaPath);
      fs.copyFileSync(mutantTlaPath, path.join(workDir, runSpecName));
    }
    fs.copyFileSync(cfgPath, tmpCfg);
    fs.mkdirSync(metaDir, { recursive: true });
    const res = spawnSync(
      javaBin,
      ["-XX:+UseParallelGC", "-cp", tlaJar, "tlc2.TLC", "-workers", "auto", "-cleanup", "-metadir", metaDir, "-config", "run.cfg", runSpecName],
      { cwd: workDir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 120_000 },
    );
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    return { status: res.status, output, parsed: parseTlcOutput(output) };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function resolveLocalModule(rootDir, fromAbs, spec) {
  let base;
  if (spec.startsWith("@wxtz/shared/")) base = path.join(rootDir, "packages/shared/src", spec.slice("@wxtz/shared/".length));
  else base = path.resolve(path.dirname(fromAbs), spec);
  const candidates = [base];
  if (/\.[cm]?js$/.test(base)) {
    candidates.push(base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"), base.replace(/\.mjs$/, ".mts"), base.replace(/\.cjs$/, ".cts"));
  }
  candidates.push(`${base}.ts`, `${base}.mts`, `${base}.cts`, `${base}.js`, `${base}.mjs`, `${base}.cjs`, path.join(base, "index.ts"), path.join(base, "index.mts"), path.join(base, "index.js"));
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

export function collectEffectiveWebhookOutOfOrderCoveredFiles(rootDir = ROOT, rootFiles = COVERED_FILES) {
  const seen = new Set(rootFiles);
  const mutantsDir = path.join(rootDir, MODEL_REL_DIR, "mutants");
  if (fs.existsSync(mutantsDir)) {
    for (const f of fs.readdirSync(mutantsDir).sort()) {
      if (f.endsWith(".cfg") || f.endsWith(".tla")) seen.add(`${MODEL_REL_DIR}/mutants/${f}`);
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
      if (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("@wxtz/shared/")) continue;
      const resolved = resolveLocalModule(rootDir, abs, spec);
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

export function computeCoveredFilesHash(rootDir = ROOT, effectiveCoveredFiles = collectEffectiveWebhookOutOfOrderCoveredFiles(rootDir)) {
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

export function runSanySyntaxCheck(rootDir = ROOT, opts = {}) {
  const specPath = opts.specPath ?? path.join(rootDir, MODEL_REL_DIR, SPEC_FILENAME);
  if (!fs.existsSync(specPath) || !fs.statSync(specPath).isFile()) {
    return { ok: false, skipped: false, errors: [`Missing TLA+ spec: ${path.relative(rootDir, specPath)}`], output: "" };
  }
  const specLines = fs.readFileSync(specPath, "utf8").split(/\r?\n/);
  let closingIdx = -1;
  for (let i = specLines.length - 1; i >= 0; i -= 1) {
    if (/^={4,}[ \t]*$/.test(specLines[i] ?? "")) { closingIdx = i; break; }
  }
  if (closingIdx < 0) return { ok: false, skipped: false, errors: [`${SPEC_FILENAME} missing closing ==== module delimiter`], output: "" };
  const trailing = specLines.slice(closingIdx + 1).join("\n").trim();
  if (trailing.length > 0) return { ok: false, skipped: false, errors: [`${SPEC_FILENAME} contains trailing content after closing ====: ${trailing.slice(0, 80)}`], output: "" };
  const toolchain = findToolchain(opts.toolchainRootDir ?? rootDir);
  if (!toolchain.available || !toolchain.javaBin || !toolchain.tlaJar) {
    return { ok: false, skipped: false, errors: ["Formal TLA+ toolchain (.tools/formal/tla2tools.jar + Java >= 11) unavailable for SANY syntax check"], output: "" };
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-sany-webhook-"));
  try {
    fs.copyFileSync(specPath, path.join(workDir, SPEC_FILENAME));
    const res = spawnSync(toolchain.javaBin, ["-cp", toolchain.tlaJar, "tla2sany.SANY", SPEC_FILENAME], { cwd: workDir, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 30_000 });
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const errors = [];
    if (res.status !== 0) errors.push(`SANY exited with status ${res.status}`);
    if (/(?:Semantic errors:|Fatal errors|Lexical error|Was expecting|Parsing or semantic analysis failed|\*\*\*\s*Errors:|Exception in thread|Aborted)/i.test(output)) {
      errors.push(`SANY reported TLA+ syntax/semantic error in ${SPEC_FILENAME}`);
    }
    if (!/Semantic processing of module WebhookOutOfOrder/.test(output)) {
      errors.push("SANY did not complete semantic processing of module WebhookOutOfOrder");
    }
    return { ok: errors.length === 0, skipped: false, errors, output };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function filterSourceCoveredFiles(files) {
  return files.filter((f) => !/\.(?:tla|cfg|mmd)$/.test(f) && path.posix.basename(f) !== "README.md");
}

export function checkSkillSyncParity(rootDir = ROOT, syncCommit = SYNC_COMMIT, opts = {}) {
  const skillPath = path.join(rootDir, SKILL_REL);
  if (!fs.existsSync(skillPath)) return [`Missing ${SKILL_REL}`];
  const src = fs.readFileSync(skillPath, "utf8");
  const errors = [];
  const m = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COMMIT\*\*[:：]\s*`([0-9a-f]{7,40})`/m);
  if (!m) {
    errors.push(`Could not parse anchored \`- **SYNC_COMMIT**：\\\`<hash>\\\`\` from ${SKILL_REL}`);
  } else {
    const skillHash = m[1];
    if (opts.skipGit) {
      if (skillHash !== syncCommit) errors.push(`SYNC_COMMIT mismatch: check-webhook-out-of-order.mjs="${syncCommit}" vs SKILL.md="${skillHash}"`);
    } else {
      try {
        const resolvedScript = execFileSync("git", ["rev-parse", "--verify", `${syncCommit}^{commit}`], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
        const resolvedSkill = execFileSync("git", ["rev-parse", "--verify", `${skillHash}^{commit}`], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
        if (resolvedScript !== resolvedSkill) errors.push(`SYNC_COMMIT mismatch: check-webhook-out-of-order.mjs="${syncCommit}" vs SKILL.md="${skillHash}"`);
      } catch (err) {
        errors.push(`SYNC_COMMIT git resolution failed (script="${syncCommit}", SKILL.md="${skillHash}"): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : SYNC_COVERED_SHA256;
  if (typeof syncCoveredSha256 !== "string" || !/^[0-9a-f]{64}$/.test(syncCoveredSha256)) {
    errors.push(`SYNC_COVERED_SHA256 is missing or invalid ("${String(syncCoveredSha256 ?? "")}") — refusing fail-open`);
  } else {
    const hm = src.match(/^[ \t]*[-*]\s*\*\*SYNC_COVERED_SHA256\*\*[:：]\s*`([0-9a-f]{64})`/m);
    if (!hm) errors.push(`Could not parse anchored \`- **SYNC_COVERED_SHA256**：\\\`<sha256>\\\`\` from ${SKILL_REL}`);
    else if (hm[1] !== syncCoveredSha256) errors.push(`SYNC_COVERED_SHA256 mismatch: check-webhook-out-of-order.mjs="${syncCoveredSha256.slice(0, 12)}" vs SKILL.md="${hm[1].slice(0, 12)}"`);
  }
  for (const rel of opts.coveredFiles ?? COVERED_FILES) {
    if (!src.includes(`\`${rel}\``)) errors.push(`COVERED_FILES entry missing from ${SKILL_REL}: \`${rel}\``);
  }
  for (const entry of TIER2_SHELL_GUARDS) {
    if (!src.includes(`\`${entry.file}\``)) errors.push(`TIER2_SHELL_GUARDS entry missing from ${SKILL_REL}: \`${entry.file}\``);
  }
  return errors;
}

export function evaluateWebhookOutOfOrderDrift(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const syncCommit = opts.syncCommit ?? SYNC_COMMIT;
  const syncCoveredSha256 = opts.syncCoveredSha256 !== undefined ? opts.syncCoveredSha256 : SYNC_COVERED_SHA256;
  const rootFiles = opts.coveredFiles ?? COVERED_FILES;
  const effectiveCoveredFiles = collectEffectiveWebhookOutOfOrderCoveredFiles(rootDir, rootFiles);
  const actualCoveredSha256 = computeCoveredFilesHash(rootDir, effectiveCoveredFiles);
  const coveredHashMatched = Boolean(syncCoveredSha256) && actualCoveredSha256 === syncCoveredSha256;
  const sidecarMismatches = checkTier1RelativeSidecars(rootDir, rootFiles);
  const tier2Report = checkTier2ShellGuards(rootDir);
  const cfgValidation = validateWebhookOutOfOrderConfigs(rootDir);
  const skillMismatches = checkSkillSyncParity(rootDir, syncCommit, { skipGit: opts.skipGit, syncCoveredSha256, coveredFiles: rootFiles });
  const sany = opts.skipSany ? { ok: true, skipped: true, errors: [], output: "" } : runSanySyntaxCheck(rootDir, { specPath: cfgValidation.specPath, toolchainRootDir: opts.toolchainRootDir });
  let committedDiff = "";
  let workingDiff = "";
  let staleSyncCommits = [];
  let gitError = null;
  if (!opts.skipGit) {
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", syncCommit, "HEAD"], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      committedDiff = execFileSync("git", ["diff", "--stat", `${syncCommit}..HEAD`, "--", ...effectiveCoveredFiles], { cwd: rootDir, encoding: "utf8" }).trim();
      workingDiff = execFileSync("git", ["status", "--short", "--", ...effectiveCoveredFiles], { cwd: rootDir, encoding: "utf8" }).trim();
      const sourceCoveredFiles = filterSourceCoveredFiles(effectiveCoveredFiles);
      if (sourceCoveredFiles.length > 0) {
        const revListOut = execFileSync("git", ["rev-list", "--oneline", `${syncCommit}..HEAD`, "--", ...sourceCoveredFiles], { cwd: rootDir, encoding: "utf8" }).trim();
        staleSyncCommits = revListOut ? revListOut.split(/\r?\n/).filter(Boolean) : [];
      }
    } catch (err) {
      gitError = err instanceof Error ? err.message : String(err);
    }
  }
  const coveredHashMismatch = coveredHashMatched ? null : `Covered files SHA-256 mismatch: expected="${String(syncCoveredSha256).slice(0, 12)}" vs actual="${actualCoveredSha256.slice(0, 12)}"`;
  const staleSyncMismatch = staleSyncCommits.length === 0 ? null : `SYNC_COMMIT ${syncCommit} is stale: ${staleSyncCommits.length} commit(s) modified covered source files since SYNC_COMMIT (${staleSyncCommits.join("; ")})`;
  const ok = Boolean(
    coveredHashMatched
    && staleSyncCommits.length === 0
    && !gitError
    && sidecarMismatches.length === 0
    && tier2Report.ok
    && cfgValidation.ok
    && skillMismatches.length === 0
    && sany.ok,
  );
  return {
    ok,
    hasDrift: !ok,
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
    cfgValidation,
    skillMismatches,
    sany,
    gitError,
  };
}

function collectDriftErrors(drift) {
  const errs = [];
  if (drift.coveredHashMismatch) errs.push(drift.coveredHashMismatch);
  if (drift.staleSyncMismatch) errs.push(drift.staleSyncMismatch);
  if (drift.gitError) errs.push(`git ancestry/diff check failed: ${drift.gitError}`);
  errs.push(...drift.sidecarMismatches, ...drift.tier2Failures, ...drift.skillMismatches, ...drift.cfgValidation.errors, ...drift.sany.errors);
  return errs;
}

function printDriftReport(opts = {}) {
  const report = evaluateWebhookOutOfOrderDrift(opts);
  console.log(
    `\n=== WebhookOutOfOrder Dual-Tier Drift & Syntax Check (SYNC_COMMIT=${report.syncCommit}, tier1Sha256=${report.actualCoveredSha256.slice(0, 12)}, ${report.effectiveCoveredFiles.length} Tier-1 files, ${report.tier2CheckedFiles.length} Tier-2 shells) ===`,
  );
  if (report.coveredHashMismatch) console.error(`[DRIFT] ${report.coveredHashMismatch}`);
  if (report.staleSyncMismatch) console.error(`[DRIFT] ${report.staleSyncMismatch}`);
  if (report.committedDiff) console.error(`[DRIFT] Committed changes in Tier-1 covered files since SYNC_COMMIT:\n${report.committedDiff}`);
  if (report.workingDiff) console.error(`[DRIFT] Uncommitted working-tree changes in Tier-1 covered files:\n${report.workingDiff}`);
  for (const e of report.sidecarMismatches) console.error(`[SIDECAR] ${e}`);
  for (const e of report.tier2Failures) console.error(`[TIER2] ${e}`);
  for (const e of report.skillMismatches) console.error(`[PARITY] ${e}`);
  for (const e of report.cfgValidation.errors) console.error(`[CONFIG] ${e}`);
  for (const e of report.sany.errors) console.error(`[SANY] ${e}`);
  if (!report.sany.ok && report.sany.output) console.error(report.sany.output);
  if (report.gitError) console.error(`[DRIFT] Unable to verify SYNC_COMMIT ancestry / git diff (${report.gitError}) — failing closed`);
  if (report.ok) console.log("Clean: zero drift in Tier-1 covered files (non-transitive SHA-256 + fail-closed relative-sidecar guard), all Tier-2 shell invariants passed, config/SKILL parity ok, and SANY syntax check passed.");
  return report;
}

export function runWebhookOutOfOrderCheck(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const cfgOnly = Boolean(opts.cfgOnly);
  const driftOnly = Boolean(opts.driftOnly);
  const allowDrift = Boolean(opts.allowDrift);
  const mainOnly = Boolean(opts.mainOnly);
  const onlyMutant = opts.onlyMutant ?? null;
  const showTrace = Boolean(opts.showTrace);
  const silent = Boolean(opts.silent);
  const log = (...m) => { if (!silent) console.log(...m); };
  const logErr = (...m) => { if (!silent) console.error(...m); };

  if (driftOnly) {
    const drift = silent ? evaluateWebhookOutOfOrderDrift({ rootDir }) : printDriftReport({ rootDir });
    const driftErrors = collectDriftErrors(drift);
    if (!drift.ok) logErr("\n[FAIL] Formal webhook-out-of-order drift/syntax check failed.");
    return { ok: drift.ok, cfgOnly: false, driftOnly: true, drift, validation: drift.cfgValidation, mainPassed: false, main: null, mutants: [], errors: driftErrors };
  }
  const validation = validateWebhookOutOfOrderConfigs(rootDir);
  if (!validation.ok) {
    for (const e of validation.errors) logErr(`[CONFIG] ${e}`);
    return { ok: false, cfgOnly, driftOnly: false, drift: null, validation, mainPassed: false, main: null, mutants: [], errors: [...validation.errors] };
  }
  if (cfgOnly) {
    log(`[cfg-only] Validated ${SPEC_FILENAME}, ${MAIN_CFG_FILENAME} (${validation.mainInvariants.length} invariants), and ${validation.mutantFiles.length} mutant configs.`);
    return { ok: true, cfgOnly: true, driftOnly: false, drift: null, validation, mainPassed: false, main: null, mutants: [], errors: [] };
  }
  const toolchain = findToolchain(rootDir);
  if (!toolchain.available) {
    const errMsg = !toolchain.javaBin
      ? "Java >= 11 not found. Run `node scripts/formal/check-webhook-out-of-order.mjs --bootstrap-only` first."
      : !toolchain.tlaJar
        ? `Missing ${path.join(rootDir, ".tools/formal/tla2tools.jar")}. Run --bootstrap-only first.`
        : `tla2tools.jar SHA-256 mismatch (expected ${TLA_SHA256}, actual ${toolchain.jarSha256}).`;
    logErr(`[toolchain] ${errMsg}`);
    return { ok: false, cfgOnly: false, driftOnly: false, drift: null, validation, mainPassed: false, main: null, mutants: [], errors: [errMsg] };
  }
  log(`[toolchain] Java: ${toolchain.javaSource}`);
  log(`[toolchain] TLC:  ${TLA_RELEASE_TAG} (sha256:${toolchain.jarSha256.slice(0, 12)}...)`);
  const drift = silent ? evaluateWebhookOutOfOrderDrift({ rootDir }) : printDriftReport({ rootDir });
  const errors = [];
  if (!drift.sany.ok) return { ok: false, cfgOnly: false, driftOnly: false, drift, validation, mainPassed: false, main: null, mutants: [], errors: [...drift.sany.errors] };
  if (!drift.ok) {
    if (allowDrift) logErr("[WARN] --allow-drift active; proceeding with TLC for iterative modeling ONLY (NOT valid for gate pass).");
    else { logErr("[FAIL] Covered source/model drift detected."); errors.push(...collectDriftErrors(drift)); }
  }
  let mainPassed = true;
  let mainResult = null;
  if (!onlyMutant) {
    log(`\n=== Main Model (${MAIN_CFG_FILENAME}) ===`);
    const run = runTlcIsolated(toolchain.javaBin, toolchain.tlaJar, validation.specPath, validation.mainCfgPath, "webhook-main");
    const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
    const statsStr = states ? `${states.generated} generated, ${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;
    mainPassed = Boolean(modelCompletedOk && !deadlock && !syntaxOrSemanticErr && violatedInvs.length === 0);
    mainResult = { passed: mainPassed, violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed, output: run.output };
    if (mainPassed) log(`  [PASS] All ${validation.mainInvariants.length} invariants hold, 0 deadlocks [${statsStr}]`);
    else {
      const reason = syntaxOrSemanticErr ? "TLA+ syntax/semantic error" : deadlock ? "Deadlock reached" : violatedInvs.length > 0 ? `violated ${violatedInvs.join(", ")}` : `unexpected TLC termination (exit=${run.status})`;
      logErr(`  [FAIL] ${MAIN_CFG_FILENAME}: ${reason} [${statsStr}]`);
      if (showTrace || syntaxOrSemanticErr) logErr(run.output);
      errors.push(`Main model failed: ${reason}`);
    }
  }
  const mutantResults = [];
  if (!mainOnly) {
    const targetFiles = onlyMutant ? validation.mutantFiles.filter((f) => f === `${onlyMutant}.cfg` || f === onlyMutant) : validation.mutantFiles;
    if (onlyMutant && targetFiles.length === 0) {
      const msg = `--mutant '${onlyMutant}' matched 0 mutant configs in ${path.relative(rootDir, validation.mutantsDir)}`;
      logErr(`  [FAIL] ${msg}`);
      errors.push(msg);
    }
    log(`\n=== Mutants (${targetFiles.length}) ===`);
    for (const file of targetFiles) {
      const name = file.replace(/\.cfg$/, "");
      const cfgPath = path.join(validation.mutantsDir, file);
      const mutantTlaPath = path.join(validation.mutantsDir, `${name}.tla`);
      const expected = MUTANT_EXPECTATIONS[name] ?? [];
      const run = runTlcIsolated(toolchain.javaBin, toolchain.tlaJar, validation.specPath, cfgPath, `webhook-mutant-${name}`, fs.existsSync(mutantTlaPath) ? mutantTlaPath : null);
      const { violatedInvs, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed } = run.parsed;
      const statsStr = states ? `${states.distinct} distinct${elapsed ? `, ${elapsed}` : ""}` : `exit=${run.status}`;
      const caught = !syntaxOrSemanticErr && !deadlock && violatedInvs.length > 0 && (expected.length === 0 || violatedInvs.some((v) => expected.includes(v)));
      mutantResults.push({ name, passed: caught, violatedInvs, expected, deadlock, syntaxOrSemanticErr, modelCompletedOk, states, elapsed, output: run.output });
      if (caught) log(`  [PASS] ${name}: caught (${violatedInvs.join(", ")}) [${statsStr}]`);
      else {
        const reason = syntaxOrSemanticErr ? "TLA+ syntax/semantic error" : deadlock ? "Deadlock reached instead of expected invariant" : violatedInvs.length > 0 ? `violated ${violatedInvs.join(", ")} (expected ${expected.join("|")})` : modelCompletedOk ? "NOT CAUGHT (model passed!)" : `unexpected TLC termination (exit=${run.status})`;
        logErr(`  [FAIL] ${name}: ${reason} [${statsStr}]`);
        if (showTrace || syntaxOrSemanticErr) logErr(run.output);
        errors.push(`Mutant ${name} failed: ${reason}`);
      }
    }
  }
  const modelOk = (onlyMutant ? true : mainPassed) && mutantResults.every((m) => m.passed);
  if (modelOk) log(`\n[formal] TLC verified covered files SHA-256: ${drift.actualCoveredSha256}`);
  return { ok: errors.length === 0 && modelOk, cfgOnly: false, driftOnly: false, drift, validation, mainPassed, main: mainResult, mutants: mutantResults, errors };
}

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "bootstrap-only": { type: "boolean", default: false },
      "cfg-only": { type: "boolean", default: false },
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
    cfgOnly: Boolean(values["cfg-only"]),
    driftOnly: Boolean(values["drift-only"]),
    allowDrift: Boolean(values["allow-drift"]),
    mainOnly: Boolean(values["main-only"]),
    showTrace: Boolean(values.trace),
    onlyMutant: values.mutant ?? null,
  };
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.bootstrapOnly) {
    bootstrapToolchain(ROOT).catch((err) => {
      console.error(`[bootstrap] FAILED: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
  } else {
    const result = runWebhookOutOfOrderCheck(cli);
    process.exit(result.ok ? 0 : 1);
  }
}
