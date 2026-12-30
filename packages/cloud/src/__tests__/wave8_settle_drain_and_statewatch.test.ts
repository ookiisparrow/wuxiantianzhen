import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";
import {
  COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, MINUTE_MS, asAddressId, asFen, asTicketId, asUserId, asYarnClaimId, asYarnCode, formatCstWeekKey,
  type OrderPackageDoc, type RefundDoc, type SystemConfigDoc, type YarnClaimDoc,
} from "@wxtz/shared";
import { ensureIdempotentAlertTicket, type AlertTicketDoc } from "../kit/alerts.ts";
import { sweepStaleStates } from "../kit/stateWatch.ts";
import type { DbAdapter } from "../kit/db.ts";
import { sweepSettleEligiblePackages } from "../services/fulfillment.ts";
import { exportSupplierCsvAndMarkDispatched, redownloadSupplierYarnCsv } from "../services/supplyAndPayout.ts";
import { T0, createHarness, mkAddr, mkPkg, mkRefund, mkShipment, mkWeaver, putMany, seedCatalog } from "./_helpers.ts";

test("Wave 8 [M8-04]: sweepSettleEligiblePackages drains >500 packages in paged batches when limit is omitted", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const w = mkWeaver("usr_w8_drain", { weaverNo: "ZJ26811", pool: "mp" });
  await h.db.insert(COLLECTIONS.USERS, w);
  const drainItems = [];
  for (let i = 0; i < 515; i++) {
    const pid = `pkg_w8_s_${i}`;
    drainItems.push(
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
        assignedWeaverId: w._id, status: "signed", shippedAt: T0 - 9 * DAY_MS, signedAt: T0 - 8 * DAY_MS, settleEligibleAt: T0 - DAY_MS + i,
      })] as const,
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { status: "signed", pickedUpAt: T0 - 9 * DAY_MS })] as const,
    );
  }
  await putMany(h.db, drainItems);
  const res = await sweepSettleEligiblePackages(h.db, T0);
  assert.equal(res.settledReadyCount, 515, "default sweepSettleEligiblePackages must drain all 515 eligible packages past 500 cap");
  assert.equal(res.failedCount, 0);
});

test("Wave 8 [P0-7 #1]: dailySettleAndReconcile partial failure marks cronJob failed without setting lastSucceededPeriodKey", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const w = mkWeaver("usr_w8_pf", { weaverNo: "ZJ26812", pool: "mp" });
  const pkg = mkPkg("pkg_w8_pf_1", { assignedWeaverId: w._id, status: "signed", shippedAt: T0 - 9 * DAY_MS, signedAt: T0 - 8 * DAY_MS, settleEligibleAt: T0 - DAY_MS });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, pkg],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkg._id, { status: "signed", pickedUpAt: T0 - 9 * DAY_MS })],
  ]);

  const origTx = h.db.transaction.bind(h.db);
  h.db.transaction = async () => { throw new Error("SIM_PARTIAL_SETTLE_ERR"); };
  try {
    const res = await h.cron("cron.dailySettleAndReconcile", {}, T0);
    assert.equal(res.failedCount, 1);
  } finally {
    h.db.transaction = origTx;
  }
  const cronDoc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dailySettleAndReconcile");
  assert.equal(cronDoc?.value?.status, "failed", "partial settle failure must record status='failed'");
  assert.equal(cronDoc?.value?.lastSucceededPeriodKey, undefined, "partial settle failure must NOT set lastSucceededPeriodKey");
});

