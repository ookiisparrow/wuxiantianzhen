import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { percentile, verifyPersistedDoubleEntryLedger, type PersistedDbSnapshot } from "../sim/_lib/cloudSim.ts";
import { assertFinalReconcileResponse } from "./financeValidators.ts";
import { P2_REQUIRED_CHECKS } from "./receiptScenarioRules.ts";
import { isRecord, type ReceiptFinancialSummary } from "./types.ts";

export interface TapSummary {
  tests: number | null;
  pass: number | null;
  fail: number | null;
  cancelled: number | null;
  skipped: number | null;
  todo: number | null;
  okCount: number;
  notOkCount: number;
  duplicateSummaryBlocks: boolean;
  skippedLines: string[];
}

export function parseNodeTapSummary(tapText: string): TapSummary {
  const allNums = (key: string): number[] =>
    [...tapText.matchAll(new RegExp(`^#\\s+${key}\\s+(\\d+)\\s*$`, "gm"))].map((m) => Number(m[1]));
  const testNums = allNums("tests");
  const passNums = allNums("pass");
  const sumOrNull = (vals: number[]): number | null =>
    vals.length === 0 ? null : vals.reduce((acc, n) => acc + n, 0);
  const skippedLines = [...tapText.matchAll(/^\s*(?:ok|not ok)\s+\d+\s+-\s+(.+?#\s*(?:SKIP|TODO).*)$/gm)].map((m) => m[1]!.trim());
  const okCount = [...tapText.matchAll(/^ok\s+\d+\s+-/gm)].length;
  const notOkCount = [...tapText.matchAll(/^not ok\s+\d+\b/gm)].length;
  return {
    tests: testNums.length === 1 ? testNums[0]! : null,
    pass: passNums.length === 1 ? passNums[0]! : null,
    fail: sumOrNull(allNums("fail")),
    cancelled: sumOrNull(allNums("cancelled")),
    skipped: sumOrNull(allNums("skipped")),
    todo: sumOrNull(allNums("todo")),
    okCount,
    notOkCount,
    duplicateSummaryBlocks: testNums.length > 1 || passNums.length > 1,
    skippedLines,
  };
}

export const P2_FUZZ_SUITES = [
  "packages/shared/src/__tests__/wave1_properties.test.ts",
  "packages/cloud/src/__tests__/fast_check_invariants.test.ts",
  "packages/cloud/src/__tests__/stateful_conformance.test.ts",
  "packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts",
  "packages/workstation/src/__tests__/stateful_wal_crash_conformance.test.ts",
] as const;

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

function readJsonObject(filePath: string): Record<string, unknown> {
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  assert(isRecord(parsed), `Expected JSON object at ${filePath}`);
  return parsed;
}

function assertNoNegativeYarnFloorOverride(node: unknown, label: string, loc: string): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) assertNoNegativeYarnFloorOverride(node[i], label, `${loc}[${i}]`);
    return;
  }
  if (!isRecord(node)) return;
  for (const [k, v] of Object.entries(node)) {
    if (k === "allowNegativeYarnFloorFen" && v !== undefined) {
      assert.equal(v, 0, `${label}: F-4 config override detected at ${loc}.${k}=${String(v)}`);
    } else if (v !== null && typeof v === "object") {
      assertNoNegativeYarnFloorOverride(v, label, `${loc}.${k}`);
    }
  }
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
  const orderIdSet = new Set(orders.map((o) => String(o._id ?? "")));
  const pkgIdSet = new Set(orderPackages.map((p) => String(p._id ?? "")));
  const extIdxMap = new Map(externalOrderIndex.map((x) => [String(x._id ?? ""), x]));

  const douyinOrders = orders.filter((o) => o.channel === "douyin_online" && typeof o.externalOrderId === "string" && o.externalOrderId.length > 0);
  let droppedOrderCount = 0;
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

export function validateP2StabilitySoakArtifacts(params: {
  runDir: string;
  summary: Record<string, unknown>;
}): P2ValidationResult {
  const { runDir, summary } = params;
  const reqFiles = {
    fuzzJson: path.join(runDir, "01-fuzz-500.json"),
    fuzzTap: path.join(runDir, "01-fuzz-500.tap.log"),
    soakJson: path.join(runDir, "02-soak-72h.json"),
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
    assert(fs.existsSync(fp), `Missing required P2 artifact: ${path.basename(fp)}`);
  }

  const fuzz = readJsonObject(reqFiles.fuzzJson);
  assert.equal(fuzz.ok, true, "01-fuzz-500.json ok must be true");
  assert.equal(Number(fuzz.fcNumRuns), 500, `01-fuzz-500.json fcNumRuns must be 500, got ${String(fuzz.fcNumRuns)}`);
  const suites = Array.isArray(fuzz.suites) ? fuzz.suites.map(String) : [];
  for (const reqSuite of P2_FUZZ_SUITES) {
    assert(suites.includes(reqSuite), `01-fuzz-500.json missing fuzz suite "${reqSuite}"`);
  }
  const tapText = fs.readFileSync(reqFiles.fuzzTap, "utf8");
  const tap = parseNodeTapSummary(tapText);
  assert(!tap.duplicateSummaryBlocks, "01-fuzz-500.tap.log contains duplicate TAP summary blocks");
  assert(tap.tests !== null && tap.pass !== null && tap.pass >= P2_FUZZ_SUITES.length, `01-fuzz-500.tap.log invalid TAP pass count: ${String(tap.pass)}`);
  assert.equal(tap.tests, tap.pass, `01-fuzz-500.tap.log tests (${tap.tests}) != pass (${tap.pass})`);
  assert.equal(tap.notOkCount, 0, `01-fuzz-500.tap.log has notOkCount=${tap.notOkCount}`);
  assert.equal(tap.okCount, tap.tests, `01-fuzz-500.tap.log okCount (${tap.okCount}) != tests (${tap.tests})`);
  assert.equal(Number(fuzz.tests), tap.tests, `01-fuzz-500.json tests (${String(fuzz.tests)}) != TAP (${tap.tests})`);
  assert.equal(Number(fuzz.pass), tap.pass, `01-fuzz-500.json pass (${String(fuzz.pass)}) != TAP (${tap.pass})`);
  assert.equal(Number(fuzz.fail), 0, `01-fuzz-500.json fail must be 0, got ${String(fuzz.fail)}`);
  assert.equal(Number(fuzz.skipped), 0, `01-fuzz-500.json skipped must be 0, got ${String(fuzz.skipped)}`);
  assert.equal(Number(fuzz.todo), 0, `01-fuzz-500.json todo must be 0, got ${String(fuzz.todo)}`);
  assert.equal(tap.fail ?? 0, 0, `01-fuzz-500.tap.log has fail=${String(tap.fail)}`);
  assert.equal(tap.cancelled ?? 0, 0, `01-fuzz-500.tap.log has cancelled=${String(tap.cancelled)}`);
  assert.equal(tap.skipped ?? 0, 0, `01-fuzz-500.tap.log has skipped=${String(tap.skipped)}`);
  assert.equal(tap.todo ?? 0, 0, `01-fuzz-500.tap.log has todo=${String(tap.todo)}`);
  assert.equal(tap.skippedLines.length, 0, `01-fuzz-500.tap.log has skippedLines=${tap.skippedLines.length}`);

  const soak = readJsonObject(reqFiles.soakJson);
  assert.equal(soak.ok, true, "02-soak-72h.json ok must be true");
  const sim = isRecord(soak.simulation) ? soak.simulation : {};
  assert.equal(Number(sim.simulatedHours), 72, "02-soak-72h.json simulatedHours must be 72");
  assert.equal(Number(sim.fiveMinuteWatchdogTicks), 864, "02-soak-72h.json fiveMinuteWatchdogTicks must be 864");
  assert.equal(Number(sim.hourlyDispatchTicks), 72, "02-soak-72h.json hourlyDispatchTicks must be 72");
  const errTicks = Number(sim.watchdogErrorTicks);
  assert(Number.isSafeInteger(errTicks) && errTicks >= 0 && errTicks <= 72, `02-soak-72h.json watchdogErrorTicks out of bounds: ${String(sim.watchdogErrorTicks)}`);
  assert.equal(Number(sim.uncaughtExceptions), 0, "02-soak-72h.json uncaughtExceptions must be 0");
  assert.equal(Number(sim.unexpectedLedgerDriftCount), 0, "02-soak-72h.json unexpectedLedgerDriftCount must be 0");
  assert.equal(Number(sim.unexpectedDailyReconcileMismatches), 0, "02-soak-72h.json unexpectedDailyReconcileMismatches must be 0");
  assert.equal(Number(sim.expiredStuckLeaseCount), 0, "02-soak-72h.json expiredStuckLeaseCount must be 0");
  const soakInvs = isRecord(soak.invariants) ? soak.invariants : {};
  for (const invName of P2_SOAK_INVARIANTS) {
    const inv = isRecord(soakInvs[invName]) ? soakInvs[invName] : null;
    assert(inv && inv.passed === true, `02-soak-72h.json invariant "${invName}" did not pass`);
  }

  const planB = readJsonObject(reqFiles.planBJson);
  assert.equal(planB.ok, true, "03-plan-b-30day.json ok must be true");
  const scale = isRecord(planB.scale) ? planB.scale : {};
  const totalDouyinOrders = Number(scale.totalDouyinOrders);
  assert(Number(scale.weaversSeeded) >= 30, "03-plan-b-30day.json weaversSeeded must be >= 30");
  assert(Number(scale.phase1Orders) >= 1000, "03-plan-b-30day.json phase1Orders must be >= 1000");
  assert(Number.isSafeInteger(totalDouyinOrders) && totalDouyinOrders >= 8000, "03-plan-b-30day.json totalDouyinOrders must be >= 8000");
  const p2T = isRecord(planB.p2Thresholds) ? planB.p2Thresholds : null;
  assert(p2T, "03-plan-b-30day.json missing p2Thresholds");
  const wave = isRecord(p2T.wave20SyncReconcile) ? p2T.wave20SyncReconcile : null;
  assert(wave, "03-plan-b-30day.json missing wave20SyncReconcile");
  assert.equal(Number(wave.rowsPerWave), 20, "wave20SyncReconcile.rowsPerWave must be 20");
  const wavesRun = Number(wave.wavesRun);
  assert(Number.isSafeInteger(wavesRun) && wavesRun >= 10, `wave20SyncReconcile.wavesRun must be >= 10, got ${String(wave.wavesRun)}`);
  const rawSamples = Array.isArray(wave.samplesMs) ? wave.samplesMs.map(Number) : [];
  assert(rawSamples.length >= 10 && rawSamples.every((n) => Number.isFinite(n) && n > 0), "wave20SyncReconcile.samplesMs must contain >= 10 positive numbers");
  assert.equal(rawSamples.length, wavesRun, `wave20SyncReconcile.samplesMs length (${rawSamples.length}) != wavesRun (${wavesRun})`);
  assert.equal(wavesRun * 20, Number(wave.ordersCommitted), `wave20SyncReconcile ordersCommitted (${String(wave.ordersCommitted)}) != wavesRun*20 (${wavesRun * 20})`);
  const recomputedP95 = percentile([...rawSamples].sort((a, b) => a - b), 95);
  assert(recomputedP95 > 0 && recomputedP95 <= 5000, `wave20SyncReconcile P95 ${recomputedP95}ms exceeds 5000ms threshold`);
  assert(Math.abs(recomputedP95 - Number(wave.p95Ms)) <= 0.1, `wave20SyncReconcile reported p95Ms (${String(wave.p95Ms)}) != recomputed (${recomputedP95})`);

  const spike = isRecord(p2T.livestreamSpike5Min) ? p2T.livestreamSpike5Min : null;
  assert(spike, "03-plan-b-30day.json missing livestreamSpike5Min");
  assert(Number(spike.spikeOrders) >= 30, "livestreamSpike5Min.spikeOrders must be >= 30");
  assert(Number(spike.windowSpanMs) > 0 && Number(spike.windowSpanMs) <= 300_000, "livestreamSpike5Min.windowSpanMs must be <= 300000ms");
  assert.equal(Number(spike.droppedOrders), 0, "livestreamSpike5Min.droppedOrders must be 0");
  assert.equal(Number(spike.duplicateOrders), 0, "livestreamSpike5Min.duplicateOrders must be 0");

  const drain = isRecord(p2T.backlog100Drain) ? p2T.backlog100Drain : null;
  assert(drain, "03-plan-b-30day.json missing backlog100Drain");
  assert.equal(Number(drain.backlogOrders), 100, "backlog100Drain.backlogOrders must be 100");
  assert(Number(drain.drainWallMs) > 0 && Number(drain.drainWallMs) <= 60_000, `backlog100Drain.drainWallMs ${String(drain.drainWallMs)}ms exceeds 60000ms threshold`);
  assert.equal(Number(drain.promotedToWaitingOrBeyond), 100, "backlog100Drain.promotedToWaitingOrBeyond must be 100");
  assert.equal(Number(drain.remainingQueued), 0, "backlog100Drain.remainingQueued must be 0");
  assert.equal(Number(drain.deadLetterCount), 0, "backlog100Drain.deadLetterCount must be 0");

  const ooo = isRecord(p2T.outOfOrderReplay) ? p2T.outOfOrderReplay : null;
  assert(ooo, "03-plan-b-30day.json missing outOfOrderReplay");
  const probesCount = Number(ooo.probesCount);
  assert(Number.isSafeInteger(probesCount) && probesCount >= 6, "outOfOrderReplay.probesCount must be >= 6");
  assert.equal(Number(ooo.wrongStateCount), 0, `outOfOrderReplay.wrongStateCount must be 0, got ${String(ooo.wrongStateCount)}`);
  const oooProbes = Array.isArray(ooo.probes) ? ooo.probes : [];
  assert.equal(oooProbes.length, probesCount, `outOfOrderReplay.probes length (${oooProbes.length}) != probesCount (${probesCount})`);
  assert(
    oooProbes.every((p) => isRecord(p) && typeof p.name === "string" && p.name.length > 0 && p.ok === true),
    "outOfOrderReplay.probes must all have non-empty name and ok===true",
  );

  const wal = readJsonObject(reqFiles.walJson);
  assert.equal(wal.sigkillSignal, "SIGKILL", "04-wal-crash-recovery.json sigkillSignal must be SIGKILL");
  assert.equal(Number(wal.pendingWalBeforeRecovery), 1, "04-wal-crash-recovery.json pendingWalBeforeRecovery must be 1");
  assert(wal.walStatusAtCrash === "submitting" || wal.walStatusAtCrash === "pending_waybill_upload", `invalid walStatusAtCrash: ${String(wal.walStatusAtCrash)}`);
  const cycles = Number(wal.patrolCyclesToConverge);
  assert(Number.isSafeInteger(cycles) && cycles >= 1 && cycles <= 2, `patrolCyclesToConverge must be 1..2, got ${String(wal.patrolCyclesToConverge)}`);
  const virtualMs = Number(wal.virtualRecoveryMs);
  assert(virtualMs > 0 && virtualMs <= 600_000, `virtualRecoveryMs must be <= 600000ms, got ${String(wal.virtualRecoveryMs)}`);
  assert.equal(Number(wal.pendingWalAfterRecovery), 0, "pendingWalAfterRecovery must be 0");
  assert.equal(Number(wal.stuckDispatchingTasks), 0, "stuckDispatchingTasks must be 0");
  const bookedTrack = String(wal.recoveredTrackingNo ?? "").trim();
  assert(bookedTrack.length > 0, "04-wal-crash-recovery.json missing recoveredTrackingNo");

  const branches = isRecord(summary.branches) ? summary.branches : null;
  assert(branches, "summary.json missing branches");
  const walBr = isRecord(branches.walCrashBranch) ? branches.walCrashBranch : null;
  const dupBr = isRecord(branches.dupCallbackBranch) ? branches.dupCallbackBranch : null;
  const concBr = isRecord(branches.concurrentSettleBranch) ? branches.concurrentSettleBranch : null;
  assert(walBr && dupBr && concBr, "summary.json branches must include walCrashBranch, dupCallbackBranch, concurrentSettleBranch");

  const preSnap = readJsonObject(reqFiles.preWalSnap) as unknown as PersistedDbSnapshot;
  const prePkg = (preSnap.collections.orderPackages ?? []).find((p) => p._id === walBr.packageId);
  assert(prePkg && prePkg.status === "ready_to_ship", "pre-recovery walCrashBranch package must be ready_to_ship");
  const preShip = (preSnap.collections.shipments ?? []).find((s) => s.packageId === walBr.packageId);
  assert(!preShip || !String(preShip.trackingNo ?? "").trim(), "pre-recovery walCrashBranch shipment must NOT already hold trackingNo");

  const twinChaos = readJsonObject(reqFiles.twinChaos);
  const posts = Array.isArray(twinChaos.submittedOnlinePosts) ? twinChaos.submittedOnlinePosts.filter(isRecord) : [];
  assert.equal(posts.length, 3, `twin-chaos-state-final.json expected 3 submittedOnlinePosts, got ${posts.length}`);
  for (const [label, br] of [["walCrashBranch", walBr], ["dupCallbackBranch", dupBr], ["concurrentSettleBranch", concBr]] as const) {
    const extId = String(br.externalOrderId ?? "");
    const trk = String(br.trackingNo ?? "");
    const hits = posts.filter((p) => Array.isArray(p.orderIds) && p.orderIds.map(String).includes(extId));
    assert.equal(hits.length, 1, `twin-chaos-state-final.json expected 1 unique booking for ${label}, got ${hits.length}`);
    assert.deepEqual(Array.isArray(hits[0]?.trackingNos) ? hits[0]!.trackingNos.map(String) : [], [trk], `${label} trackingNo mismatch in twin`);
  }
  assert.equal(String(walBr.trackingNo ?? ""), bookedTrack, "walCrashBranch.trackingNo must match recoveredTrackingNo");

  const conc = isRecord(wal.concurrentPayoutSettlement) ? wal.concurrentPayoutSettlement : null;
  assert(conc, "04-wal-crash-recovery.json missing concurrentPayoutSettlement");
  const attempts = Number(conc.concurrentAttempts);
  assert(attempts >= 5, `concurrentPayoutSettlement.concurrentAttempts must be >= 5, got ${String(conc.concurrentAttempts)}`);
  assert.equal(Number(conc.actualPayoutCalls), 1, `concurrentPayoutSettlement.actualPayoutCalls must be 1, got ${String(conc.actualPayoutCalls)}`);
  const noopCnt = Number(conc.idempotentNoopCount);
  const rejCnt = Number(conc.rejectedCount);
  assert(
    Number.isSafeInteger(noopCnt) && noopCnt >= 0 && Number.isSafeInteger(rejCnt) && rejCnt >= 0 && noopCnt + rejCnt === attempts - 1,
    `concurrentPayoutSettlement expected idempotentNoopCount + rejectedCount === ${attempts - 1}, got ${noopCnt} + ${rejCnt}`,
  );

  const concBatchId = String(conc.batchId ?? "").trim();
  const chainObj = isRecord(summary.chain) ? summary.chain : null;
  assert(chainObj && concBatchId.length > 0 && concBatchId === String(chainObj.settlementBatchId ?? ""), `concurrentPayoutSettlement.batchId (${concBatchId}) must match summary.chain.settlementBatchId`);

  const stackAudit = computePersistedLedgerAndDomainAudit(reqFiles.finalSnap, "db-snapshot-final.json");
  assertZeroInvariantAudit(stackAudit, "db-snapshot-final.json");
  const planBAudit = computePersistedLedgerAndDomainAudit(reqFiles.planBDb, "plan-b-30day-persisted-db.json", { expectedDouyinOrders: totalDouyinOrders });
  assertZeroInvariantAudit(planBAudit, "plan-b-30day-persisted-db.json");

  const finalSnap = readJsonObject(reqFiles.finalSnap) as unknown as PersistedDbSnapshot;
  const finalPkgs = Array.isArray(finalSnap.collections.orderPackages) ? finalSnap.collections.orderPackages.filter(isRecord) : [];
  const finalShips = Array.isArray(finalSnap.collections.shipments) ? finalSnap.collections.shipments.filter(isRecord) : [];
  const finalEntries = Array.isArray(finalSnap.collections.ledgerEntries) ? finalSnap.collections.ledgerEntries.filter(isRecord) : [];
  for (const [label, br] of [["walCrashBranch", walBr], ["dupCallbackBranch", dupBr], ["concurrentSettleBranch", concBr]] as const) {
    const pkgId = String(br.packageId ?? "");
    const weaverId = String(br.fulfillWeaverId ?? "");
    const trk = String(br.trackingNo ?? "");
    const pkg = finalPkgs.find((p) => p._id === pkgId);
    assert(pkg && pkg.status === "settled" && pkg.assignedWeaverId === weaverId, `db-snapshot-final.json ${label} package ${pkgId} must be settled by ${weaverId}`);
    const sh = finalShips.find((s) => s.packageId === pkgId);
    assert(sh && sh.trackingNo === trk && sh.status === "signed", `db-snapshot-final.json ${label} shipment must be signed with trackingNo=${trk}`);
    const payouts = finalEntries.filter(
      (e) => e.eventType === "payout" && String(e.settlementBatchId ?? e.bizId ?? "") === concBatchId && e.payeeId === weaverId,
    );
    assert.equal(payouts.length, 1, `db-snapshot-final.json ${label} expected exactly 1 payout entry for ${weaverId} in ${concBatchId}, got ${payouts.length}`);
  }

  const invDoc = readJsonObject(reqFiles.invariantsJson);
  assert.deepEqual(invDoc.soakStackAudit, stackAudit, "05-ledger-stock-invariants.json soakStackAudit mismatch against recomputed DB audit");
  assert.deepEqual(invDoc.planB30DayAudit, planBAudit, "05-ledger-stock-invariants.json planB30DayAudit mismatch against recomputed DB audit");

  const formalDoc = readJsonObject(reqFiles.formalBundleJson);
  assert.equal(formalDoc.formalDriftOk, true, "06-formal-and-cloud-bundle.json formalDriftOk must be true");
  const models = isRecord(formalDoc.formalModels) ? formalDoc.formalModels : {};
  const formalLogText = fs.readFileSync(reqFiles.formalLog, "utf8");
  const sectionHeaders = [...formalLogText.matchAll(/^===\s+([^\s]+)\s+\(exit=(\d+)\)\s+===$/gm)];
  const sections = new Map<string, { exitCode: number; body: string }>();
  for (let i = 0; i < sectionHeaders.length; i++) {
    const h = sectionHeaders[i]!;
    const start = h.index! + h[0].length;
    const end = i + 1 < sectionHeaders.length ? sectionHeaders[i + 1]!.index! : formalLogText.length;
    sections.set(h[1]!, { exitCode: Number(h[2]), body: formalLogText.slice(start, end) });
  }
  const driftSec = sections.get("check:formal-drift");
  assert(driftSec && driftSec.exitCode === 0, "06-formal-tlc.log missing check:formal-drift (exit=0) section");
  const sanyHits = [...driftSec.body.matchAll(/SANY passed\./g)].length;
  assert.equal(sanyHits, P2_FORMAL_MODELS.length, `06-formal-tlc.log check:formal-drift expected ${P2_FORMAL_MODELS.length} "SANY passed." hits, got ${sanyHits}`);
  for (const slug of P2_FORMAL_MODELS) {
    const m = isRecord(models[slug]) ? models[slug] : null;
    assert(m, `06-formal-and-cloud-bundle.json missing formal model "${slug}"`);
    assert.equal(Number(m.exitCode), 0, `formal model ${slug} exitCode must be 0`);
    assert.equal(Number(m.mainCounterexamples), 0, `formal model ${slug} mainCounterexamples must be 0`);
    assert(Number(m.distinctStates) > 0, `formal model ${slug} distinctStates must be > 0`);
    assert(Number(m.mutantsExpected) > 0, `formal model ${slug} mutantsExpected must be > 0`);
    assert.equal(Number(m.mutantsKilled), Number(m.mutantsExpected), `formal model ${slug} mutantsKilled must equal mutantsExpected`);
    const sec = sections.get(`formal:${slug}`);
    assert(sec && sec.exitCode === 0, `06-formal-tlc.log missing formal:${slug} (exit=0) section`);
    const passMatch = /\[PASS\]\s+All\s+\d+\s+invariants hold,\s+0 deadlocks\s+\[[^\]]*?([\d,]+)\s+distinct[^\]]*\]/.exec(sec.body);
    assert(passMatch, `06-formal-tlc.log formal:${slug} missing main-model PASS line with distinct count`);
    const logDistinct = Number(passMatch[1]!.replace(/,/g, ""));
    assert.equal(logDistinct, Number(m.distinctStates), `06-formal-tlc.log formal:${slug} distinctStates (${logDistinct}) != JSON (${String(m.distinctStates)})`);
    const mutHeader = /===\s+Mutants\s+\((\d+)\)\s+===/.exec(sec.body);
    assert(mutHeader && Number(mutHeader[1]) === Number(m.mutantsExpected), `06-formal-tlc.log formal:${slug} mutants header mismatch`);
    const caughtHits = [...sec.body.matchAll(/\[PASS\]\s+[^:\n]+:\s+caught\b/g)].length;
    assert.equal(caughtHits, Number(m.mutantsKilled), `06-formal-tlc.log formal:${slug} caught mutants (${caughtHits}) != JSON (${String(m.mutantsKilled)})`);
  }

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
