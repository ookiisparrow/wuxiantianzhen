import {
  AUTO_RESHIP_MAX_COUNT, COLLECTIONS, DAY_MS, HOUR_MS, OPEN_AFTERSALE_STATES, OPEN_SETTLEMENT_BATCH_STATUSES,
  PICKUP_SCHEDULED_NEAR_DEADLINE_MS, PICKUP_SCHEDULED_RESHIP_GRACE_MS, STATE_WATCH_RULES,
  checkManualHoldOverdue, getStateWatchRule, isNeedsAdminReviewOverdue, isSettlementBatchOverdue, resolveNeedsAdminSinceMs,
  type OrderPackageDoc, type OrderPackageStatus, type PhotoReviewDoc, type RefundDoc, type SettlementBatchDoc, type ShipmentDoc, type SystemConfigDoc,
} from "@wxtz/shared";
import { ensureAlertTicketForOpenReview, ensureIdempotentAlertTicket } from "./alerts.ts";
import { runBounded } from "./concurrency.ts";
import { getManyByIds, type DbAdapter } from "./db.ts";

const SWEEP_CONCURRENCY = 8;
const FINAL_NON_AFTERSALE_PACKAGE_STATUSES: ReadonlySet<OrderPackageStatus> = new Set([
  "settled",
  "returned",
  "quality_refunded",
]);
const POST_PICKUP_OR_FINAL_PACKAGE_STATUSES: ReadonlySet<OrderPackageStatus> = new Set([
  "shipped",
  "signed",
  "settled_ready",
  "settled",
  "returned",
  "quality_refunded",
  "lost_compensated",
]);
const NON_AUTO_RESHIP_MODES: ReadonlySet<string> = new Set(["confirm_once", "assist_fill", "manual"]);

export interface StateWatchSweepResult {
  staleAftersaleAlerted: number;
  staleManualHoldAlerted: number;
  staleShippedAlerted: number;
  overduePickupAlerted: number;
  staleSettlementBatchAlerted: number;
  staleNeedsAdminQcAlerted: number;
  staleReadyToShipAlerted: number;
  staleSettledReadyAlerted: number;
  staleLostCompensatedAlerted: number;
  staleSignedRefundAlerted: number;
  totalAlerted: number;
}

function readHeartbeatAutopilotMode(hbDoc: SystemConfigDoc | null): string | undefined {
  if (!hbDoc) return undefined;
  const val = hbDoc.value && typeof hbDoc.value === "object" && !Array.isArray(hbDoc.value)
    ? hbDoc.value
    : (hbDoc as Record<string, unknown>);
  return typeof val.autopilotMode === "string" ? val.autopilotMode.trim() : undefined;
}