test("Wave 8 [M7-06]: stateWatch covers ready_to_ship, settled_ready & signed-with-open-refund blind spots, and processing critical tickets reopen after 4h", async () => {
  const h = createHarness();
  const w = mkWeaver("usr_w8_sw", { weaverNo: "ZJ26813", pool: "live" });
  const pkgReady = mkPkg("pkg_w8_sw_r", {
    assignedWeaverId: w._id, channel: "douyin_online", status: "ready_to_ship", updatedAt: T0 - 30 * HOUR_MS,
  });
  const pkgSettledReady = mkPkg("pkg_w8_sw_sr", {
    assignedWeaverId: w._id, channel: "mp_wechat", status: "settled_ready", updatedAt: T0 - 17 * DAY_MS,
  });
  const pkgSignedRefund = mkPkg("pkg_w8_sw_sgn", {
    assignedWeaverId: w._id, channel: "mp_wechat", status: "signed", signedAt: T0 - 12 * DAY_MS, settleEligibleAt: T0 - 5 * DAY_MS, updatedAt: T0 - 12 * DAY_MS,
  });
  const openRef = mkRefund("ref_w8_sw_1", pkgSignedRefund.orderIds[0]!, pkgSignedRefund._id, { status: "pending_review", createdAt: T0 - 11 * DAY_MS });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, pkgReady],
    [COLLECTIONS.ORDER_PACKAGES, pkgSettledReady],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgSettledReady._id, { status: "signed", pickedUpAt: T0 - 25 * DAY_MS })],
    [COLLECTIONS.ORDER_PACKAGES, pkgSignedRefund],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgSignedRefund._id, { status: "signed", pickedUpAt: T0 - 13 * DAY_MS })],
    [COLLECTIONS.REFUNDS, openRef],
  ]);

  const sw = await sweepStaleStates(h.db, T0);
  assert.ok(sw.staleReadyToShipAlerted >= 1, "must alert aged ready_to_ship package");
  assert.ok(sw.staleSettledReadyAlerted >= 1, "must alert aged settled_ready package");
  assert.ok(sw.staleSignedRefundAlerted >= 1, "must alert aged signed package blocked by open refund");

  // processing critical ticket older than 4h reopens to open for re-alerting
  await h.db.insert<AlertTicketDoc>(COLLECTIONS.TICKETS, {
    _id: asTicketId("tkt_w8_proc_reopen"), userId: "admin", role: "weaver", type: "order_issue", relatedId: "pkg_w8_sw_r",
    content: "高危告警", photoFileIds: [], status: "processing", alertSeverity: "critical",
    version: 1, createdAt: T0 - 5 * HOUR_MS, updatedAt: T0 - 5 * HOUR_MS, pushedAt: T0 - 5 * HOUR_MS,
  });
  const reopened = await ensureIdempotentAlertTicket(h.db, {
    _id: "tkt_w8_proc_reopen", userId: "admin", role: "weaver", type: "order_issue", relatedId: "pkg_w8_sw_r",
    content: "高危告警仍未闭环", nowUtcMs: T0, alertSeverity: "critical",
  });
  assert.equal(reopened, true, "processing critical ticket aged >4h must reopen for re-alert");
  const tktAfter = await h.db.get<AlertTicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_w8_proc_reopen"));
  assert.equal(tktAfter?.status, "open");
  assert.equal(tktAfter?.lastAlertedAt, undefined);
});

