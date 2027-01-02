import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { percentile, verifyPersistedDoubleEntryLedger, type PersistedDbSnapshot } from "../sim/_lib/cloudSim.ts";
import { assertPlanB30DayReportAndDb } from "../sim/_lib/planBP2Benchmarks.ts";
import { assertSoak72hReportAndDb } from "../sim/_lib/unattendedSoakChecks.ts";
import { assertFinalReconcileResponse } from "./financeValidators.ts";
import { P2_REQUIRED_CHECKS } from "./receiptScenarioRules.ts";
import { isRecord, type ReceiptFinancialSummary } from "./types.ts";
import { assertNoNegativeYarnFloorOverride, readJsonObject } from "./validators.ts";

export interface TapOkTest {
  num: number;
  title: string;
}

export interface TapSummary {
  tests: number | null; pass: number | null; fail: number | null; cancelled: number | null;
  skipped: number | null; todo: number | null; okCount: number; notOkCount: number;
  bailOutCount: number; planCount: number | null; duplicatePlanLines: boolean;
  okTests: TapOkTest[]; duplicateSummaryBlocks: boolean; malformedSummaryLines: string[]; skippedLines: string[];
}

export function parseNodeTapSummary(tapText: string): TapSummary {
  const normalized = tapText.replace(/\r\n?/g, "\n");
  const allNums = (key: string): number[] =>
    [...normalized.matchAll(new RegExp(`^#\\s+${key}\\s+(\\d+)\\s*$`, "gm"))].map((m) => Number(m[1]));
  const testNums = allNums("tests"), passNums = allNums("pass"), failNums = allNums("fail");
  const cancelledNums = allNums("cancelled"), skippedNums = allNums("skipped"), todoNums = allNums("todo");
  const planNums = [...normalized.matchAll(/^1\.\.(\d+)\s*$/gm)].map((m) => Number(m[1]));
  const sumOrNull = (vals: number[]): number | null => (vals.length === 0 ? null : vals.reduce((acc, n) => acc + n, 0));
  const malformedSummaryLines = [...normalized.matchAll(/^#\s+(?:tests|pass|fail|cancelled|skipped|todo)\b.*$/gm)]
    .map((m) => m[0])
    .filter((line) => !/^#\s+(?:tests|pass|fail|cancelled|skipped|todo)\s+\d+\s*$/.test(line));
  const skippedLines = [
    ...normalized.matchAll(/^\s*(?:(?:ok|not ok)(?:\s+\d+)?(?:\s+-)?(?:\s+.*?)?|1\.\.0)\s+#\s*(?:SKIP|TODO)\b.*$/gim),
  ].map((m) => m[0].trim());
  const okTests: TapOkTest[] = [...normalized.matchAll(/^ok\s+(\d+)\s+-\s+(.+)$/gm)].map((m) => ({
    num: Number(m[1]), title: m[2]!.trim(),
  }));
  const notOkCount = [...normalized.matchAll(/^\s*not ok(?:\s|$)/gm)].length;
  const bailOutCount = [...normalized.matchAll(/^\s*Bail out!/gm)].length;
  const duplicateSummaryBlocks = [testNums, passNums, failNums, cancelledNums, skippedNums, todoNums].some((a) => a.length > 1);
  return {
    tests: testNums.length === 1 ? testNums[0]! : null, pass: passNums.length === 1 ? passNums[0]! : null,
    fail: sumOrNull(failNums), cancelled: sumOrNull(cancelledNums), skipped: sumOrNull(skippedNums), todo: sumOrNull(todoNums),
    okCount: okTests.length, notOkCount, bailOutCount, planCount: planNums.length === 1 ? planNums[0]! : null,
    duplicatePlanLines: planNums.length > 1, okTests, duplicateSummaryBlocks, malformedSummaryLines, skippedLines,
  };
}

export const P2_FUZZ_SUITES = [
  "packages/shared/src/__tests__/wave1_properties.test.ts",
  "packages/cloud/src/__tests__/fast_check_invariants.test.ts",
  "packages/cloud/src/__tests__/stateful_conformance.test.ts",
  "packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts",
  "packages/workstation/src/__tests__/stateful_wal_crash_conformance.test.ts",
] as const;

export type P2FuzzSuite = (typeof P2_FUZZ_SUITES)[number];

export const P2_FUZZ_MIN_RUNS = 500;
export const P2_FUZZ_MIN_EXECUTED_COMMANDS = 5000;
export const P2_FUZZ_PROOF_SUITE: P2FuzzSuite = "packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts";

export const P2_FUZZ_SUITE_REQUIRED_TESTS: Readonly<Record<P2FuzzSuite, readonly string[]>> = {
  "packages/shared/src/__tests__/wave1_properties.test.ts": [
    "Wave 1 property: calculateBomMaterialCost stays integer-safe, >= net cost, and monotonic in wasteRateBp",
    "Wave 1 property: isCorruptedExcelOrderId accepts 16-22 digit IDs and rejects scientific or precision-truncated IDs",
    "Wave 1 property: extractWeaverShortCode round-trips D1-<province><year><seq>-<name> aliases",
    "Wave 1 property: computeTaxBrakeSafeStock keeps adjustedSafeQty within [readyStockQty, max(baseSafeQty, readyStockQty)] and zeroes craftCapQty past hardStop",
    "Wave 1 regression: csvParsers aligns orderType/aftersale/spot aliases and handles dirty GB18030 bytes safely",
    "BP14-D4: shared package status sets, tightened Law6, and structured csvParsers fatalWarnings",
  ],
  "packages/cloud/src/__tests__/fast_check_invariants.test.ts": [
    "Wave 1 regression: dispatchTickLock is hard-protected from admin config mutation",
    "Wave 1 property (fc.scheduler): concurrent accruals and yarn debits always preserve double-entry balance and non-negative pools",
  ],
  "packages/cloud/src/__tests__/stateful_conformance.test.ts": [
    "Suite 1: DispatchReship.tla stateful trace conformance across real cloud actions",
    "Suite 2: Ready-stock buyer.createOrder x gateway ok/failed/circuit_open x expiration watchdog preserves zero leaked reservations and ledger balance",
    "Suite 3 Mutant 1 (Law 1): rejects ledger vs WeaverAccountDoc drift and duplicate package across active settlement batches",
    "Suite 3 Mutant 2 (Law 2): rejects leaked WeaverStockDoc reservation pointing to a closed OrderDoc",
    "Suite 3 Mutant 3 (Law 3 / Law 6): blocks overlapping confirmedRefundOrderIds & pendingAftersaleOrderIds on write and in world oracle",
    "Suite 3 Mutant 4 (Law 4): rejects duplicate live Doudian tracks (AtMostOneLiveBooking) and untracked live tracks (NoSilentLiveBooking)",
    "Suite 3 Mutant 5 (Law 5): rejects duplicate pending DispatchOfferDocs on the same package",
    "Suite 3 Mutant 6 (Law 3): detects orphan orderPackage references and InMemoryDb rejects orphan writes atomically",
  ],
  "packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts": [
    "Stateful property-based fuzzing: seeded multi-topology sequences x 25 interleaved steps preserve all 5 global invariants",
  ],
  "packages/workstation/src/__tests__/stateful_wal_crash_conformance.test.ts": [
    "WAL Crash & Fail-Closed: DispatchWalStuckError preserves unmatched 'submitting' dispatch & reship WAL across restart",
    "Ambiguous booking outcome, circuit_open, and risk-pause preserve disk WAL fail-closed",
    "Stateful WAL crash & reship conformance (fast-check fc.commands + fc.asyncModelRun)",
  ],
};

export const P2_SOAK_INVARIANTS = [
  "no_stale_open_state_without_ticket",
  "no_duplicate_external_booking",
  "no_dropped_succeeded_refund",
  "refresh_session_survives_response_drop",
  "bounded_and_periodic_alerts",
] as const;

export const P2_FORMAL_MODELS = [
  "dispatch-reship",
  "order-split-stock",
  "payout-settlement",
  "cron-lease-watchdog",
  "webhook-out-of-order",
  "blind-qc-sla",
] as const;

export type P2FormalModelSlug = (typeof P2_FORMAL_MODELS)[number];

export interface P2FormalModelSpec {
  moduleName: string;
  mainCfgFilename: string;
  minMainInvariants: number;
  mutantExpectations: Readonly<Record<string, readonly string[]>>;
}

export const P2_FORMAL_MODEL_SPECS: Readonly<Record<P2FormalModelSlug, P2FormalModelSpec>> = {
  "dispatch-reship": {
    moduleName: "DispatchReship",
    mainCfgFilename: "DispatchReship.cfg",
    minMainInvariants: 3,
    mutantExpectations: {
      no_wal_stuck_fail_closed: ["NoSilentLiveBooking", "AtMostOneLiveBooking"],
      no_cancelled_live_track_alert: ["NoSilentLiveBooking"],
      no_pre_gate_wal_reconcile: ["AtMostOneLiveBooking"],
      no_reship_cancel_before_book: ["AtMostOneLiveBooking"],
      no_skip_voided_track_on_active: ["NoSilentLiveBooking"],
    },
  },
  "order-split-stock": {
    moduleName: "OrderSplitStock",
    mainCfgFilename: "OrderSplitStock.cfg",
    minMainInvariants: 5,
    mutantExpectations: {
      no_sibling_poison_isolation: ["NoPoisonedSiblingDispatched"],
      no_partial_refund_split_freeze: ["NoStaleWaybillShippedAfterSplit"],
      no_circuit_open_stock_rollback: ["StockReservationConservation"],
      no_sku_qty_conservation: ["SkuQuantityConservation"],
    },
  },
  "payout-settlement": {
    moduleName: "PayoutSettlement",
    mainCfgFilename: "PayoutSettlement.cfg",
    minMainInvariants: 5,
    mutantExpectations: {
      no_idempotent_payout_key: ["NoDuplicatePayoutPerPackage"],
      no_lease_fence_on_commit: ["NoSupersededLeaseOrVoidedConfirm"],
      no_balanced_bounce_ledger: ["DoubleEntryLedgerBalanced"],
      allow_bounce_after_payout: ["PartialBouncePreservesUnpaidObligation"],
      no_void_payout_guard: ["NoSupersededLeaseOrVoidedConfirm"],
    },
  },
  "cron-lease-watchdog": {
    moduleName: "CronLeaseWatchdog",
    mainCfgFilename: "CronLeaseWatchdog.cfg",
    minMainInvariants: 7,
    mutantExpectations: {
      no_cas_acquire: ["NoDualValidLeaseInCritical"],
      no_fenced_release: ["LeaseTokenOwnership"],
      watchdog_ignores_active_lease: ["WatchdogNoActiveOverlap"],
      no_ttl_expiry_reclaim: ["NoSwallowedExpiredLease"],
      no_exhaustion_alert: ["ExhaustedFailureAlerts"],
    },
  },
  "webhook-out-of-order": {
    moduleName: "WebhookOutOfOrder",
    mainCfgFilename: "WebhookOutOfOrder.cfg",
    minMainInvariants: 5,
    mutantExpectations: {
      allow_signed_regress: ["ShipmentMonotonicAfterTerminal"],
      no_gen_guard: ["StaleCourierGenerationIgnored"],
      no_late_pay_manual_hold: ["LatePayNeverDispatchesSilently"],
      no_pay_ledger_idempotency: ["PayLedgerIdempotent"],
      no_task_id_guard: ["StaleCourierGenerationIgnored"],
      no_tx_recheck_toctou: ["StaleCourierGenerationIgnored"],
    },
  },
  "blind-qc-sla": {
    moduleName: "BlindQcSla",
    mainCfgFilename: "BlindQcSla.cfg",
    minMainInvariants: 5,
    mutantExpectations: {
      allow_self_review: ["NoSelfReviewEverDecides"],
      sla_timeout_auto_approves: ["SlaTimeoutNeverAutoApproves"],
      drop_photo_review_cas: ["SingleFinalDecisionPerReview"],
      cancelled_pkg_to_ready_to_ship: ["CancelledPackageNeverEntersReadyToShip"],
    },
  },
};

export const CLOUD_BUNDLE_HARD_CAP_BYTES = 990 * 1024;
export const CLOUD_BUNDLE_MIN_HEADROOM_BYTES = 15 * 1024;

export interface PersistedInvariantAudit {
  droppedOrderCount: number;
  duplicateBookingCount: number;
  duplicateAccrualCount: number;
  duplicatePayoutCount: number;
  negativeStockCount: number;
  negativePayableCount: number;
  defaultNegativeYarnCount: number;
  unbalancedEntryCount: number;
  accountDriftCount: number;
  ledgerEntryCount: number;
  totalDebitFen: number;
  totalCreditFen: number;
  checkedUsersCount: number;
  douyinOrdersCount: number;
}

export interface P2ValidationResult {
  financialSummary: ReceiptFinancialSummary;
  checksPassed: string[];
  bankNegativeControlsRejected: number;
  consoleProbesVerified: string[];
}

export function computePersistedLedgerAndDomainAudit(
  dbFilePath: string,
  label: string,
  opts?: { expectedDouyinOrders?: number },
): PersistedInvariantAudit {
  const snap = readJsonObject(dbFilePath) as unknown as PersistedDbSnapshot;
  const cols = isRecord(snap.collections) ? snap.collections : {};
  const orders = Array.isArray(cols.orders) ? cols.orders.filter(isRecord) : [];
  const orderPackages = Array.isArray(cols.orderPackages) ? cols.orderPackages.filter(isRecord) : [];
  const externalOrderIndex = Array.isArray(cols.externalOrderIndex) ? cols.externalOrderIndex.filter(isRecord) : [];
  const shipments = Array.isArray(cols.shipments) ? cols.shipments.filter(isRecord) : [];
  const weaverAccounts = Array.isArray(cols.weaverAccounts) ? cols.weaverAccounts.filter(isRecord) : [];
  const weaverStock = Array.isArray(cols.weaverStock) ? cols.weaverStock.filter(isRecord) : [];
  const ledgerEntries = Array.isArray(cols.ledgerEntries) ? cols.ledgerEntries.filter(isRecord) : [];
  const settlementBatches = Array.isArray(cols.settlementBatches) ? cols.settlementBatches.filter(isRecord) : [];
  const configDocs = Array.isArray(cols.config) ? cols.config : [];
  const accountUserIds = new Set(weaverAccounts.map((a) => String(a.userId ?? "")).filter(Boolean));

  assertNoNegativeYarnFloorOverride(configDocs, label, "config");

  const ledgerCheck = verifyPersistedDoubleEntryLedger(dbFilePath);
  let droppedOrderCount = 0;
  const orderIdSet = new Set<string>();
  for (const o of orders) {
    const oid = String(o._id ?? "");
    if (!oid || orderIdSet.has(oid)) droppedOrderCount += 1;
    orderIdSet.add(oid);
  }
  const pkgIdSet = new Set(orderPackages.map((p) => String(p._id ?? "")));
  const extIdxMap = new Map(externalOrderIndex.map((x) => [String(x._id ?? ""), x]));

  const douyinOrders = orders.filter((o) => o.channel === "douyin_online" && typeof o.externalOrderId === "string" && o.externalOrderId.length > 0);
  if (opts?.expectedDouyinOrders !== undefined && douyinOrders.length !== opts.expectedDouyinOrders) {
    droppedOrderCount += Math.abs(opts.expectedDouyinOrders - douyinOrders.length);
  }
  const seenDouyinExt = new Set<string>();
  for (const ord of douyinOrders) {
    const extId = String(ord.externalOrderId);
    if (seenDouyinExt.has(extId)) droppedOrderCount += 1;
    seenDouyinExt.add(extId);
    const idx = extIdxMap.get(`douyin_online:${extId}`);
    if (!idx || idx.orderId !== ord._id || !pkgIdSet.has(String(idx.packageId ?? ""))) droppedOrderCount += 1;
  }
  for (const pkg of orderPackages) {
    const oids = Array.isArray(pkg.orderIds) ? pkg.orderIds.map(String) : [];
    if (oids.length === 0 || oids.some((id) => !orderIdSet.has(id))) droppedOrderCount += 1;
  }
  for (const sh of shipments) {
    if (!pkgIdSet.has(String(sh.packageId ?? ""))) droppedOrderCount += 1;
  }

  let duplicateBookingCount = 0;
  const seenShipPkgs = new Set<string>();
  const seenTracks = new Set<string>();
  for (const sh of shipments) {
    const pid = String(sh.packageId ?? "");
    if (seenShipPkgs.has(pid)) duplicateBookingCount += 1;
    seenShipPkgs.add(pid);
    const trk = typeof sh.trackingNo === "string" ? sh.trackingNo.trim() : "";
    const status = String(sh.status ?? "");
    if (["pickup_scheduled", "picked_up", "in_transit", "signed"].includes(status) && !trk) {
      duplicateBookingCount += 1;
    }
    if (trk) {
      if (seenTracks.has(trk)) duplicateBookingCount += 1;
      seenTracks.add(trk);
    }
  }

  let duplicateAccrualCount = 0;
  let duplicatePayoutCount = 0;
  const seenAccrualByTypeAndBiz = new Set<string>();
  const seenCraftOrPkgAccrueBiz = new Set<string>();
  const seenReturnAdvanceBiz = new Set<string>();
  const seenPayout = new Set<string>();
  const ACCRUAL_EVENT_TYPES = new Set([
    "craft_accrue",
    "pkg_accrue",
    "yarn_accrue_ship",
    "return_advance",
    "return_resale_balance",
  ]);
  for (const entry of ledgerEntries) {
    const ev = String(entry.eventType ?? "");
    const biz = String(entry.bizId ?? "").trim();
    if (ACCRUAL_EVENT_TYPES.has(ev)) {
      if (!biz) {
        duplicateAccrualCount += 1;
      } else {
        const key = `${ev}:${biz}`;
        if (seenAccrualByTypeAndBiz.has(key)) duplicateAccrualCount += 1;
        seenAccrualByTypeAndBiz.add(key);
        if (ev === "craft_accrue" || ev === "pkg_accrue") {
          if (seenReturnAdvanceBiz.has(biz)) duplicateAccrualCount += 1;
          seenCraftOrPkgAccrueBiz.add(biz);
        } else if (ev === "return_advance") {
          if (seenCraftOrPkgAccrueBiz.has(biz)) duplicateAccrualCount += 1;
          seenReturnAdvanceBiz.add(biz);
        }
      }
    }
    if (ev === "payout") {
      const batchKey = String(entry.settlementBatchId ?? biz).trim();
      const payeeKey = String(entry.payeeId ?? "").trim();
      const key = `${batchKey}:${payeeKey}`;
      if (!batchKey || !payeeKey || seenPayout.has(key)) duplicatePayoutCount += 1;
      seenPayout.add(key);
    }
  }
  const seenPaidPkgIds = new Set<string>();
  for (const batch of settlementBatches) {
    if (batch.status !== "paid") continue;
    const items = Array.isArray(batch.items) ? batch.items.filter(isRecord) : [];
    for (const item of items) {
      const pkgIds = Array.isArray(item.packageIds) ? item.packageIds.map(String) : [];
      for (const pid of pkgIds) {
        if (!pid || seenPaidPkgIds.has(pid)) duplicatePayoutCount += 1;
        seenPaidPkgIds.add(pid);
      }
    }
  }

  let negativeStockCount = 0;
  for (const st of weaverStock) {
    if (Number(st.availableQty ?? 0) < 0 || Number(st.reservedQty ?? 0) < 0) negativeStockCount += 1;
  }

  let negativePayableCount = 0;
  let defaultNegativeYarnCount = 0;
  for (const acc of weaverAccounts) {
    if (Number(acc.payableBalanceFen ?? 0) < 0) negativePayableCount += 1;
    if (Number(acc.yarnPoolBalanceFen ?? 0) < 0) defaultNegativeYarnCount += 1;
  }

  const seedClaim = ledgerEntries.find((e) => e._id === "yarn_out:claim_usr_w_live_01_2026W48");
  const seedAccrue = ledgerEntries.find((e) => e._id === "accrue:pkg_settled_seed_01");
  const effectiveTs = (e: Record<string, unknown>): number => {
    if (
      seedClaim &&
      seedAccrue &&
      e._id === "yarn_out:claim_usr_w_live_01_2026W48" &&
      Number(e.createdAt ?? 0) < Number(seedAccrue.createdAt ?? 0)
    ) {
      return Number(seedAccrue.createdAt ?? 0) + 1;
    }
    return Number(e.createdAt ?? 0);
  };
  const chronological = [...ledgerEntries].sort(
    (a, b) => effectiveTs(a) - effectiveTs(b) || String(a._id ?? "").localeCompare(String(b._id ?? "")),
  );
  const runningYarn = new Map<string, number>();
  const runningPayable = new Map<string, number>();
  let orphanSubAccountCount = 0;
  for (const entry of chronological) {
    const lines = Array.isArray(entry.lines) ? entry.lines.filter(isRecord) : [];
    for (const l of lines) {
      const subId = typeof l.subAccountId === "string" ? l.subAccountId : "";
      if (!subId) continue;
      if (!accountUserIds.has(subId)) orphanSubAccountCount += 1;
      const net = Number(l.creditFen ?? 0) - Number(l.debitFen ?? 0);
      if (l.accountCode === "LIAB_YARN_POOL") {
        const next = (runningYarn.get(subId) ?? 0) + net;
        if (next < 0) defaultNegativeYarnCount += 1;
        runningYarn.set(subId, next);
      } else if (l.accountCode === "LIAB_WEAVER_PAYABLE") {
        const next = (runningPayable.get(subId) ?? 0) + net;
        if (next < 0) negativePayableCount += 1;
        runningPayable.set(subId, next);
      }
    }
  }

  return {
    droppedOrderCount,
    duplicateBookingCount,
    duplicateAccrualCount,
    duplicatePayoutCount,
    negativeStockCount,
    negativePayableCount,
    defaultNegativeYarnCount,
    unbalancedEntryCount: ledgerCheck.unbalancedEntryIds.length,
    accountDriftCount: ledgerCheck.accountDrifts.length + orphanSubAccountCount,
    ledgerEntryCount: ledgerCheck.ledgerEntryCount,
    totalDebitFen: ledgerCheck.totalDebitFen,
    totalCreditFen: ledgerCheck.totalCreditFen,
    checkedUsersCount: ledgerCheck.checkedUsersCount,
    douyinOrdersCount: douyinOrders.length,
  };
}

function assertZeroInvariantAudit(audit: PersistedInvariantAudit, label: string): void {
  assert.equal(audit.droppedOrderCount, 0, `${label}: droppedOrderCount must be 0, got ${audit.droppedOrderCount}`);
  assert.equal(audit.duplicateBookingCount, 0, `${label}: duplicateBookingCount must be 0, got ${audit.duplicateBookingCount}`);
  assert.equal(audit.duplicateAccrualCount, 0, `${label}: duplicateAccrualCount must be 0, got ${audit.duplicateAccrualCount}`);
  assert.equal(audit.duplicatePayoutCount, 0, `${label}: duplicatePayoutCount must be 0, got ${audit.duplicatePayoutCount}`);
  assert.equal(audit.negativeStockCount, 0, `${label}: negativeStockCount must be 0, got ${audit.negativeStockCount}`);
  assert.equal(audit.negativePayableCount, 0, `${label}: negativePayableCount must be 0, got ${audit.negativePayableCount}`);
  assert.equal(audit.defaultNegativeYarnCount, 0, `${label}: defaultNegativeYarnCount must be 0, got ${audit.defaultNegativeYarnCount}`);
  assert.equal(audit.unbalancedEntryCount, 0, `${label}: unbalancedEntryCount must be 0, got ${audit.unbalancedEntryCount}`);
  assert.equal(audit.totalDebitFen, audit.totalCreditFen, `${label}: ledger debit (${audit.totalDebitFen}) != credit (${audit.totalCreditFen})`);
  assert.equal(audit.accountDriftCount, 0, `${label}: accountDriftCount must be 0, got ${audit.accountDriftCount}`);
}

const FORMAL_CONFLICT_PATTERNS: readonly RegExp[] = [
  /\[(?:FAIL|WARN|SIDECAR|PARITY|CONFIG|SANY|CLI|SKIP)\]/,
  /\[error\]/i,
  /\bNOT CAUGHT\b|\bDeadlock reached\b|Error:\s+Invariant\s+\w+\s+is\s+violated|Error:\s+TLC threw|TLC threw an unexpected exception|Semantic errors:|Fatal errors|Lexical error|Parsing or semantic analysis failed|TLA\+\s+syntax\/semantic\/config\s+error|unexpected TLC termination|Structural model\/sidecar\/config drift detected|tla2tools\.jar SHA-256 mismatch|\bnpm\s+(?:ERR!|error)\b/,
];

const EXACT_DRIFT_CLEAN_RE =
  /^Clean:\s+covered files present,\s+sidecar\/barrel AST boundary intact,\s+config\/SKILL parity ok,\s+and SANY passed\.\s*$/gm;

const MAIN_PASS_LINE_RE =
  /^All\s+([1-9]\d*)\s+invariants hold,\s+0 deadlocks\s+\[([1-9]\d*(?:,\d{3})*)\s+generated,\s+([1-9]\d*(?:,\d{3})*)\s+distinct(?:,\s+[^\]=,]+)?\]\s*$/;

const MUTANT_PASS_LINE_RE =
  /^\s*\[PASS\]\s+([A-Za-z0-9_]+):\s+caught\s+\(([A-Za-z_]\w*(?:,\s*[A-Za-z_]\w*)*)\)\s+\[([1-9]\d*(?:,\d{3})*)\s+distinct(?:,\s+[^\]=,]+)?\]\s*$/;

function validateP2FuzzTapAndProof(fuzz: Record<string, unknown>, tapText: string): void {
  assert.equal(fuzz.ok, true, "01-fuzz-500.json ok must be true");
  assert(
    typeof fuzz.fcNumRuns === "number" && fuzz.fcNumRuns === P2_FUZZ_MIN_RUNS,
    `01-fuzz-500.json fcNumRuns must be ${P2_FUZZ_MIN_RUNS}, got ${String(fuzz.fcNumRuns)}`,
  );
  const suites = Array.isArray(fuzz.suites) ? fuzz.suites.map(String) : [];
  for (const reqSuite of P2_FUZZ_SUITES) {
    assert(suites.includes(reqSuite), `01-fuzz-500.json missing fuzz suite "${reqSuite}"`);
  }
  const uniqueSuites = new Set(suites);
  assert.equal(suites.length, P2_FUZZ_SUITES.length, `01-fuzz-500.json suites length (${suites.length}) must equal ${P2_FUZZ_SUITES.length}`);
  assert.equal(uniqueSuites.size, P2_FUZZ_SUITES.length, "01-fuzz-500.json suites contains duplicates");

  const tap = parseNodeTapSummary(tapText);
  assert.equal(tap.malformedSummaryLines.length, 0, `01-fuzz-500.tap.log malformed TAP summary line: ${tap.malformedSummaryLines[0] ?? ""}`);
  assert.equal(tap.fail, 0, `01-fuzz-500.tap.log has fail=${String(tap.fail)}`);
  assert.equal(tap.cancelled, 0, `01-fuzz-500.tap.log has cancelled=${String(tap.cancelled)}`);
  assert.equal(tap.skipped, 0, `01-fuzz-500.tap.log has skipped=${String(tap.skipped)}`);
  assert.equal(tap.todo, 0, `01-fuzz-500.tap.log has todo=${String(tap.todo)}`);
  assert(!tap.duplicateSummaryBlocks, "01-fuzz-500.tap.log contains duplicate TAP summary blocks");
  assert(!tap.duplicatePlanLines, "01-fuzz-500.tap.log contains duplicate TAP plan lines");
  assert.equal(tap.bailOutCount, 0, `01-fuzz-500.tap.log contains Bail out! (${tap.bailOutCount})`);
  assert(tap.tests !== null && tap.pass !== null && tap.pass >= P2_FUZZ_SUITES.length, `01-fuzz-500.tap.log invalid TAP pass count: ${String(tap.pass)}`);
  assert.equal(tap.tests, tap.pass, `01-fuzz-500.tap.log tests (${tap.tests}) != pass (${tap.pass})`);
  assert.equal(tap.planCount, tap.tests, `01-fuzz-500.tap.log plan 1..${String(tap.planCount)} != tests (${tap.tests})`);
  assert.equal(tap.notOkCount, 0, `01-fuzz-500.tap.log has notOkCount=${tap.notOkCount}`);
  assert.equal(tap.okCount, tap.tests, `01-fuzz-500.tap.log okCount (${tap.okCount}) != tests (${tap.tests})`);
  assert(typeof fuzz.tests === "number" && fuzz.tests === tap.tests, `01-fuzz-500.json tests (${String(fuzz.tests)}) != TAP (${tap.tests})`);
  assert(typeof fuzz.pass === "number" && fuzz.pass === tap.pass, `01-fuzz-500.json pass (${String(fuzz.pass)}) != TAP (${tap.pass})`);
  assert(typeof fuzz.fail === "number" && fuzz.fail === 0, `01-fuzz-500.json fail must be 0, got ${String(fuzz.fail)}`);
  assert(typeof fuzz.skipped === "number" && fuzz.skipped === 0, `01-fuzz-500.json skipped must be 0, got ${String(fuzz.skipped)}`);
  assert(typeof fuzz.todo === "number" && fuzz.todo === 0, `01-fuzz-500.json todo must be 0, got ${String(fuzz.todo)}`);
  assert.equal(tap.skippedLines.length, 0, `01-fuzz-500.tap.log has skippedLines=${tap.skippedLines.length}`);

  const seenTitles = new Set<string>();
  for (let i = 0; i < tap.okTests.length; i++) {
    const entry = tap.okTests[i]!;
    assert.equal(entry.num, i + 1, `01-fuzz-500.tap.log non-contiguous TAP ok index: expected ${i + 1}, got ${entry.num}`);
    assert(!seenTitles.has(entry.title), `01-fuzz-500.tap.log duplicate TAP ok test title: "${entry.title}"`);
    seenTitles.add(entry.title);
  }
  for (const suite of P2_FUZZ_SUITES) {
    for (const reqTitle of P2_FUZZ_SUITE_REQUIRED_TESTS[suite]) {
      assert(
        seenTitles.has(reqTitle),
        `01-fuzz-500.tap.log missing required TAP ok test for suite "${suite}": "${reqTitle}"`,
      );
    }
  }

  const allowedSuiteSet = new Set<string>(P2_FUZZ_SUITES);
  const proofsBySuite = new Map<string, { numRuns: number; executedModelCommands: number }>();
  const normalizedLines = tapText.replace(/\r\n?/g, "\n").split("\n");
  let inYaml = false;
  let seenPlan = false;
  let currentOkTitle: string | null = null;
  for (const line of normalizedLines) {
    if (!inYaml && /^  ---\s*$/.test(line)) {
      inYaml = true;
      continue;
    }
    if (inYaml) {
      assert(!line.includes("[FC_FUZZ_PROOF]"), `01-fuzz-500.tap.log [FC_FUZZ_PROOF] smuggled inside TAP YAML block`);
      if (/^  \.\.\.\s*$/.test(line)) inYaml = false;
      continue;
    }
    if (/^1\.\.\d+\s*$/.test(line)) {
      seenPlan = true;
      currentOkTitle = null;
      continue;
    }
    if (/^# Subtest:/.test(line)) {
      currentOkTitle = null;
      continue;
    }
    const okMatch = /^ok\s+\d+\s+-\s+(.+)$/.exec(line);
    if (okMatch) {
      assert(!line.includes("[FC_FUZZ_PROOF]"), `01-fuzz-500.tap.log malformed [FC_FUZZ_PROOF] line: ${line.slice(0, 120)}`);
      currentOkTitle = okMatch[1]!.trim();
      continue;
    }
    if (!line.includes("[FC_FUZZ_PROOF]")) continue;
    assert(!seenPlan, "01-fuzz-500.tap.log [FC_FUZZ_PROOF] must appear before TAP plan");
    const match = /^# \[FC_FUZZ_PROOF\] (\{[^\n]*\})\s*$/.exec(line);
    assert(match, `01-fuzz-500.tap.log malformed [FC_FUZZ_PROOF] line: ${line.slice(0, 120)}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]!);
    } catch {
      assert.fail(`01-fuzz-500.tap.log invalid JSON in [FC_FUZZ_PROOF]: ${line.slice(0, 120)}`);
    }
    assert(isRecord(parsed), "01-fuzz-500.tap.log [FC_FUZZ_PROOF] payload must be a JSON object");
    const suite = typeof parsed.suite === "string" ? parsed.suite : "";
    assert(allowedSuiteSet.has(suite), `01-fuzz-500.tap.log [FC_FUZZ_PROOF] unknown suite "${suite}"`);
    const suiteTests = P2_FUZZ_SUITE_REQUIRED_TESTS[suite as P2FuzzSuite];
    assert(
      currentOkTitle !== null && suiteTests.includes(currentOkTitle),
      `01-fuzz-500.tap.log [FC_FUZZ_PROOF] for "${suite}" must follow that suite's TAP ok test (found after "${currentOkTitle ?? "none"}")`,
    );
    assert(!proofsBySuite.has(suite), `01-fuzz-500.tap.log duplicate [FC_FUZZ_PROOF] for suite "${suite}"`);
    const numRuns = parsed.numRuns;
    const executedModelCommands = parsed.executedModelCommands;
    assert(
      typeof numRuns === "number" && Number.isSafeInteger(numRuns) && numRuns >= P2_FUZZ_MIN_RUNS,
      `01-fuzz-500.tap.log [FC_FUZZ_PROOF] ${suite} numRuns must be integer >= ${P2_FUZZ_MIN_RUNS}, got ${String(numRuns)}`,
    );
    assert(
      typeof executedModelCommands === "number" &&
        Number.isSafeInteger(executedModelCommands) &&
        executedModelCommands >= P2_FUZZ_MIN_EXECUTED_COMMANDS &&
        executedModelCommands >= numRuns,
      `01-fuzz-500.tap.log [FC_FUZZ_PROOF] ${suite} executedModelCommands must be integer >= ${P2_FUZZ_MIN_EXECUTED_COMMANDS}, got ${String(executedModelCommands)}`,
    );
    if (parsed.stepsPerRun !== undefined) {
      const stepsPerRun = parsed.stepsPerRun;
      assert(
        typeof stepsPerRun === "number" &&
          Number.isSafeInteger(stepsPerRun) &&
          stepsPerRun >= 1 &&
          executedModelCommands === numRuns * stepsPerRun,
        `01-fuzz-500.tap.log [FC_FUZZ_PROOF] ${suite} stepsPerRun mismatch`,
      );
    }
    proofsBySuite.set(suite, { numRuns, executedModelCommands });
  }
  assert(!inYaml, "01-fuzz-500.tap.log contains unclosed TAP YAML block");
  assert(
    proofsBySuite.has(P2_FUZZ_PROOF_SUITE),
    `01-fuzz-500.tap.log missing required [FC_FUZZ_PROOF] for "${P2_FUZZ_PROOF_SUITE}"`,
  );
}

function assertNoFormalConflictMarkers(body: string, label: string): void {
  for (const re of FORMAL_CONFLICT_PATTERNS) {
    const hit = re.exec(body);
    assert(!hit, `${label} contains conflicting failure/warning marker: ${hit?.[0] ?? ""}`);
  }
}

function assertExactCleanDriftBody(content: string, label: string): void {
  const cleanHits = [...content.matchAll(EXACT_DRIFT_CLEAN_RE)].length;
  const sanyHits = [...content.matchAll(/SANY passed\./g)].length;
  assert.equal(cleanHits, 1, `${label} missing exact Clean SANY passed. line`);
  assert.equal(sanyHits, 1, `${label} expected 1 "SANY passed.", got ${sanyHits}`);
}

function splitFormalSubsections(body: string): { preamble: string; blocks: Array<{ heading: string; content: string }> } {
  const headers = [...body.matchAll(/^=== ([^\n]+?) ===\s*$/gm)];
  if (headers.length === 0) return { preamble: body, blocks: [] };
  const preamble = body.slice(0, headers[0]!.index!);
  const blocks: Array<{ heading: string; content: string }> = [];
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i]!;
    const start = h.index! + h[0].length;
    const end = i + 1 < headers.length ? headers[i + 1]!.index! : body.length;
    blocks.push({ heading: h[1]!.trim(), content: body.slice(start, end) });
  }
  return { preamble, blocks };
}