export async function sweepStaleStates(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
): Promise<StateWatchSweepResult> {
  const [
    aftersalePkgs,
    manualHoldPkgs,
    shippedPkgs,
    readyToShipPkgs,
    settledReadyPkgs,
    lostCompensatedPkgs,
    signedPkgs,
    openRefunds,
    pickupScheduledShips,
    openSettlementBatches,
    needsAdminReviews,
    workstationHbDoc,
  ] = await Promise.all([
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { aftersaleState: { $in: OPEN_AFTERSALE_STATES } }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "manual_hold" }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "shipped" }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "ready_to_ship" }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "settled_ready" }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "lost_compensated" }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "signed" }),
    db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { status: { $in: ["pending_review", "refunding"] } }),
    db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { status: "pickup_scheduled" }),
    db.findWhere<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, { status: { $in: OPEN_SETTLEMENT_BATCH_STATUSES } }),
    db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "needs_admin" }),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat"),
  ]);

  const pickupPkgIds = pickupScheduledShips.map((s) => s.packageId).filter(Boolean);
  const pickupPkgMap = pickupPkgIds.length > 0
    ? await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, pickupPkgIds)
    : new Map<string, OrderPackageDoc>();

  let staleAftersaleAlerted = 0;
  let staleManualHoldAlerted = 0;
  let staleShippedAlerted = 0;
  let overduePickupAlerted = 0;
  let staleSettlementBatchAlerted = 0;
  let staleNeedsAdminQcAlerted = 0;
  let staleReadyToShipAlerted = 0;
  let staleSettledReadyAlerted = 0;
  let staleLostCompensatedAlerted = 0;
  let staleSignedRefundAlerted = 0;

  const agedAftersaleTargets: Array<{ pkg: OrderPackageDoc; state: NonNullable<OrderPackageDoc["aftersaleState"]>; slaMs: number; ageHours: number; severity: "warn" | "critical" }> = [];
  for (const pkg of aftersalePkgs) {
    if (!pkg.aftersaleState || pkg.aftersaleState === "resolved" || FINAL_NON_AFTERSALE_PACKAGE_STATUSES.has(pkg.status)) continue;
    const rule = getStateWatchRule(COLLECTIONS.ORDER_PACKAGES, pkg.aftersaleState, "aftersaleState");
    if (!rule || typeof rule.slaMs !== "number") continue;
    const sinceAt = pkg.aftersaleRequestedAt ?? pkg.updatedAt;
    const ageMs = Math.max(0, nowUtcMs - sinceAt);
    if (ageMs >= rule.slaMs) {
      agedAftersaleTargets.push({
        pkg,
        state: pkg.aftersaleState,
        slaMs: rule.slaMs,
        ageHours: Number((ageMs / HOUR_MS).toFixed(1)),
        severity: rule.alertSeverity,
      });
    }
  }
  await runBounded(agedAftersaleTargets, SWEEP_CONCURRENCY, async (item) => {
    const createdOrReopened = await ensureIdempotentAlertTicket(db, {
      _id: `tkt_watch_aftersale_${item.state}_${item.pkg._id}`,
      userId: item.pkg.assignedWeaverId ?? "admin",
      role: "weaver",
      type: "after_sale",
      relatedId: item.pkg._id,
      nowUtcMs,
      alertSeverity: item.severity,
      reopenOnlyAfterMs: nowUtcMs - item.slaMs,
      content: `包裹 ${item.pkg._id}（当前状态 ${item.pkg.status}）滞留售后冻结态 ${item.state} 已达 ${item.ageHours} 小时（超 SLA ${Math.round(item.slaMs / HOUR_MS)} 小时），请管理员尽快核实并处置`,
    });
    if (createdOrReopened) staleAftersaleAlerted++;
  });

  const manualHoldRule = STATE_WATCH_RULES["orderPackages:status:manual_hold"];
  const manualHoldSlaMs = manualHoldRule.slaMs!;
  const overdueManualHolds: Array<{ pkg: OrderPackageDoc; aged: boolean; nearDue: boolean; ageHours: number }> = [];
  for (const pkg of manualHoldPkgs) {
    const check = checkManualHoldOverdue(pkg, nowUtcMs);
    if (check.overdue) {
      overdueManualHolds.push({
        pkg,
        aged: check.aged,
        nearDue: check.nearDue,
        ageHours: Number((check.ageMs / HOUR_MS).toFixed(1)),
      });
    }
  }
  await runBounded(overdueManualHolds, SWEEP_CONCURRENCY, async (item) => {
    const reasons: string[] = [];
    if (item.aged) reasons.push(`挂起已满 ${item.ageHours} 小时`);
    if (item.nearDue) reasons.push("距承诺发货/履约截止不足 24 小时或已逾期");
    const createdOrReopened = await ensureIdempotentAlertTicket(db, {
      _id: `tkt_watch_manual_hold_${item.pkg._id}`,
      userId: item.pkg.assignedWeaverId ?? "admin",
      role: "weaver",
      type: manualHoldRule.ticketType,
      relatedId: item.pkg._id,
      nowUtcMs,
      alertSeverity: manualHoldRule.alertSeverity,
      reopenOnlyAfterMs: nowUtcMs - (item.nearDue ? 6 * HOUR_MS : manualHoldSlaMs),
      content: `人工挂起包裹 ${item.pkg._id} 超时告警（${reasons.join("；")}），请管理员及时放行、改派或售后收口`,
    });
    if (createdOrReopened) staleManualHoldAlerted++;
  });

  const shippedRule = STATE_WATCH_RULES["orderPackages:status:shipped"];
  const shippedSlaMs = shippedRule.slaMs!;
  const staleShipped: Array<{ pkg: OrderPackageDoc; ageDays: number }> = [];
  for (const pkg of shippedPkgs) {
    const shippedAt = pkg.shippedAt ?? pkg.updatedAt;
    const ageMs = Math.max(0, nowUtcMs - shippedAt);
    if (ageMs >= shippedSlaMs) {
      staleShipped.push({ pkg, ageDays: Number((ageMs / DAY_MS).toFixed(1)) });
    }
  }
  await runBounded(staleShipped, SWEEP_CONCURRENCY, async (item) => {
    const createdOrReopened = await ensureIdempotentAlertTicket(db, {
      _id: `tkt_watch_shipped_${item.pkg._id}`,
      userId: item.pkg.assignedWeaverId ?? "admin",
      role: "weaver",
      type: shippedRule.ticketType,
      relatedId: item.pkg._id,
      nowUtcMs,
      alertSeverity: shippedRule.alertSeverity,
      reopenOnlyAfterMs: nowUtcMs - 3 * DAY_MS,
      content: `在途包裹 ${item.pkg._id}（渠道 ${item.pkg.channel}）发出已达 ${item.ageDays} 天仍未签收（超 ${Math.round(shippedSlaMs / DAY_MS)} 天红线，系统不自动确认收货），请核查物流轨迹、异常件或引导确认签收`,
    });
    if (createdOrReopened) staleShippedAlerted++;
  });

  const pickupRule = STATE_WATCH_RULES["shipments:status:pickup_scheduled"];
  const pickupSlaMs = pickupRule.slaMs!;
  const autopilotMode = readHeartbeatAutopilotMode(workstationHbDoc);
  const isConfirmOnceMode = autopilotMode !== undefined && NON_AUTO_RESHIP_MODES.has(autopilotMode);
  const overduePickups: Array<{ ship: ShipmentDoc; pkg?: OrderPackageDoc; elapsedHours: number; reasonLabel: string }> = [];
  for (const ship of pickupScheduledShips) {
    const pkg = pickupPkgMap.get(ship.packageId);
    if (pkg && POST_PICKUP_OR_FINAL_PACKAGE_STATUSES.has(pkg.status)) continue;
    const scheduledAt = ship.pickupScheduledAt ?? ship.updatedAt;
    const elapsedWait = Math.max(0, nowUtcMs - scheduledAt);
    if (elapsedWait < pickupSlaMs) continue;

    const reshipExhausted = (ship.autoReshipCount ?? 0) >= AUTO_RESHIP_MAX_COUNT;
    const isMpKuaidi100 = ship.fulfillMode === "kuaidi100_pickup" || pkg?.channel === "mp_wechat";
    const isGeneralOverdueNoReship = elapsedWait >= pickupSlaMs + PICKUP_SCHEDULED_RESHIP_GRACE_MS;
    const isNearDeadline =
      typeof pkg?.promisedShipDeadlineAt === "number" &&
      Number.isFinite(pkg.promisedShipDeadlineAt) &&
      pkg.promisedShipDeadlineAt - nowUtcMs <= PICKUP_SCHEDULED_NEAR_DEADLINE_MS;
    const isOrphanCancelled = pkg?.status === "cancelled_full" || pkg?.status === "cancelled_made";

    if (reshipExhausted || isMpKuaidi100 || isConfirmOnceMode || isGeneralOverdueNoReship || isNearDeadline || isOrphanCancelled) {
      const reasons: string[] = [];
      if (isOrphanCancelled) reasons.push("包裹已取消但预约单未撤件");
      if (reshipExhausted) reasons.push(`自动换快递次数已耗尽（autoReshipCount=${ship.autoReshipCount ?? 0}）`);
      if (isMpKuaidi100) reasons.push("小程序快递100上门取件超时未揽收");
      if (isConfirmOnceMode) reasons.push(`工作站处于人工确认模式（${autopilotMode}）未自动换快递`);
      if (isNearDeadline) reasons.push("临近承诺发货红线");
      if (reasons.length === 0) reasons.push("超期未触发自动换快递");
      overduePickups.push({
        ship,
        pkg,
        elapsedHours: Number((elapsedWait / HOUR_MS).toFixed(1)),
        reasonLabel: reasons.join("；"),
      });
    }
  }
  await runBounded(overduePickups, SWEEP_CONCURRENCY, async (item) => {
    const createdOrReopened = await ensureIdempotentAlertTicket(db, {
      _id: `tkt_watch_pickup_overdue_${item.ship.packageId}`,
      userId: item.pkg?.assignedWeaverId ?? "admin",
      role: "weaver",
      type: pickupRule.ticketType,
      relatedId: item.ship.packageId,
      nowUtcMs,
      alertSeverity: pickupRule.alertSeverity,
      reopenOnlyAfterMs: nowUtcMs - pickupSlaMs,
      content: `预约取件运单 ${item.ship._id}（包裹 ${item.ship.packageId}，单号 ${item.ship.trackingNo ?? "待回填"}，承运商 ${item.ship.carrierCode ?? item.ship.fulfillMode}）已等待 ${item.elapsedHours} 小时未揽收（${item.reasonLabel}），请立即人工介入换快递或催揽`,
    });
    if (createdOrReopened) overduePickupAlerted++;
  });

  const staleBatches: Array<{ batch: SettlementBatchDoc; ageHours: number; slaMs: number; severity: "warn" | "critical" }> = [];
  for (const batch of openSettlementBatches) {
    if (!isSettlementBatchOverdue(batch, nowUtcMs)) continue;
    const rule = getStateWatchRule(COLLECTIONS.SETTLEMENT_BATCHES, batch.status);
    if (!rule || typeof rule.slaMs !== "number") continue;
    const sinceAt = batch.status === "confirming" ? (batch.confirmingAt ?? batch.createdAt) : batch.createdAt;
    staleBatches.push({
      batch,
      ageHours: Number((Math.max(0, nowUtcMs - sinceAt) / HOUR_MS).toFixed(1)),
      slaMs: rule.slaMs,
      severity: rule.alertSeverity,
    });
  }
  await runBounded(staleBatches, SWEEP_CONCURRENCY, async (item) => {
    const createdOrReopened = await ensureIdempotentAlertTicket(db, {
      _id: `tkt_watch_settlement_${item.batch._id}`,
      userId: "admin",
      role: "weaver",
      type: "order_issue",
      relatedId: item.batch._id,
      nowUtcMs,
      alertSeverity: item.severity,
      reopenOnlyAfterMs: nowUtcMs - item.slaMs,
      content: `结款批次 ${item.batch._id}（状态 ${item.batch.status}）已滞留 ${item.ageHours} 小时未完成确认打款或作废，当前正锁死后续全部结款批次，请管理员立即收口`,
    });
    if (createdOrReopened) staleSettlementBatchAlerted++;
  });

  const needsAdminRule = STATE_WATCH_RULES["photoReviews:status:needs_admin"];
  const needsAdminSlaMs = needsAdminRule.slaMs!;
  const staleNeedsAdmin: Array<{ rev: PhotoReviewDoc; ageHours: number }> = [];
  for (const rev of needsAdminReviews) {
    if (!isNeedsAdminReviewOverdue(rev, nowUtcMs)) continue;
    const sinceAt = resolveNeedsAdminSinceMs(rev);
    staleNeedsAdmin.push({ rev, ageHours: Number((Math.max(0, nowUtcMs - sinceAt) / HOUR_MS).toFixed(1)) });
  }
  await runBounded(staleNeedsAdmin, SWEEP_CONCURRENCY, async (item) => {
    const createdOrReopened = await ensureAlertTicketForOpenReview(db, {
      reviewId: item.rev._id,
      allowedStatuses: ["needs_admin"],
      _id: `tkt_watch_qc_needs_admin_${item.rev._id}`,
      userId: item.rev.weaverId || "admin",
      role: "weaver",
      type: needsAdminRule.ticketType,
      relatedId: item.rev.targetId,
      nowUtcMs,
      alertSeverity: needsAdminRule.alertSeverity,
      reopenOnlyAfterMs: nowUtcMs - needsAdminSlaMs,
      content: `管理员仲裁审照单 ${item.rev._id}（目标 ${item.rev.targetId}，场景 ${item.rev.scene}）滞留 needs_admin 已达 ${item.ageHours} 小时（超 ${Math.round(needsAdminSlaMs / HOUR_MS)} 小时 SLA），请尽快仲裁放行或驳回`,
    });
    if (createdOrReopened) staleNeedsAdminQcAlerted++;
  });

  const readyRule = STATE_WATCH_RULES["orderPackages:status:ready_to_ship"];
  const readySlaMs = readyRule.slaMs!;
  const pickupByPkgId = new Set(pickupScheduledShips.map((s) => s.packageId));
  await runBounded(readyToShipPkgs.filter((p) => !pickupByPkgId.has(p._id) && nowUtcMs - p.updatedAt >= readySlaMs), SWEEP_CONCURRENCY, async (pkg) => {
    const ageHours = Number(((nowUtcMs - pkg.updatedAt) / HOUR_MS).toFixed(1));
    if (await ensureIdempotentAlertTicket(db, {
      _id: `tkt_watch_ready_to_ship_${pkg._id}`, userId: pkg.assignedWeaverId ?? "admin", role: "weaver", type: readyRule.ticketType, relatedId: pkg._id,
      nowUtcMs, alertSeverity: readyRule.alertSeverity, reopenOnlyAfterMs: nowUtcMs - readySlaMs,
      content: `待发包裹 ${pkg._id}（渠道 ${pkg.channel}）滞留 ready_to_ship 已达 ${ageHours} 小时未发件，请核查是否卡单或未约件`,
    })) staleReadyToShipAlerted++;
  });

  const settledReadyRule = STATE_WATCH_RULES["orderPackages:status:settled_ready"];
  const settledReadySlaMs = settledReadyRule.slaMs!;
  await runBounded(settledReadyPkgs.filter((p) => nowUtcMs - p.updatedAt >= settledReadySlaMs), SWEEP_CONCURRENCY, async (pkg) => {
    const ageDays = Number(((nowUtcMs - pkg.updatedAt) / DAY_MS).toFixed(1));
    if (await ensureIdempotentAlertTicket(db, {
      _id: `tkt_watch_settled_ready_${pkg._id}`, userId: pkg.assignedWeaverId ?? "admin", role: "weaver", type: settledReadyRule.ticketType, relatedId: pkg._id,
      nowUtcMs, alertSeverity: settledReadyRule.alertSeverity, reopenOnlyAfterMs: nowUtcMs - 3 * DAY_MS,
      content: `待结款包裹 ${pkg._id} 已滞留 settled_ready 达 ${ageDays} 天未入批次打款，请管理员核查结款批次`,
    })) staleSettledReadyAlerted++;
  });

  const lostCompRule = STATE_WATCH_RULES["orderPackages:status:lost_compensated"];
  const lostCompSlaMs = lostCompRule.slaMs!;
  await runBounded(lostCompensatedPkgs.filter((p) => nowUtcMs - p.updatedAt >= lostCompSlaMs), SWEEP_CONCURRENCY, async (pkg) => {
    const ageDays = Number(((nowUtcMs - pkg.updatedAt) / DAY_MS).toFixed(1));
    if (await ensureIdempotentAlertTicket(db, {
      _id: `tkt_watch_stale_lost_compensated_${pkg._id}`, userId: pkg.assignedWeaverId ?? "admin", role: "weaver", type: lostCompRule.ticketType, relatedId: pkg._id,
      nowUtcMs, alertSeverity: lostCompRule.alertSeverity, reopenOnlyAfterMs: nowUtcMs - 3 * DAY_MS,
      content: `[stale_lost_compensated] 丢件先赔包裹 ${pkg._id} 已滞留 lost_compensated 达 ${ageDays} 天未入批次打款（超 ${Math.round(lostCompSlaMs / DAY_MS)} 天红线），请管理员核查结款批次`,
    })) staleLostCompensatedAlerted++;
  });

  const signedRule = STATE_WATCH_RULES["orderPackages:status:signed"];
  const signedSlaMs = signedRule.slaMs!;
  const openRefundPkgSet = new Set(openRefunds.map((r) => r.packageId));
  await runBounded(signedPkgs.filter((p) => openRefundPkgSet.has(p._id) && nowUtcMs - (p.signedAt ?? p.updatedAt) >= signedSlaMs), SWEEP_CONCURRENCY, async (pkg) => {
    const ageDays = Number(((nowUtcMs - (pkg.signedAt ?? pkg.updatedAt)) / DAY_MS).toFixed(1));
    if (await ensureIdempotentAlertTicket(db, {
      _id: `tkt_watch_signed_refund_${pkg._id}`, userId: pkg.assignedWeaverId ?? "admin", role: "weaver", type: signedRule.ticketType, relatedId: pkg._id,
      nowUtcMs, alertSeverity: signedRule.alertSeverity, reopenOnlyAfterMs: nowUtcMs - 3 * DAY_MS,
      content: `已签收包裹 ${pkg._id} 因挂起未完结退款单滞留 signed 已达 ${ageDays} 天无法结算，请尽快处理退款仲裁`,
    })) staleSignedRefundAlerted++;
  });

  return {
    staleAftersaleAlerted,
    staleManualHoldAlerted,
    staleShippedAlerted,
    overduePickupAlerted,
    staleSettlementBatchAlerted,
    staleNeedsAdminQcAlerted,
    staleReadyToShipAlerted,
    staleSettledReadyAlerted,
    staleLostCompensatedAlerted,
    staleSignedRefundAlerted,
    totalAlerted:
      staleAftersaleAlerted +
      staleManualHoldAlerted +
      staleShippedAlerted +
      overduePickupAlerted +
      staleSettlementBatchAlerted +
      staleNeedsAdminQcAlerted +
      staleReadyToShipAlerted +
      staleSettledReadyAlerted +
      staleLostCompensatedAlerted +
      staleSignedRefundAlerted,
  };
}