test("BP12-C1 (#84): concurrent exportSupplierCsvAndMarkDispatched atomically reserves distinct yarnExport_* manifests and releases empty reservations", async () => {
  const weekTime = Date.UTC(2026, 11, 15, 2, 0, 0);
  const weekKey = formatCstWeekKey(weekTime);
  const h = createHarness({ now: weekTime });
  await seedCatalog(h.db, { now: weekTime });

  const mkClaim = (id: string, weaverId: string, sendAddrId: string): YarnClaimDoc => ({
    _id: asYarnClaimId(id),
    weaverId: asUserId(weaverId),
    weekKey,
    sendAddrId: asAddressId(sendAddrId),
    items: [{ yarnCode: asYarnCode("YRN-WHITE"), supplierSkuCode: "SUP-WHITE-01", qty: 4, unitWeightG: 50, unitCostFen: asFen(510) }],
    totalQty: 4,
    materialsCostFen: asFen(2040),
    shippingFeeFen: asFen(0),
    poolDebitFen: asFen(2040),
    status: "confirmed",
    version: 1,
    createdAt: weekTime,
  });

  const w1 = mkWeaver("usr_w_bp12c1_1", { weaverNo: "ZJ26841" });
  const w2 = mkWeaver("usr_w_bp12c1_2", { weaverNo: "ZJ26842" });
  const addr1 = mkAddr("addr_bp12c1_1", w1._id, "weaver_send", { contactName: "织女甲", detail: "西湖区1号" });
  const addr2 = mkAddr("addr_bp12c1_2", w2._id, "weaver_send", { contactName: "织女乙", detail: "滨江区2号" });
  const claimA = mkClaim("yclaim_usr_w_bp12c1_1_2026-W51", w1._id, addr1._id);
  const claimB = mkClaim("yclaim_usr_w_bp12c1_2_2026-W51", w2._id, addr2._id);
  await putMany(h.db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.USERS, w2],
    [COLLECTIONS.ADDRESSES, addr1],
    [COLLECTIONS.ADDRESSES, addr2],
    [COLLECTIONS.YARN_CLAIMS, claimA],
    [COLLECTIONS.YARN_CLAIMS, claimB],
  ]);

  // Interleave two concurrent exports so both read [claimA, claimB], then c1 wins claimA while c2 wins claimB.
  const callerStore = new AsyncLocalStorage<"c1" | "c2">();
  let findArrivals = 0;
  let openFindBarrier!: () => void;
  const findBarrier = new Promise<void>((r) => { openFindBarrier = r; });
  let markADone!: () => void;
  const aDone = new Promise<void>((r) => { markADone = r; });
  let markBDone!: () => void;
  const bDone = new Promise<void>((r) => { markBDone = r; });

  const raceDb: DbAdapter = {
    get: h.db.get.bind(h.db),
    find: h.db.find.bind(h.db),
    async findWhere(col, filter, refine, options) {
      const rows = await h.db.findWhere(col, filter, refine, options);
      if (col === COLLECTIONS.YARN_CLAIMS && callerStore.getStore()) {
        if (++findArrivals === 2) openFindBarrier();
        await findBarrier;
      }
      return rows;
    },
    insert: h.db.insert.bind(h.db),
    put: h.db.put.bind(h.db),
    async atomicUpdate(col, id, guard, mutate) {
      const caller = callerStore.getStore();
      if (col === COLLECTIONS.YARN_CLAIMS && caller === "c1" && String(id) === claimB._id) await bDone;
      if (col === COLLECTIONS.YARN_CLAIMS && caller === "c2" && String(id) === claimA._id) await aDone;
      const res = await h.db.atomicUpdate(col, id, guard, mutate);
      if (col === COLLECTIONS.YARN_CLAIMS && caller === "c1" && String(id) === claimA._id) markADone();
      if (col === COLLECTIONS.YARN_CLAIMS && caller === "c2" && String(id) === claimB._id) markBDone();
      return res;
    },
    remove: h.db.remove.bind(h.db),
    transaction: h.db.transaction.bind(h.db),
  };

  const [exp1, exp2] = await Promise.all([
    callerStore.run("c1", () => exportSupplierCsvAndMarkDispatched(raceDb, { weekKey, nowUtcMs: weekTime + 1000 })),
    callerStore.run("c2", () => exportSupplierCsvAndMarkDispatched(raceDb, { weekKey, nowUtcMs: weekTime + 1000 })),
  ]);

  assert.notEqual(exp1.exportBatchId, exp2.exportBatchId, "concurrent exports must never share the same exportBatchId");
  assert.equal(exp1.exportedClaimCount, 1);
  assert.equal(exp2.exportedClaimCount, 1);

  const redl1 = await redownloadSupplierYarnCsv(h.db, exp1.exportBatchId);
  const redl2 = await redownloadSupplierYarnCsv(h.db, exp2.exportBatchId);
  assert.equal(redl1.exportedClaimCount, 1);
  assert.equal(redl2.exportedClaimCount, 1);
  assert.equal(redl1.csvContent, exp1.csvContent);
  assert.equal(redl2.csvContent, exp2.csvContent);
  const combinedCsv = `${redl1.csvContent}\n${redl2.csvContent}`;
  assert.equal(combinedCsv.includes(claimA._id), true, "redownloaded manifests must preserve claimA");
  assert.equal(combinedCsv.includes(claimB._id), true, "redownloaded manifests must preserve claimB");

  // Second scenario: losing concurrent caller moves 0 claims and must clean up its empty reservation manifest.
  const w3 = mkWeaver("usr_w_bp12c1_3", { weaverNo: "ZJ26843" });
  const addr3 = mkAddr("addr_bp12c1_3", w3._id, "weaver_send", { contactName: "织女丙", detail: "拱墅区3号" });
  const nextWeekTime = weekTime + 7 * DAY_MS;
  const nextWeekKey = formatCstWeekKey(nextWeekTime);
  const claimC = { ...mkClaim("yclaim_usr_w_bp12c1_3_2026-W52", w3._id, addr3._id), weekKey: nextWeekKey, createdAt: nextWeekTime };
  await putMany(h.db, [
    [COLLECTIONS.USERS, w3],
    [COLLECTIONS.ADDRESSES, addr3],
    [COLLECTIONS.YARN_CLAIMS, claimC],
  ]);

  let find2Arrivals = 0;
  let openFind2!: () => void;
  const find2Barrier = new Promise<void>((r) => { openFind2 = r; });
  let markCDone!: () => void;
  const cDone = new Promise<void>((r) => { markCDone = r; });
  const emptyRaceDb: DbAdapter = {
    get: h.db.get.bind(h.db),
    find: h.db.find.bind(h.db),
    async findWhere(col, filter, refine, options) {
      const rows = await h.db.findWhere(col, filter, refine, options);
      if (col === COLLECTIONS.YARN_CLAIMS && callerStore.getStore()) {
        if (++find2Arrivals === 2) openFind2();
        await find2Barrier;
      }
      return rows;
    },
    insert: h.db.insert.bind(h.db),
    put: h.db.put.bind(h.db),
    async atomicUpdate(col, id, guard, mutate) {
      const caller = callerStore.getStore();
      if (col === COLLECTIONS.YARN_CLAIMS && caller === "c2" && String(id) === claimC._id) await cDone;
      const res = await h.db.atomicUpdate(col, id, guard, mutate);
      if (col === COLLECTIONS.YARN_CLAIMS && caller === "c1" && String(id) === claimC._id) markCDone();
      return res;
    },
    remove: h.db.remove.bind(h.db),
    transaction: h.db.transaction.bind(h.db),
  };

  const [winner, loser] = await Promise.all([
    callerStore.run("c1", () => exportSupplierCsvAndMarkDispatched(emptyRaceDb, { weekKey: nextWeekKey, nowUtcMs: nextWeekTime + 1000 })),
    callerStore.run("c2", () => exportSupplierCsvAndMarkDispatched(emptyRaceDb, { weekKey: nextWeekKey, nowUtcMs: nextWeekTime + 1000 })),
  ]);
  assert.notEqual(winner.exportBatchId, loser.exportBatchId);
  assert.equal(winner.exportedClaimCount, 1);
  assert.equal(loser.exportedClaimCount, 0);
  assert.equal(await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `yarnExport_${loser.exportBatchId}`), null);
  await assert.rejects(
    () => redownloadSupplierYarnCsv(h.db, loser.exportBatchId),
    (err: unknown) => Boolean(err && typeof err === "object" && "code" in err && (err as { code: string }).code === ERROR_CODES.NOT_FOUND),
  );
  const weekRedl = await redownloadSupplierYarnCsv(h.db, nextWeekKey);
  assert.equal(weekRedl.exportBatchId, winner.exportBatchId);
  assert.equal(weekRedl.exportedClaimCount, 1);
});

