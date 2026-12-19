import assert from "node:assert/strict";
import test from "node:test";
import {
  COLLECTIONS, DAY_MS, HOUR_MS, MINUTE_MS, asTicketId,
  type OrderPackageDoc, type RefundDoc, type SystemConfigDoc,
} from "@wxtz/shared";
import { ensureIdempotentAlertTicket, type AlertTicketDoc } from "../kit/alerts.ts";
import { sweepStaleStates } from "../kit/stateWatch.ts";
import { sweepSettleEligiblePackages } from "../services/fulfillment.ts";
import { T0, createHarness, mkPkg, mkRefund, mkShipment, mkWeaver, putMany, seedCatalog } from "./_helpers.ts";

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