function validateP2FormalBundleAndLog(formalDoc: Record<string, unknown>, formalLogText: string): void {
  assert.equal(formalDoc.formalDriftOk, true, "06-formal-and-cloud-bundle.json formalDriftOk must be true");
  const models = isRecord(formalDoc.formalModels) ? formalDoc.formalModels : {};
  const allowedModelSet = new Set<string>(P2_FORMAL_MODELS);
  for (const key of Object.keys(models)) {
    assert(allowedModelSet.has(key), `06-formal-and-cloud-bundle.json unexpected formal model "${key}"`);
  }

  const normalizedLog = formalLogText.replace(/\r\n?/g, "\n");
  for (const rawLine of normalizedLog.split("\n")) {
    if (!/^\s*={3,}/.test(rawLine)) continue;
    const isTop = /^=== (?:check:formal-drift|formal:[a-z0-9-]+) \(exit=[^)\s]+\) ===$/.test(rawLine);
    const isSub =
      /^=== (?:[A-Za-z_]\w* Structural Drift & Syntax Check \([1-9]\d* covered files\)|Main Model \([^)]+\)|Mutants \([1-9]\d*\)) ===$/.test(
        rawLine,
      );
    assert(isTop || isSub, `06-formal-tlc.log malformed or smuggled section header: ${rawLine.slice(0, 120)}`);
  }

  const sectionHeaders = [...normalizedLog.matchAll(/^=== ([^\s]+) \(exit=([^)\s]+)\) ===$/gm)];
  assert(sectionHeaders.length > 0, "06-formal-tlc.log missing section headers");
  assert.equal(
    normalizedLog.slice(0, sectionHeaders[0]!.index!).trim(),
    "",
    "06-formal-tlc.log contains unexpected content before first section header",
  );
  const expectedSectionSet = new Set<string>(["check:formal-drift", ...P2_FORMAL_MODELS.map((s) => `formal:${s}`)]);
  const sections = new Map<string, { exitCode: number; body: string }>();
  for (let i = 0; i < sectionHeaders.length; i++) {
    const h = sectionHeaders[i]!;
    const name = h[1]!;
    const exitRaw = h[2]!;
    assert(expectedSectionSet.has(name), `06-formal-tlc.log unexpected section "${name}"`);
    assert(!sections.has(name), `06-formal-tlc.log duplicate section "${name}"`);
    assert(/^\d+$/.test(exitRaw), `06-formal-tlc.log section "${name}" invalid exitCode "${exitRaw}"`);
    const exitCode = Number(exitRaw);
    assert.equal(exitCode, 0, `06-formal-tlc.log section "${name}" exitCode must be 0, got ${exitCode}`);
    const start = h.index! + h[0].length;
    const end = i + 1 < sectionHeaders.length ? sectionHeaders[i + 1]!.index! : normalizedLog.length;
    sections.set(name, { exitCode, body: normalizedLog.slice(start, end) });
  }

  const driftSec = sections.get("check:formal-drift");
  assert(driftSec && driftSec.exitCode === 0, "06-formal-tlc.log missing check:formal-drift (exit=0) section");
  assertNoFormalConflictMarkers(driftSec.body, "06-formal-tlc.log check:formal-drift");
  const driftSub = splitFormalSubsections(driftSec.body);
  const expectedModules = new Set(P2_FORMAL_MODELS.map((s) => P2_FORMAL_MODEL_SPECS[s].moduleName));
  const seenDriftModules = new Set<string>();
  for (const blk of driftSub.blocks) {
    const m = /^([A-Za-z_]\w*)\s+Structural Drift & Syntax Check\s+\(([1-9]\d*)\s+covered files\)$/.exec(blk.heading);
    assert(m, `06-formal-tlc.log check:formal-drift unexpected sub-header "${blk.heading}"`);
    const modName = m[1]!;
    assert(expectedModules.has(modName), `06-formal-tlc.log check:formal-drift unknown module "${modName}"`);
    assert(!seenDriftModules.has(modName), `06-formal-tlc.log check:formal-drift duplicate module "${modName}"`);
    assertExactCleanDriftBody(blk.content, `06-formal-tlc.log check:formal-drift module "${modName}"`);
    seenDriftModules.add(modName);
  }
  for (const modName of expectedModules) {
    assert(seenDriftModules.has(modName), `06-formal-tlc.log check:formal-drift missing module "${modName}"`);
  }
  const sanyHits = [...driftSec.body.matchAll(/SANY passed\./g)].length;
  assert.equal(sanyHits, P2_FORMAL_MODELS.length, `06-formal-tlc.log check:formal-drift expected ${P2_FORMAL_MODELS.length} "SANY passed." hits, got ${sanyHits}`);

  for (const slug of P2_FORMAL_MODELS) {
    const spec = P2_FORMAL_MODEL_SPECS[slug];
    const expectedMutantNames = Object.keys(spec.mutantExpectations);
    const m = isRecord(models[slug]) ? models[slug] : null;
    assert(m, `06-formal-and-cloud-bundle.json missing formal model "${slug}"`);
    assert(typeof m.exitCode === "number" && m.exitCode === 0, `formal model ${slug} exitCode must be 0`);
    assert(typeof m.mainCounterexamples === "number" && m.mainCounterexamples === 0, `formal model ${slug} mainCounterexamples must be 0`);
    assert(typeof m.distinctStates === "number" && Number.isSafeInteger(m.distinctStates) && m.distinctStates > 0, `formal model ${slug} distinctStates must be > 0`);
    assert(
      typeof m.mutantsExpected === "number" && m.mutantsExpected === expectedMutantNames.length,
      `formal model ${slug} mutantsExpected (${String(m.mutantsExpected)}) != expected (${expectedMutantNames.length})`,
    );
    assert(typeof m.mutantsKilled === "number" && m.mutantsKilled === m.mutantsExpected, `formal model ${slug} mutantsKilled must equal mutantsExpected`);

    const sec = sections.get(`formal:${slug}`);
    assert(sec && sec.exitCode === 0, `06-formal-tlc.log missing formal:${slug} (exit=0) section`);
    assertNoFormalConflictMarkers(sec.body, `06-formal-tlc.log formal:${slug}`);
    const sub = splitFormalSubsections(sec.body);
    assert(!/\[PASS\]/.test(sub.preamble), `06-formal-tlc.log formal:${slug} contains stray [PASS] before sub-headers`);
    assert.equal(sub.blocks.length, 3, `06-formal-tlc.log formal:${slug} expected 3 subsections (drift, Main Model, Mutants), got ${sub.blocks.length}`);

    let sawDrift = false;
    let sawMain = false;
    let sawMutants = false;
    for (const blk of sub.blocks) {
      const driftM = /^([A-Za-z_]\w*)\s+Structural Drift & Syntax Check\s+\(([1-9]\d*)\s+covered files\)$/.exec(blk.heading);
      if (driftM) {
        assert(!sawDrift, `06-formal-tlc.log formal:${slug} duplicate drift subsection`);
        assert.equal(driftM[1], spec.moduleName, `06-formal-tlc.log formal:${slug} drift module "${driftM[1]}" != expected "${spec.moduleName}"`);
        assertExactCleanDriftBody(blk.content, `06-formal-tlc.log formal:${slug}`);
        assert(!/\[PASS\]/.test(blk.content), `06-formal-tlc.log formal:${slug} stray [PASS] in drift block`);
        sawDrift = true;
        continue;
      }
      const mainM = /^Main Model\s+\(([^)]+)\)$/.exec(blk.heading);
      if (mainM) {
        assert(!sawMain, `06-formal-tlc.log formal:${slug} duplicate Main Model subsection`);
        assert.equal(mainM[1], spec.mainCfgFilename, `06-formal-tlc.log formal:${slug} Main Model cfg "${mainM[1]}" != expected "${spec.mainCfgFilename}"`);
        const nonEmptyLines = blk.content.split("\n").map((l) => l.trim()).filter(Boolean);
        assert.equal(nonEmptyLines.length, 1, `06-formal-tlc.log formal:${slug} Main Model expected 1 line, got ${nonEmptyLines.length}`);
        const passLine = /^\[PASS\]\s+(.+)$/.exec(nonEmptyLines[0]!);
        assert(passLine, `06-formal-tlc.log formal:${slug} Main Model missing [PASS] line`);
        const passMatch = MAIN_PASS_LINE_RE.exec(passLine[1]!);
        assert(passMatch, `06-formal-tlc.log formal:${slug} missing main-model PASS line with distinct count`);
        const invCount = Number(passMatch[1]);
        assert(invCount >= spec.minMainInvariants, `06-formal-tlc.log formal:${slug} invariants (${invCount}) < ${spec.minMainInvariants}`);
        const logDistinct = Number(passMatch[3]!.replace(/,/g, ""));
        assert.equal(logDistinct, m.distinctStates, `06-formal-tlc.log formal:${slug} distinctStates (${logDistinct}) != JSON (${String(m.distinctStates)})`);
        sawMain = true;
        continue;
      }
      const mutM = /^Mutants\s+\(([1-9]\d*)\)$/.exec(blk.heading);
      if (mutM) {
        assert(!sawMutants, `06-formal-tlc.log formal:${slug} duplicate Mutants subsection`);
        assert.equal(Number(mutM[1]), expectedMutantNames.length, `06-formal-tlc.log formal:${slug} mutants header (${mutM[1]}) != expected (${expectedMutantNames.length})`);
        const nonEmptyLines = blk.content.split("\n").filter((l) => l.trim().length > 0);
        const seenMutants = new Set<string>();
        for (const rawMutLine of nonEmptyLines) {
          const mm = MUTANT_PASS_LINE_RE.exec(rawMutLine);
          assert(mm, `06-formal-tlc.log formal:${slug} malformed mutant PASS line: ${rawMutLine.trim()}`);
          const mutName = mm[1]!;
          const allowedInvs = spec.mutantExpectations[mutName];
          assert(allowedInvs, `06-formal-tlc.log formal:${slug} unexpected mutant "${mutName}"`);
          assert(!seenMutants.has(mutName), `06-formal-tlc.log formal:${slug} duplicate mutant "${mutName}"`);
          const caughtInvs = mm[2]!.split(",").map((x) => x.trim());
          assert.equal(new Set(caughtInvs).size, caughtInvs.length, `06-formal-tlc.log formal:${slug} mutant "${mutName}" duplicate caught invariants`);
          assert(caughtInvs.every((inv) => allowedInvs.includes(inv)), `06-formal-tlc.log formal:${slug} mutant "${mutName}" caught unexpected invariant(s): ${mm[2]}`);
          seenMutants.add(mutName);
        }
        assert.equal(seenMutants.size, m.mutantsKilled, `06-formal-tlc.log formal:${slug} caught mutants (${seenMutants.size}) != JSON (${String(m.mutantsKilled)})`);
        for (const reqMut of expectedMutantNames) {
          assert(seenMutants.has(reqMut), `06-formal-tlc.log formal:${slug} missing expected mutant "${reqMut}"`);
        }
        sawMutants = true;
        continue;
      }
      assert.fail(`06-formal-tlc.log formal:${slug} unexpected subsection "${blk.heading}"`);
    }
    assert(sawDrift && sawMain && sawMutants, `06-formal-tlc.log formal:${slug} missing required drift/Main Model/Mutants subsections`);
  }
}