test("BP14-D2 (#215): empty yarn exports allocate collision-free exportBatchId without leaving empty manifests or overwriting prior batches", async () => {
  const weekTime = Date.UTC(2026, 11, 15, 2, 0, 0);
  const weekKey = formatCstWeekKey(weekTime);
  const h = createHarness({ now: weekTime });
  await seedCatalog(h.db, { now: weekTime });
  const w1 = mkWeaver("usr_w_bp14d2_1", { weaverNo: "ZJ26851" });
  const addr1 = mkAddr("addr_bp14d2_1", w1._id, "weaver_send", { contactName: "织女丁", detail: "西湖区9号" });
  const mkClaim = (id: string, sendAddrId: string): YarnClaimDoc => ({
    _id: asYarnClaimId(id), weaverId: w1._id, weekKey, sendAddrId: asAddressId(sendAddrId),
    items: [{ yarnCode: asYarnCode("YRN-WHITE"), supplierSkuCode: "SUP-WHITE-01", qty: 3, unitWeightG: 50, unitCostFen: asFen(510) }],
    totalQty: 3, materialsCostFen: asFen(1530), shippingFeeFen: asFen(0), poolDebitFen: asFen(1530),
    status: "confirmed", version: 1, createdAt: weekTime,
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ADDRESSES, addr1],
    [COLLECTIONS.YARN_CLAIMS, mkClaim("yclaim_bp14d2_prior", addr1._id)],
  ]);

  const prior = await exportSupplierCsvAndMarkDispatched(h.db, { weekKey, nowUtcMs: weekTime + 1000 });
  assert.equal(prior.exportedClaimCount, 1);

  // Branch 1: claims.length === 0 on the same day must not reuse prior.exportBatchId
  const emptyNoClaims = await exportSupplierCsvAndMarkDispatched(h.db, { weekKey, nowUtcMs: weekTime + 2000 });
  assert.notEqual(emptyNoClaims.exportBatchId, prior.exportBatchId);
  assert.equal(emptyNoClaims.exportedClaimCount, 0);
  assert.deepEqual(emptyNoClaims.skippedMissingAddressClaimIds, []);
  assert.equal(await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `yarnExport_${emptyNoClaims.exportBatchId}`), null);

  // Branch 2: claims.length > 0 but eligibleClaims.length === 0 (missing address)
  const missingAddrClaim = mkClaim("yclaim_bp14d2_missing_addr", "addr_bp14d2_nonexistent");
  await h.db.insert(COLLECTIONS.YARN_CLAIMS, missingAddrClaim);
  const emptyMissingAddr = await exportSupplierCsvAndMarkDispatched(h.db, { weekKey, nowUtcMs: weekTime + 3000 });
  assert.notEqual(emptyMissingAddr.exportBatchId, prior.exportBatchId);
  assert.equal(emptyMissingAddr.exportedClaimCount, 0);
  assert.deepEqual(emptyMissingAddr.skippedMissingAddressClaimIds, [missingAddrClaim._id]);
  assert.equal(await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `yarnExport_${emptyMissingAddr.exportBatchId}`), null);

  // Prior manifest and redownload stay untouched; empty IDs are not downloadable
  const priorRedl = await redownloadSupplierYarnCsv(h.db, prior.exportBatchId);
  assert.equal(priorRedl.csvContent, prior.csvContent);
  await assert.rejects(
    () => redownloadSupplierYarnCsv(h.db, emptyMissingAddr.exportBatchId),
    (err: unknown) => Boolean(err && typeof err === "object" && "code" in err && (err as { code: string }).code === ERROR_CODES.NOT_FOUND),
  );
});

test("BP14-D2: exportSupplierCsvAndMarkDispatched persists moved claimIds in finally on partial failure after in-flight transitions settle", async () => {
  const weekTime = Date.UTC(2026, 11, 16, 2, 0, 0);
  const weekKey = formatCstWeekKey(weekTime);
  const h = createHarness({ now: weekTime });
  await seedCatalog(h.db, { now: weekTime });
  const w1 = mkWeaver("usr_w_bp14d2_pf1", { weaverNo: "ZJ26861" });
  const w2 = mkWeaver("usr_w_bp14d2_pf2", { weaverNo: "ZJ26862" });
  const w3 = mkWeaver("usr_w_bp14d2_pf3", { weaverNo: "ZJ26863" });
  const addr1 = mkAddr("addr_bp14d2_pf1", w1._id, "weaver_send", { contactName: "甲", detail: "1号" });
  const addr2 = mkAddr("addr_bp14d2_pf2", w2._id, "weaver_send", { contactName: "乙", detail: "2号" });
  const addr3 = mkAddr("addr_bp14d2_pf3", w3._id, "weaver_send", { contactName: "丙", detail: "3号" });
  const mkClaim = (id: string, weaverId: string, sendAddrId: string): YarnClaimDoc => ({
    _id: asYarnClaimId(id), weaverId: asUserId(weaverId), weekKey, sendAddrId: asAddressId(sendAddrId),
    items: [{ yarnCode: asYarnCode("YRN-WHITE"), supplierSkuCode: "SUP-WHITE-01", qty: 3, unitWeightG: 50, unitCostFen: asFen(510) }],
    totalQty: 3, materialsCostFen: asFen(1530), shippingFeeFen: asFen(0), poolDebitFen: asFen(1530),
    status: "confirmed", version: 1, createdAt: weekTime,
  });
  const c1 = mkClaim("yclaim_bp14d2_pf_1", w1._id, addr1._id);
  const c2 = mkClaim("yclaim_bp14d2_pf_2", w2._id, addr2._id);
  const c3 = mkClaim("yclaim_bp14d2_pf_3", w3._id, addr3._id);
  await putMany(h.db, [
    [COLLECTIONS.USERS, w1], [COLLECTIONS.USERS, w2], [COLLECTIONS.USERS, w3],
    [COLLECTIONS.ADDRESSES, addr1], [COLLECTIONS.ADDRESSES, addr2], [COLLECTIONS.ADDRESSES, addr3],
    [COLLECTIONS.YARN_CLAIMS, c1], [COLLECTIONS.YARN_CLAIMS, c2], [COLLECTIONS.YARN_CLAIMS, c3],
  ]);

  let releaseC3!: () => void;
  const c3Gate = new Promise<void>((r) => { releaseC3 = r; });
  let c2Failed!: () => void;
  const waitC2Failed = new Promise<void>((r) => { c2Failed = r; });
  let reservedBatchId = "";
  const partialFailDb: DbAdapter = {
    get: h.db.get.bind(h.db),
    find: h.db.find.bind(h.db),
    findWhere: h.db.findWhere.bind(h.db),
    async insert(col, doc) {
      if (col === COLLECTIONS.CONFIG && String(doc._id).startsWith("yarnExport_")) {
        reservedBatchId = String(doc._id).slice("yarnExport_".length);
      }
      return h.db.insert(col, doc);
    },
    put: h.db.put.bind(h.db),
    async atomicUpdate(col, id, guard, mutate) {
      if (col === COLLECTIONS.YARN_CLAIMS && String(id) === c2._id) {
        c2Failed();
        setTimeout(releaseC3, 20);
        throw new Error("SIM_YARN_TRANSITION_BOOM");
      }
      if (col === COLLECTIONS.YARN_CLAIMS && String(id) === c3._id) {
        await waitC2Failed;
        await c3Gate;
      }
      return h.db.atomicUpdate(col, id, guard, mutate);
    },
    remove: h.db.remove.bind(h.db),
    transaction: h.db.transaction.bind(h.db),
  };

  await assert.rejects(
    () => exportSupplierCsvAndMarkDispatched(partialFailDb, { weekKey, nowUtcMs: weekTime + 1000 }),
    /SIM_YARN_TRANSITION_BOOM/,
  );
  assert.ok(reservedBatchId);
  const manifest = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `yarnExport_${reservedBatchId}`);
  const claimIds = (manifest?.value as { claimIds?: string[] } | undefined)?.claimIds ?? [];
  assert.deepEqual([...claimIds].sort(), [c1._id, c3._id].sort(), "manifest must record both c1 and in-flight c3 that moved before finally ran");
  const redl = await redownloadSupplierYarnCsv(h.db, reservedBatchId);
  assert.equal(redl.exportedClaimCount, 2);
  assert.equal((await h.db.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, c2._id))?.status, "confirmed");

  // Isolated harness for 0-moved failure cleanup and primary error preservation
  const h2 = createHarness({ now: weekTime });
  await seedCatalog(h2.db, { now: weekTime });
  const c4 = mkClaim("yclaim_bp14d2_pf_4", w2._id, addr2._id);
  await putMany(h2.db, [
    [COLLECTIONS.USERS, w2], [COLLECTIONS.ADDRESSES, addr2], [COLLECTIONS.YARN_CLAIMS, c4],
  ]);
  let zeroMovedBatchId = "";
  const zeroFailDb: DbAdapter = {
    get: h2.db.get.bind(h2.db),
    find: h2.db.find.bind(h2.db),
    findWhere: h2.db.findWhere.bind(h2.db),
    async insert(col, doc) {
      if (col === COLLECTIONS.CONFIG && String(doc._id).startsWith("yarnExport_")) {
        zeroMovedBatchId = String(doc._id).slice("yarnExport_".length);
      }
      return h2.db.insert(col, doc);
    },
    put: h2.db.put.bind(h2.db),
    async atomicUpdate(col, id, guard, mutate) {
      if (col === COLLECTIONS.YARN_CLAIMS && String(id) === c4._id) throw new Error("SIM_ZERO_MOVED_BOOM");
      return h2.db.atomicUpdate(col, id, guard, mutate);
    },
    remove: h2.db.remove.bind(h2.db),
    transaction: h2.db.transaction.bind(h2.db),
  };
  await assert.rejects(
    () => exportSupplierCsvAndMarkDispatched(zeroFailDb, { weekKey, nowUtcMs: weekTime + 2000 }),
    /SIM_ZERO_MOVED_BOOM/,
  );
  assert.ok(zeroMovedBatchId);
  assert.equal(await h2.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `yarnExport_${zeroMovedBatchId}`), null);

  // Primary error must not be masked if manifest cleanup in finally also throws
  const maskCheckDb: DbAdapter = {
    ...zeroFailDb,
    async remove() {
      throw new Error("SIM_FINALIZE_REMOVE_BOOM");
    },
  };
  await assert.rejects(
    () => exportSupplierCsvAndMarkDispatched(maskCheckDb, { weekKey, nowUtcMs: weekTime + 3000 }),
    /SIM_ZERO_MOVED_BOOM/,
  );
});