export function validateP2StabilitySoakArtifacts(params: {
  runDir: string;
  summary: Record<string, unknown>;
}): P2ValidationResult {
  const { runDir, summary } = params;
  const reqFiles = {
    fuzzJson: path.join(runDir, "01-fuzz-500.json"),
    fuzzTap: path.join(runDir, "01-fuzz-500.tap.log"),
    soakJson: path.join(runDir, "02-soak-72h.json"),
    soakDb: path.join(runDir, "soak-72h-persisted-db.json"),
    planBJson: path.join(runDir, "03-plan-b-30day.json"),
    planBDb: path.join(runDir, "plan-b-30day-persisted-db.json"),
    walJson: path.join(runDir, "04-wal-crash-recovery.json"),
    preWalSnap: path.join(runDir, "db-snapshot-step04-pre-recovery.json"),
    finalSnap: path.join(runDir, "db-snapshot-final.json"),
    twinChaos: path.join(runDir, "twin-chaos-state-final.json"),
    invariantsJson: path.join(runDir, "05-ledger-stock-invariants.json"),
    formalBundleJson: path.join(runDir, "06-formal-and-cloud-bundle.json"),
    formalLog: path.join(runDir, "06-formal-tlc.log"),
  };
  for (const fp of Object.values(reqFiles)) {
    assert(fs.existsSync(fp) && fs.lstatSync(fp).isFile(), `Missing required regular P2 artifact: ${path.basename(fp)}`);
  }

  const fuzz = readJsonObject(reqFiles.fuzzJson);
  const tapText = fs.readFileSync(reqFiles.fuzzTap, "utf8");
  validateP2FuzzTapAndProof(fuzz, tapText);

  const soak = readJsonObject(reqFiles.soakJson);
  const invDoc = readJsonObject(reqFiles.invariantsJson);
  assertSoak72hReportAndDb({
    soak,
    soakDbPath: reqFiles.soakDb,
    expectedRunId: typeof summary.runId === "string" ? summary.runId : "",
    expectedGitHead: typeof summary.gitHead === "string" ? summary.gitHead : "",
    soakInvariants: P2_SOAK_INVARIANTS,
    recordedSoak72hAudit: invDoc.soak72hAudit,
  });

  const planB = readJsonObject(reqFiles.planBJson);
  const { totalDouyinOrders } = assertPlanB30DayReportAndDb({
    planB,
    planBDbPath: reqFiles.planBDb,
    expectedRunId: typeof summary.runId === "string" ? summary.runId : "",
    expectedGitHead: typeof summary.gitHead === "string" ? summary.gitHead : "",
    calcPercentile: percentile,
  });

  const cleanStr = (v: unknown): string => (typeof v === "string" && v.length > 0 && v === v.trim() ? v : "");
  const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  const isCancelledRec = (r: Record<string, unknown>) =>
    r.cancelled === true || Number(r.cancelledAt ?? 0) > 0 || ["cancelled", "canceled", "voided"].includes(String(r.status ?? "").trim().toLowerCase());
  const wal = readJsonObject(reqFiles.walJson);
  assert.equal(wal.sigkillSignal, "SIGKILL", "04-wal-crash-recovery.json sigkillSignal must be SIGKILL");
  const walTaskId = cleanStr(wal.taskId);
  assert(walTaskId, "04-wal-crash-recovery.json missing persistent taskId");
  assert.equal(wal.preCrashQueueStatus, "running", `invalid preCrashQueueStatus: ${String(wal.preCrashQueueStatus)} (must be running for mid-submit SIGKILL)`);
  assert.equal(wal.postRestartQueueStatus, "queued", "04-wal-crash-recovery.json postRestartQueueStatus must be queued");
  assert.equal(wal.postRestartRequiresReconcileBeforeRetry, true, "04-wal-crash-recovery.json postRestartRequiresReconcileBeforeRetry must be true");
  assert.equal(wal.postReconcileQueueStatus, "succeeded", "04-wal-crash-recovery.json postReconcileQueueStatus must be succeeded");
  const qSnaps = isRecord(wal.queueSnapshots) ? wal.queueSnapshots : null;
  assert(qSnaps && isRecord(qSnaps.preCrash) && isRecord(qSnaps.postRestart) && isRecord(qSnaps.postReconcile), "04-wal-crash-recovery.json missing queueSnapshots");
  assert(qSnaps.preCrash.id === walTaskId && qSnaps.preCrash.kind === "dispatch" && qSnaps.preCrash.status === "running", "queueSnapshots.preCrash mismatch");
  assert(qSnaps.postRestart.id === walTaskId && qSnaps.postRestart.kind === "dispatch" && qSnaps.postRestart.status === "queued" && qSnaps.postRestart.requiresReconcileBeforeRetry === true && qSnaps.postRestart.reconcileBeforeDispatch === true, "queueSnapshots.postRestart mismatch");
  assert(qSnaps.postReconcile.id === walTaskId && qSnaps.postReconcile.kind === "dispatch" && qSnaps.postReconcile.status === "succeeded" && qSnaps.postReconcile.requiresReconcileBeforeRetry === false, "queueSnapshots.postReconcile mismatch");
  assert(wal.pendingWalBeforeRecovery === 1, "04-wal-crash-recovery.json pendingWalBeforeRecovery must be 1");
  assert(wal.walStatusAtCrash === "submitting" || wal.walStatusAtCrash === "pending_waybill_upload", `invalid walStatusAtCrash: ${String(wal.walStatusAtCrash)}`);
  const cycles = wal.patrolCyclesToConverge;
  assert(isPosInt(cycles) && cycles <= 2, `patrolCyclesToConverge must be 1..2, got ${String(cycles)}`);
  assert(isPosInt(wal.virtualRecoveryMs) && wal.virtualRecoveryMs <= 600_000, `virtualRecoveryMs must be <= 600000ms, got ${String(wal.virtualRecoveryMs)}`);
  assert(wal.pendingWalAfterRecovery === 0 && wal.stuckDispatchingTasks === 0, `pendingWalAfterRecovery/stuckDispatchingTasks must be 0`);
  assert(isPosInt(wal.duplicateCallbackReplays), `duplicateCallbackReplays must be integer >= 1, got ${String(wal.duplicateCallbackReplays)}`);
  const totalPayoutFen = wal.totalPayoutAmountFen;
  assert(isPosInt(totalPayoutFen), `totalPayoutAmountFen must be positive safe integer, got ${String(totalPayoutFen)}`);
  const bookedTrack = cleanStr(wal.recoveredTrackingNo);
  assert(bookedTrack, "04-wal-crash-recovery.json missing recoveredTrackingNo");

  const branches = isRecord(summary.branches) ? summary.branches : null;
  assert(branches, "summary.json missing branches");
  const walBr = isRecord(branches.walCrashBranch) ? branches.walCrashBranch : null;
  const dupBr = isRecord(branches.dupCallbackBranch) ? branches.dupCallbackBranch : null;
  const concBr = isRecord(branches.concurrentSettleBranch) ? branches.concurrentSettleBranch : null;
  assert(walBr && dupBr && concBr, "summary.json branches must include walCrashBranch, dupCallbackBranch, concurrentSettleBranch");
  const branchEntries = [["walCrashBranch", walBr], ["dupCallbackBranch", dupBr], ["concurrentSettleBranch", concBr]] as const;
  for (const field of ["externalOrderId", "orderId", "packageId", "fulfillWeaverId", "reviewId", "bagCode", "trackingNo"] as const) {
    const vals = branchEntries.map(([lbl, br]) => {
      const v = cleanStr(br[field]);
      assert(v, `summary.json ${lbl}.${field} must be non-empty trimmed string`);
      return v;
    });
    assert.equal(new Set(vals).size, 3, `summary.json branch ${field} values must be pairwise distinct`);
  }

  const preSnap = readJsonObject(reqFiles.preWalSnap) as unknown as PersistedDbSnapshot;
  const prePkgs = (preSnap.collections.orderPackages ?? []).filter((p) => p._id === walBr.packageId);
  assert(prePkgs.length === 1 && prePkgs[0]!.status === "ready_to_ship", "pre-recovery walCrashBranch package must be unique and ready_to_ship");
  const preShips = (preSnap.collections.shipments ?? []).filter((s) => s.packageId === walBr.packageId);
  assert(preShips.length <= 1 && (!preShips[0] || !String(preShips[0].trackingNo ?? "").trim()), "pre-recovery walCrashBranch shipment must NOT already hold trackingNo");

  const twinChaos = readJsonObject(reqFiles.twinChaos);
  const posts = Array.isArray(twinChaos.submittedOnlinePosts) ? twinChaos.submittedOnlinePosts.filter(isRecord) : [];
  assert.equal(posts.length, 3, `twin-chaos-state-final.json expected 3 submittedOnlinePosts, got ${posts.length}`);
  assert.equal(wal.twinSubmittedPostsFinal, posts.length, `04-wal-crash-recovery.json twinSubmittedPostsFinal (${String(wal.twinSubmittedPostsFinal)}) != ${posts.length}`);
  assert(twinChaos.cancelledTrackingNos === undefined || Array.isArray(twinChaos.cancelledTrackingNos), "twin-chaos-state-final.json cancelledTrackingNos must be an array");
  assert(twinChaos.kuaidi100Bookings === undefined || Array.isArray(twinChaos.kuaidi100Bookings), "twin-chaos-state-final.json kuaidi100Bookings must be an array");
  const cancelledTracks = new Set((Array.isArray(twinChaos.cancelledTrackingNos) ? twinChaos.cancelledTrackingNos : []).map((t) => String(t).trim()));
  const kdBookings = Array.isArray(twinChaos.kuaidi100Bookings) ? twinChaos.kuaidi100Bookings.filter(isRecord) : [];
  for (const [label, br] of branchEntries) {
    const extId = String(br.externalOrderId), trk = String(br.trackingNo), pkgId = String(br.packageId);
    const hits = posts.filter((p) => Array.isArray(p.orderIds) && p.orderIds.map(String).includes(extId));
    assert(hits.length === 1 && !isCancelledRec(hits[0]!), `twin-chaos-state-final.json expected 1 active booking for ${label}, got ${hits.length}`);
    assert.deepEqual(Array.isArray(hits[0]?.trackingNos) ? hits[0]!.trackingNos.map(String) : [], [trk], `${label} trackingNo mismatch in twin`);
    assert(!cancelledTracks.has(trk), `twin-chaos-state-final.json ${label} trackingNo ${trk} must not be cancelled`);
    const badKd = kdBookings.find((k) => isCancelledRec(k) && (String(k.trackingNo ?? "").trim() === trk || String(k.externalOrderId ?? "").trim() === extId || String(k.packageId ?? "").trim() === pkgId || (Array.isArray(k.orderIds) && k.orderIds.map((x) => String(x).trim()).includes(extId))));
    assert(!badKd, `twin-chaos-state-final.json kuaidi100Bookings for ${label} must not be cancelled`);
  }
  assert.equal(String(walBr.trackingNo), bookedTrack, "walCrashBranch.trackingNo must match recoveredTrackingNo");

  const conc = isRecord(wal.concurrentPayoutSettlement) ? wal.concurrentPayoutSettlement : null;
  assert(conc, "04-wal-crash-recovery.json missing concurrentPayoutSettlement");
  const attempts = conc.concurrentAttempts;
  assert(isPosInt(attempts) && attempts >= 5, `concurrentPayoutSettlement.concurrentAttempts must be >= 5, got ${String(attempts)}`);
  assert(conc.actualPayoutCalls === 1, `concurrentPayoutSettlement.actualPayoutCalls must be 1, got ${String(conc.actualPayoutCalls)}`);
  const noopCnt = conc.idempotentNoopCount, rejCnt = conc.rejectedCount;
  assert(typeof noopCnt === "number" && Number.isSafeInteger(noopCnt) && noopCnt >= 0 && typeof rejCnt === "number" && Number.isSafeInteger(rejCnt) && rejCnt >= 0 && noopCnt + rejCnt === attempts - 1, `concurrentPayoutSettlement expected idempotentNoopCount + rejectedCount === ${attempts - 1}`);
  const concBatchId = cleanStr(conc.batchId);
  const chainObj = isRecord(summary.chain) ? summary.chain : null;
  assert(chainObj && concBatchId && concBatchId === String(chainObj.settlementBatchId ?? ""), `concurrentPayoutSettlement.batchId (${concBatchId}) must match summary.chain.settlementBatchId`);

  const stackAudit = computePersistedLedgerAndDomainAudit(reqFiles.finalSnap, "db-snapshot-final.json");
  assertZeroInvariantAudit(stackAudit, "db-snapshot-final.json");
  const planBAudit = computePersistedLedgerAndDomainAudit(reqFiles.planBDb, "plan-b-30day-persisted-db.json", { expectedDouyinOrders: totalDouyinOrders });
  assertZeroInvariantAudit(planBAudit, "plan-b-30day-persisted-db.json");

  const finalSnap = readJsonObject(reqFiles.finalSnap) as unknown as PersistedDbSnapshot;
  const finalPkgs = Array.isArray(finalSnap.collections.orderPackages) ? finalSnap.collections.orderPackages.filter(isRecord) : [];
  const finalShips = Array.isArray(finalSnap.collections.shipments) ? finalSnap.collections.shipments.filter(isRecord) : [];
  const finalEntries = Array.isArray(finalSnap.collections.ledgerEntries) ? finalSnap.collections.ledgerEntries.filter(isRecord) : [];
  const finalBatches = Array.isArray(finalSnap.collections.settlementBatches) ? finalSnap.collections.settlementBatches.filter(isRecord) : [];
  const matchedBatches = finalBatches.filter((bt) => bt._id === concBatchId);
  assert.equal(matchedBatches.length, 1, `db-snapshot-final.json expected exactly 1 settlementBatch ${concBatchId}, got ${matchedBatches.length}`);
  const paidBatch = matchedBatches[0]!;
  assert.equal(paidBatch.status, "paid", `settlementBatch ${concBatchId} status must be paid, got ${String(paidBatch.status)}`);
  assert(isPosInt(paidBatch.paidAt), `settlementBatch ${concBatchId} paidAt must be positive safe integer`);
  assert(Array.isArray(paidBatch.items) && paidBatch.items.every(isRecord), `settlementBatch ${concBatchId} items must be an array of objects`);
  const batchItems = paidBatch.items;
  assert(batchItems.length >= 3 && paidBatch.payeeCount === batchItems.length, `settlementBatch ${concBatchId} payeeCount (${String(paidBatch.payeeCount)}) must equal items length (${batchItems.length}) >= 3`);
  assert.equal(paidBatch.totalAmountFen, totalPayoutFen, `settlementBatch ${concBatchId} totalAmountFen (${String(paidBatch.totalAmountFen)}) must equal totalPayoutAmountFen (${totalPayoutFen})`);
  const itemByWeaver = new Map<string, Record<string, unknown>>(), seenBatchPkgIds = new Set<string>();
  let batchItemSum = 0;
  for (const it of batchItems) {
    const wid = cleanStr(it.weaverId);
    assert(wid && !itemByWeaver.has(wid), `settlementBatch ${concBatchId} invalid or duplicate item weaverId`);
    assert.equal(it.status, "paid", `settlementBatch ${concBatchId} item for ${wid} status must be paid`);
    assert(isPosInt(it.amountFen), `settlementBatch ${concBatchId} item amountFen invalid for ${wid}`);
    assert(Array.isArray(it.packageIds) && it.packageIds.length > 0 && it.packageIds.every((p) => Boolean(cleanStr(p))), `settlementBatch ${concBatchId} item packageIds must be non-empty trimmed strings for ${wid}`);
    for (const pid of it.packageIds as string[]) {
      assert(!seenBatchPkgIds.has(pid), `settlementBatch ${concBatchId} duplicate packageIds entry ${pid}`);
      const pDoc = finalPkgs.find((p) => p._id === pid);
      assert(pDoc && pDoc.status === "settled" && pDoc.assignedWeaverId === wid && pDoc.settledBatchId === concBatchId, `settlementBatch ${concBatchId} packageIds entry ${pid} must be settled by ${wid} (settledBatchId=${String(pDoc?.settledBatchId)} != ${concBatchId})`);
      seenBatchPkgIds.add(pid);
    }
    batchItemSum += it.amountFen;
    itemByWeaver.set(wid, it);
  }
  assert.equal(batchItemSum, totalPayoutFen, `settlementBatch ${concBatchId} sum(item.amountFen)=${batchItemSum} != totalAmountFen=${totalPayoutFen}`);
  const branchPkgIds = new Set(branchEntries.map(([, br]) => String(br.packageId)));
  const branchWeaverIds = new Set(branchEntries.map(([, br]) => String(br.fulfillWeaverId)));
  for (const bt of finalBatches) {
    if (bt._id === concBatchId) continue;
    const btPkgs = (Array.isArray(bt.items) ? bt.items.filter(isRecord) : []).flatMap((it) => (Array.isArray(it.packageIds) ? it.packageIds.map((p) => String(p).trim()) : []));
    assert(!btPkgs.some((p) => branchPkgIds.has(p)), `db-snapshot-final.json extra settlementBatch ${String(bt._id)} references branch package`);
  }
  const allPayouts = finalEntries.filter((e) => e.eventType === "payout");
  const batchPayouts = allPayouts.filter((e) => {
    const sb = String(e.settlementBatchId ?? ""), bz = String(e.bizId ?? ""), pe = String(e.payeeId ?? "");
    const touches = sb.trim() === concBatchId || bz.trim() === concBatchId;
    if (touches) assert(sb === concBatchId && bz === concBatchId && pe === pe.trim(), `payout ledger entry ${String(e._id)} has non-canonical batch/payee id`);
    if (branchWeaverIds.has(pe.trim())) assert(sb === concBatchId && bz === concBatchId, `branch payee ${pe} has unexpected payout entry under batch ${sb || bz}`);
    return touches;
  });
  const ledgerPayees = new Map<string, number>();
  let ledgerPayoutSum = 0;
  for (const e of batchPayouts) {
    const pid = cleanStr(e.payeeId);
    assert(pid && itemByWeaver.has(pid), `payout ledger entry references unexpected payeeId ${String(e.payeeId)}`);
    let amt = 0;
    for (const l of (Array.isArray(e.lines) ? e.lines.filter(isRecord) : [])) {
      if (l.accountCode === "LIAB_WEAVER_PAYABLE" && Number(l.debitFen ?? 0) > 0) {
        assert.equal(l.subAccountId, pid, `payout ledger entry ${String(e._id)} subAccountId ${String(l.subAccountId)} != payeeId ${pid}`);
        amt += Number(l.debitFen);
      }
    }
    ledgerPayees.set(pid, (ledgerPayees.get(pid) ?? 0) + amt);
    ledgerPayoutSum += amt;
  }
  assert.equal(ledgerPayees.size, batchItems.length, `payout ledger payee count (${ledgerPayees.size}) != settlementBatch payeeCount (${batchItems.length})`);
  assert.equal(ledgerPayoutSum, totalPayoutFen, `payout ledger total debit (${ledgerPayoutSum}) != settlementBatch totalAmountFen (${totalPayoutFen})`);
  for (const [wid, it] of itemByWeaver) {
    assert.equal(ledgerPayees.get(wid), it.amountFen, `payout ledger amount for ${wid} (${String(ledgerPayees.get(wid))}) != item amountFen (${String(it.amountFen)})`);
  }
  for (const [label, br] of branchEntries) {
    const pkgId = String(br.packageId), weaverId = String(br.fulfillWeaverId), trk = String(br.trackingNo), ordId = String(br.orderId), extId = String(br.externalOrderId);
    const pkg = finalPkgs.find((p) => p._id === pkgId);
    assert(pkg && pkg.status === "settled" && pkg.assignedWeaverId === weaverId && pkg.settledBatchId === concBatchId, `db-snapshot-final.json ${label} package ${pkgId} must be settled by ${weaverId} in ${concBatchId}`);
    assert(Array.isArray(pkg.orderIds) && pkg.orderIds.map(String).includes(ordId) && Array.isArray(pkg.externalOrderIds) && pkg.externalOrderIds.map(String).includes(extId), `db-snapshot-final.json ${label} package ${pkgId} orderId/externalOrderId mismatch`);
    const it = itemByWeaver.get(weaverId);
    assert(it && (it.packageIds as string[]).includes(pkgId), `settlementBatch ${concBatchId} item for ${weaverId} missing packageIds entry ${pkgId}`);
    const sh = finalShips.find((s) => s.packageId === pkgId);
    assert(sh && sh.trackingNo === trk && sh.status === "signed", `db-snapshot-final.json ${label} shipment must be signed with trackingNo=${trk}`);
    assert(sh.voidedTrackingNos === undefined || Array.isArray(sh.voidedTrackingNos), `db-snapshot-final.json ${label} voidedTrackingNos must be an array`);
    assert(!(Array.isArray(sh.voidedTrackingNos) ? sh.voidedTrackingNos : []).map((t) => String(t).trim()).includes(trk), `db-snapshot-final.json ${label} shipment ${pkgId} trackingNo ${trk} must not be voided`);
    const payouts = batchPayouts.filter((e) => e.payeeId === weaverId);
    assert.equal(payouts.length, 1, `db-snapshot-final.json ${label} expected exactly 1 payout entry for ${weaverId} in ${concBatchId}, got ${payouts.length}`);
  }

  assert.deepEqual(invDoc.soakStackAudit, stackAudit, "05-ledger-stock-invariants.json soakStackAudit mismatch against recomputed DB audit");
  assert.deepEqual(invDoc.planB30DayAudit, planBAudit, "05-ledger-stock-invariants.json planB30DayAudit mismatch against recomputed DB audit");

  const formalDoc = readJsonObject(reqFiles.formalBundleJson);
  const formalLogText = fs.readFileSync(reqFiles.formalLog, "utf8");
  validateP2FormalBundleAndLog(formalDoc, formalLogText);

  const cloudBuild = isRecord(formalDoc.cloudBuild) ? formalDoc.cloudBuild : null;
  const cloudSmoke = isRecord(formalDoc.cloudSmoke) ? formalDoc.cloudSmoke : null;
  assert(cloudBuild && cloudSmoke, "06-formal-and-cloud-bundle.json missing cloudBuild/cloudSmoke");
  const totalBytes = Number(cloudBuild.totalBytes);
  const maxBytes = Number(cloudBuild.maxBytes);
  const headroomBytes = Number(cloudBuild.headroomBytes);
  assert.equal(maxBytes, CLOUD_BUNDLE_HARD_CAP_BYTES, `cloudBuild.maxBytes must be ${CLOUD_BUNDLE_HARD_CAP_BYTES}`);
  assert(Number.isSafeInteger(totalBytes) && totalBytes > 0 && totalBytes < CLOUD_BUNDLE_HARD_CAP_BYTES, `cloudBuild.totalBytes ${totalBytes} must be strictly < ${CLOUD_BUNDLE_HARD_CAP_BYTES}`);
  assert.equal(headroomBytes, CLOUD_BUNDLE_HARD_CAP_BYTES - totalBytes, "cloudBuild.headroomBytes mismatch");
  assert(headroomBytes >= CLOUD_BUNDLE_MIN_HEADROOM_BYTES, `cloudBuild.headroomBytes ${headroomBytes} < ${CLOUD_BUNDLE_MIN_HEADROOM_BYTES} (15 KiB)`);
  const chunks = Array.isArray(cloudBuild.routeChunks) ? cloudBuild.routeChunks.map(String) : [];
  const requiredRoutePrefixes = ["auth-", "weaver-", "reviewer-", "buyer-", "admin-", "adminDispatch-", "system-"];
  for (const prefix of requiredRoutePrefixes) {
    assert(chunks.some((c) => c.startsWith(prefix)), `cloudBuild.routeChunks missing required lazy route chunk "${prefix}*"`);
  }
  assert.equal(cloudSmoke.ok, true, "cloudSmoke.ok must be true");
  assert(Number(cloudSmoke.mjsCount) >= 8, `cloudSmoke.mjsCount expected >= 8, got ${String(cloudSmoke.mjsCount)}`);

  assertFinalReconcileResponse(summary.dailyReconcile, 3);

  const planBSnap = readJsonObject(reqFiles.planBDb) as unknown as PersistedDbSnapshot;
  const planBOrders = (planBSnap.collections.orders ?? []).filter(isRecord);
  const sumFen = (rows: Array<Record<string, unknown>>, fn: (r: Record<string, unknown>) => number) =>
    rows.reduce((acc, r) => acc + fn(r), 0);
  const planBEntries = (planBSnap.collections.ledgerEntries ?? []).filter(isRecord);
  const sumEventDebit = (evTypes: readonly string[]) =>
    sumFen(
      planBEntries.filter((e) => evTypes.includes(String(e.eventType ?? ""))),
      (e) => (Array.isArray(e.lines) ? e.lines.filter(isRecord) : []).reduce((s, l) => s + Number(l.debitFen ?? 0), 0),
    );
  const returnedPayable = sumFen(
    (planBSnap.collections.weaverAccounts ?? []).filter(isRecord),
    (a) => Number(a.payableBalanceFen ?? 0),
  );

  const financialSummary: ReceiptFinancialSummary = {
    orderPaidFen: sumFen(planBOrders, (o) => Number(o.totalPaidFen ?? 0)),
    yarnAccrualFen: sumEventDebit(["yarn_accrue_ship"]),
    freightNetFen: sumEventDebit(["ship_fee"]),
    craftFeeFen: sumEventDebit(["craft_accrue", "pkg_accrue"]),
    settledPaidFen: sumEventDebit(["payout"]),
    returnedRetainedFen: returnedPayable,
    ledgerTotalDebitFen: planBAudit.totalDebitFen,
    ledgerTotalCreditFen: planBAudit.totalCreditFen,
    reconcileOk: true,
  };

  return {
    financialSummary,
    checksPassed: [...P2_REQUIRED_CHECKS],
    bankNegativeControlsRejected: 0,
    consoleProbesVerified: [],
  };
}
