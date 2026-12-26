import {
  ACTIVE_PRE_SHIP, AUTO_RESHIP_JD_NEAR_DEADLINE_MIN_WAIT_MS, AUTO_RESHIP_MAX_COUNT, AUTO_RESHIP_NEAR_DEADLINE_MIN_WAIT_MS,
  AUTO_RESHIP_OVERDUE_PICKUP_HOURS, COLLECTIONS, HOUR_MS, REGION_LABELS, URGENT_JD_RELAY_HORIZON_MS, AppError, ERROR_CODES, asPackageId,
  computeDesiredDoudianFlagColor, computeDoudianPickupSchedule, elapsedPickupHoursCst, hasUrgentDoudianRiskTag, isSyntheticChildOfParent,
  normalizeDoudianShopId, normalizeProvinceBase, projectDoubleBlindWeaverIdentity, toOutboundDoudianOrderId,
  type AddressDoc, type DoudianInternalFlagColor, type ExpectedSenderAddress, type ExternalOrderIndexDoc,
  type OrderFulfillmentCard, type OrderPackageDoc, type PackageId, type PhotoReviewDoc, type ShipmentDoc, type UserDoc, type UserId,
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../../kit/address.ts";
import { runBounded } from "../../kit/concurrency.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../../kit/db.ts";
import { shipmentId } from "../../kit/ids.ts";
import { addToMapSet, casPatchDoc, extractDouyinExternalOrderId, getExternalOrderIndices, hasActiveAftersaleFreeze, pushToMapList } from "../../kit/orderLifecycle.ts";
import {
  ensureCriticalAlertTicket, resolveDouyinExternalOrderIndices, safeTrimStr,
  type AutoReshipTaskItem, type DoudianDispatchGroup, type FlagSyncTaskItem,
  type MultiPackageRiskLevel, type UrgentCancelShipmentTaskItem,
} from "./shared.ts";

const isShipScheduled = (s?: ShipmentDoc): boolean => s?.status === "pickup_scheduled" || Boolean(s?.trackingNo);
const mapParentExternalIds = (extIds: readonly string[], idxMap: ReadonlyMap<string, ExternalOrderIndexDoc>): string[] =>
  extIds.map((extId) => {
    const clean = safeTrimStr(extId), parent = safeTrimStr(idxMap.get(clean)?.parentExternalOrderId);
    return parent ? toOutboundDoudianOrderId(parent) : clean ? toOutboundDoudianOrderId(clean) : "";
  });

export async function buildDoudianDispatchQueue(db: DbAdapter, params: { shopId?: string; nowUtcMs?: number; onlyEligibleNow?: boolean } = {}): Promise<DoudianDispatchGroup[]> {
  const now = params.nowUtcMs ?? Date.now(), targetShopId = params.shopId ? normalizeDoudianShopId(params.shopId) : undefined;
  const filtered = (await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", status: "ready_to_ship" }))
    .filter((p) => !hasActiveAftersaleFreeze(p) && !p.pendingRiskHoldReason && (!targetShopId || normalizeDoudianShopId(p.doudianShopId) === targetShopId));
  if (filtered.length === 0) return [];
  const weaverIds = [...new Set(filtered.map((p) => p.assignedWeaverId).filter((v): v is UserId => Boolean(v)))];
  const [weaverMap, shipMap, extIdxMap, weaverSendAddrs] = await Promise.all([
    getManyByIds<UserDoc>(db, COLLECTIONS.USERS, weaverIds),
    getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, filtered.map((p) => shipmentId(p._id))),
    getExternalOrderIndices(db, filtered.flatMap((p) => p.externalOrderIds), "fulfillment"),
    findWhereChunked<AddressDoc>(db, COLLECTIONS.ADDRESSES, "ownerUserId", weaverIds, { type: "weaver_send" }),
  ]);
  const addrsByWeaver = new Map<string, AddressDoc[]>();
  for (const a of weaverSendAddrs) pushToMapList(addrsByWeaver, a.ownerUserId, a);
  const byWeaver = new Map<string, OrderPackageDoc[]>();
  for (const pkg of filtered) pushToMapList(byWeaver, pkg.assignedWeaverId ?? "unassigned", pkg);
  const groups: DoudianDispatchGroup[] = [];
  for (const [weaverId, pkgs] of byWeaver.entries()) {
    const w = weaverMap.get(weaverId), allExtIds: string[] = [], unscheduledExtIds: string[] = [];
    const sendAddr = w ? await resolveDefaultWeaverSendAddress(db, w, addrsByWeaver.get(weaverId) ?? []) : null;
    const expectedSenderAddress: ExpectedSenderAddress | undefined = sendAddr
      ? { province: sendAddr.province, city: sendAddr.city, contactPhoneLast4: sendAddr.contactPhone.replace(/\D/g, "").slice(-4) }
      : undefined;
    const skuSignatures = new Set<string>(), citySkuMap = new Map<string, Set<string>>();
    let pickupScheduledCount = 0, unscheduledPackageCount = 0, deferredPackageCount = 0, preferJdUrgentRelay = false, earliestDeadlineAt: number | undefined;
    const pkgRows = pkgs.map((p) => {
      const s = shipMap.get(shipmentId(p._id)), isScheduled = isShipScheduled(s);
      const dynamicUrgentJd = Boolean(
        s?.preferJdUrgentRelay ||
        hasUrgentDoudianRiskTag(p.doudianRiskTags) ||
        (typeof p.promisedShipDeadlineAt === "number" && p.promisedShipDeadlineAt - now < URGENT_JD_RELAY_HORIZON_MS),
      );
      const liveSchedule = !isScheduled ? computeDoudianPickupSchedule({ nowUtcMs: now, promisedShipDeadlineAt: p.promisedShipDeadlineAt, doudianRiskTags: p.doudianRiskTags }) : undefined;
      const effectiveEligibleAt = !isScheduled && liveSchedule && liveSchedule.dispatchEligibleAt <= now
        ? Math.min(s?.dispatchEligibleAt ?? now, now)
        : s?.dispatchEligibleAt;
      const isDeferred = !isScheduled && !dynamicUrgentJd && typeof effectiveEligibleAt === "number" && effectiveEligibleAt > now;
      if (s?.status === "pickup_scheduled" && s.trackingNo) pickupScheduledCount++;
      if (isDeferred) deferredPackageCount++;
      if (!isScheduled && (!params.onlyEligibleNow || !isDeferred)) {
        unscheduledPackageCount++; unscheduledExtIds.push(...p.externalOrderIds);
        if (dynamicUrgentJd) preferJdUrgentRelay = true;
      }
      if (typeof p.promisedShipDeadlineAt === "number" && (earliestDeadlineAt === undefined || p.promisedShipDeadlineAt < earliestDeadlineAt)) earliestDeadlineAt = p.promisedShipDeadlineAt;
      allExtIds.push(...p.externalOrderIds);
      const parentExternalOrderIds = mapParentExternalIds(p.externalOrderIds, extIdxMap);
      const sig = p.itemsSnapshot.map((i) => `${i.skuCode}x${i.qty}`).join("+");
      if (!isScheduled) { skuSignatures.add(sig); addToMapSet(citySkuMap, `${p.buyerProvince}-${p.buyerCity}`, sig); }
      return {
        packageId: p._id, externalOrderIds: p.externalOrderIds, parentExternalOrderIds, bagQrCode: p.bagQrCode, skuSummary: sig, buyerCity: `${p.buyerProvince}${p.buyerCity}`,
        trackingNo: s?.trackingNo, shipmentStatus: s?.status, ...(effectiveEligibleAt !== undefined ? { dispatchEligibleAt: effectiveEligibleAt } : {}),
        ...(s?.expectedPickupText ? { expectedPickupText: s.expectedPickupText } : {}), ...(dynamicUrgentJd ? { preferJdUrgentRelay: true } : {}),
        ...(s?.excludedCarriers?.length ? { excludedCarriers: s.excludedCarriers } : {}), ...(s?.reshipRequestedAt ? { reshipRequestedAt: s.reshipRequestedAt } : {}),
        ...(p.promisedShipDeadlineAt ? { promisedShipDeadlineAt: p.promisedShipDeadlineAt } : {}), ...(p.buyerNote ? { buyerNote: p.buyerNote } : {}),
        ...(p.doudianRiskTags?.length ? { doudianRiskTags: p.doudianRiskTags } : {}), ...(s?.courierName ? { courierName: s.courierName } : {}), ...(s?.courierPhone ? { courierPhone: s.courierPhone } : {}),
      };
    });
    if (params.onlyEligibleNow && unscheduledPackageCount === 0) continue;
    const riskPackageCount = pkgs.filter((p) => !isShipScheduled(shipMap.get(shipmentId(p._id)))).length;
    const riskLevel: MultiPackageRiskLevel = riskPackageCount <= 1 ? "single" : [...citySkuMap.values()].some((set) => set.size > 1) ? "collision_high_risk" : skuSignatures.size > 1 ? "mixed_sku" : "same_sku";
    const syncState = w?.doudianAddrSyncState ?? "pending_sync", groupShopId = normalizeDoudianShopId(w?.doudianShopId ?? pkgs[0]?.doudianShopId);
    const blockedReason: DoudianDispatchGroup["blockedReason"] = syncState === "dirty_addr_changed" ? "dirty_addr_changed" : (syncState !== "synced" || !expectedSenderAddress) ? "not_synced" : undefined;
    groups.push({
      weaverId, weaverNo: w?.weaverNo ?? weaverId, doudianShopId: groupShopId,
      doudianAddressAlias: w?.doudianAddressAlias ?? `${groupShopId}-${w?.weaverNo ?? weaverId}-${w?.realName ?? "织女"}`,
      doudianAddrSyncState: syncState, ...(expectedSenderAddress ? { expectedSenderAddress } : {}),
      ...(blockedReason ? { blockedReason } : {}), ...(w?.blockedCarriers?.length ? { blockedCarriers: w.blockedCarriers } : {}),
      ...(preferJdUrgentRelay ? { preferJdUrgentRelay: true } : {}), ...(earliestDeadlineAt !== undefined ? { earliestDeadlineAt } : {}),
      packageCount: pkgs.length, pickupScheduledCount, unscheduledPackageCount, deferredPackageCount, riskLevel,
      commaOrderIds: allExtIds.join(","), unscheduledCommaOrderIds: unscheduledExtIds.join(","), packages: pkgRows,
    });
  }
  return groups.sort((a, b) => (a.earliestDeadlineAt ?? Number.MAX_SAFE_INTEGER) - (b.earliestDeadlineAt ?? Number.MAX_SAFE_INTEGER) || b.packageCount - a.packageCount || a.weaverNo.localeCompare(b.weaverNo));
}

export async function getDoudianCopilotStateSnapshot(db: DbAdapter, params: { shopId?: string; nowUtcMs?: number } = {}) {
  const now = params.nowUtcMs ?? Date.now(), targetShopId = params.shopId ? normalizeDoudianShopId(params.shopId) : undefined;
  const matchShop = (p: OrderPackageDoc) => !targetShopId || normalizeDoudianShopId(p.doudianShopId) === targetShopId;
  const [activePkgs, pickupScheduledShips, allReadyGroups] = await Promise.all([
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", status: { $in: ACTIVE_PRE_SHIP } }),
    db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { status: "pickup_scheduled" }),
    buildDoudianDispatchQueue(db, { shopId: targetShopId, nowUtcMs: now, onlyEligibleNow: false }),
  ]);
  const scopedActive = activePkgs.filter(matchShop);
  const shipMap = new Map<string, ShipmentDoc>(pickupScheduledShips.map((s) => [s._id, s]));
  const shipByPkgId = new Map<string, ShipmentDoc>();
  for (const s of pickupScheduledShips) if (s.packageId) shipByPkgId.set(s.packageId, s);
  const resolveShip = (pkgId: PackageId) => shipMap.get(shipmentId(pkgId)) ?? shipByPkgId.get(pkgId);
  const activePkgIdSet = new Set<string>(activePkgs.map((p) => p._id));
  const scheduledOtherPkgIds = pickupScheduledShips.map((s) => s.packageId).filter((id): id is PackageId => Boolean(id) && !activePkgIdSet.has(id));
  const scheduledOtherPkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, scheduledOtherPkgIds);
  const scopedCancelled = [...scheduledOtherPkgMap.values()].filter(
    (p) => p.channel === "douyin_online" && (p.status === "cancelled_full" || p.status === "cancelled_made") && matchShop(p),
  );
  const scopedManualHoldScheduled = [...scheduledOtherPkgMap.values()].filter(
    (p) => p.channel === "douyin_online" && p.status === "manual_hold" && matchShop(p),
  );
  const weaverMap = await getManyByIds<UserDoc>(db, COLLECTIONS.USERS, [...scopedActive, ...scopedManualHoldScheduled].map((p) => p.assignedWeaverId).filter((v): v is UserId => Boolean(v)));
  const knownActiveExternalOrderIds: string[] = [], pickupTrackingOrderIds: string[] = [];
  const autoReshipTasks: AutoReshipTaskItem[] = [], urgentCancelShipments: UrgentCancelShipmentTaskItem[] = [], flagSyncTasks: FlagSyncTaskItem[] = [];
  const autoReshipDirtyAlerts: Array<{ pkgId: PackageId; weaverId: UserId; syncState: string }> = [];
  const expectedAddrByWeaver = new Map(allReadyGroups.filter((g) => g.expectedSenderAddress).map((g) => [g.weaverId, g.expectedSenderAddress!]));
  const pushUrgentCancel = (pkg: OrderPackageDoc, trackingNo: string, manualHold: boolean) => {
    const confirmed = pkg.aftersaleState === "cancel_pickup_pending";
    const reason = confirmed
      ? (pkg.aftersaleNote || (manualHold ? "人工挂起包裹存在已确认退单，需取消未揽收寄件退预扣" : "买家已确认退单，需取消未揽收寄件退预扣"))
      : (manualHold ? "人工挂起包裹存在买家退单，需取消未揽收寄件退预扣" : "买家退单需取消未揽收寄件退预扣");
    urgentCancelShipments.push({ packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, trackingNo, reason });
  };
  const pushAutoReshipTask = (
    pkg: OrderPackageDoc, s: ShipmentDoc, w: UserDoc | undefined,
    opts: { cancelOnly?: boolean; preferJdUrgentRelay?: boolean; expectedSenderAddress?: ExpectedSenderAddress; reason: string },
  ) => {
    const wid = pkg.assignedWeaverId!;
    autoReshipTasks.push({
      packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, weaverId: wid, weaverNo: w?.weaverNo ?? wid,
      doudianAddressAlias: w?.doudianAddressAlias ?? s.doudianAddressAlias ?? wid,
      ...(opts.expectedSenderAddress ? { expectedSenderAddress: opts.expectedSenderAddress } : {}),
      trackingNo: s.trackingNo!, failedCarrierCode: s.carrierCode,
      excludedCarriers: [...new Set([...(s.excludedCarriers ?? []), ...(s.carrierCode ? [s.carrierCode] : [])])],
      blockedCarriers: w?.blockedCarriers ?? [], preferJdUrgentRelay: Boolean(opts.preferJdUrgentRelay),
      ...(opts.cancelOnly ? { cancelOnly: true } : {}), reason: opts.reason,
    });
  };
  const handleScheduledCancelOrDirty = (pkg: OrderPackageDoc, s: ShipmentDoc, manualHold: boolean): boolean => {
    pickupTrackingOrderIds.push(...pkg.externalOrderIds);
    if (pkg.aftersaleState === "cancel_pickup_pending" || Boolean(pkg.earlyRefundPendingAt)) {
      pushUrgentCancel(pkg, s.trackingNo!, manualHold);
      return true;
    }
    if (!hasActiveAftersaleFreeze(pkg) && pkg.assignedWeaverId) {
      const w = weaverMap.get(pkg.assignedWeaverId);
      if (w?.doudianAddrSyncState === "dirty_addr_changed") {
        autoReshipDirtyAlerts.push({ pkgId: pkg._id, weaverId: pkg.assignedWeaverId, syncState: w.doudianAddrSyncState });
        pushAutoReshipTask(pkg, s, w, {
          cancelOnly: true,
          reason: manualHold ? "人工挂起包裹所属织女抖店地址已变更，先自动取消旧址待揽收运单释放替换锁" : (s.reshipReason || "织女抖店地址已变更，先自动取消旧址待揽收运单以释放地址替换锁"),
        });
        return true;
      }
    }
    return false;
  };
  for (const pkg of scopedActive) {
    const s = pkg.status === "ready_to_ship" ? resolveShip(pkg._id) : undefined;
    const isScheduled = s?.status === "pickup_scheduled" && Boolean(s.trackingNo);
    if (!pkg.earlyRefundPendingAt && !isScheduled) knownActiveExternalOrderIds.push(...pkg.externalOrderIds);
    if (isScheduled && s?.trackingNo && !handleScheduledCancelOrDirty(pkg, s, false) && !(pkg.aftersaleState && pkg.aftersaleState !== "resolved") && pkg.assignedWeaverId && (s.autoReshipCount ?? 0) < AUTO_RESHIP_MAX_COUNT) {
      const w = weaverMap.get(pkg.assignedWeaverId);
      const scheduledAt = s.pickupScheduledAt ?? s.updatedAt, elapsedWait = Math.max(0, now - scheduledAt);
      const minNearDeadlineWait = s.carrierCode === "jd" ? AUTO_RESHIP_JD_NEAR_DEADLINE_MIN_WAIT_MS : AUTO_RESHIP_NEAR_DEADLINE_MIN_WAIT_MS;
      const overdue = elapsedPickupHoursCst(scheduledAt, now) >= AUTO_RESHIP_OVERDUE_PICKUP_HOURS;
      const hasPriorWaybill = (s.autoReshipCount ?? 0) > 0 || (s.voidedTrackingNos?.length ?? 0) > 0;
      const firstScheduledAt = hasPriorWaybill && typeof s.dispatchEligibleAt === "number" && Number.isFinite(s.dispatchEligibleAt) && s.dispatchEligibleAt < scheduledAt ? s.dispatchEligibleAt : scheduledAt;
      const pickupDeadlineAt = firstScheduledAt + 24 * HOUR_MS;
      const effectiveDeadlineAt = typeof pkg.promisedShipDeadlineAt === "number" && Number.isFinite(pkg.promisedShipDeadlineAt) ? Math.min(pkg.promisedShipDeadlineAt, pickupDeadlineAt) : pickupDeadlineAt;
      const nearDeadline = effectiveDeadlineAt - now <= 6 * HOUR_MS && elapsedWait >= minNearDeadlineWait;
      if (s.reshipRequestedAt || overdue || nearDeadline) {
        if (w?.doudianAddrSyncState !== "synced") autoReshipDirtyAlerts.push({ pkgId: pkg._id, weaverId: pkg.assignedWeaverId, syncState: w?.doudianAddrSyncState ?? "pending_sync" });
        else pushAutoReshipTask(pkg, s, w, { expectedSenderAddress: expectedAddrByWeaver.get(pkg.assignedWeaverId), preferJdUrgentRelay: Boolean(nearDeadline), reason: s.reshipReason || (nearDeadline ? "临近揽收超时红线自动换快递" : `超过 ${AUTO_RESHIP_OVERDUE_PICKUP_HOURS} 小时未揽收自动换快递`) });
      }
    }
    const desiredFlag = computeDesiredDoudianFlagColor(pkg);
    if (desiredFlag !== (pkg.syncedDoudianFlagColor ?? "none") && pkg.externalOrderIds.length > 0 && !isScheduled) flagSyncTasks.push({ packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, flagColor: desiredFlag });
  }
  for (const pkg of scopedCancelled) {
    const s = resolveShip(pkg._id);
    if (s?.status === "pickup_scheduled" && s.trackingNo) urgentCancelShipments.push({ packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, trackingNo: s.trackingNo, reason: "包裹已取消但抖店运单仍处于待揽收，需取消寄件退回预扣" });
  }
  for (const pkg of scopedManualHoldScheduled) {
    const s = resolveShip(pkg._id);
    if (s?.status === "pickup_scheduled" && s.trackingNo) handleScheduledCancelOrDirty(pkg, s, true);
  }
  if (autoReshipDirtyAlerts.length > 0) {
    await runBounded(autoReshipDirtyAlerts, 8, async (al) => {
      await ensureCriticalAlertTicket(db, {
        _id: `tkt_reship_addr_dirty_${al.pkgId}`, userId: al.weaverId, role: "weaver", type: "order_issue", relatedId: al.pkgId, nowUtcMs: now,
        content: `包裹 ${al.pkgId} 触发自动换快递，但承接织女（${al.weaverId}）的抖店退换货地址同步状态为 ${al.syncState}（非 synced），已拦截自动换发防寄回旧址，请先完成抖店地址同步后再换发`,
      });
    });
  }
  if (autoReshipTasks.length > 0) {
    const reshipIdxMap = await getExternalOrderIndices(db, autoReshipTasks.flatMap((t) => t.externalOrderIds), "fulfillment");
    for (const task of autoReshipTasks) task.parentExternalOrderIds = mapParentExternalIds(task.externalOrderIds, reshipIdxMap);
  }
  const readyDispatchGroups = allReadyGroups.map((g) => {
    const eligiblePkgs = g.packages.filter((p) => !(p.shipmentStatus === "pickup_scheduled" || Boolean(p.trackingNo)) && !(typeof p.dispatchEligibleAt === "number" && p.dispatchEligibleAt > now));
    return { ...g, unscheduledPackageCount: eligiblePkgs.length, unscheduledCommaOrderIds: [...new Set(eligiblePkgs.flatMap((p) => p.externalOrderIds))].join(","), packages: eligiblePkgs };
  }).filter((g) => g.unscheduledPackageCount > 0);
  return {
    knownActiveExternalOrderIds: [...new Set(knownActiveExternalOrderIds)], readyDispatchGroups,
    deferredDispatchCount: allReadyGroups.reduce((sum, g) => sum + (g.deferredPackageCount ?? 0), 0),
    autoReshipTasks, urgentCancelShipments, flagSyncTasks, pickupTrackingOrderIds: [...new Set(pickupTrackingOrderIds)],
  };
}

export async function recordSyncedDoudianFlags(db: DbAdapter, params: { items: ReadonlyArray<{ packageId: string; flagColor: DoudianInternalFlagColor }>; nowUtcMs?: number }): Promise<{ updatedCount: number }> {
  const now = params.nowUtcMs ?? Date.now();
  let updatedCount = 0;
  for (const it of params.items) {
    const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(it.packageId));
    if (pkg && pkg.syncedDoudianFlagColor !== it.flagColor && (await casPatchDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, { syncedDoudianFlagColor: it.flagColor }, now)).updated) updatedCount++;
  }
  return { updatedCount };
}

const SIGNED_PROOF = ({ w, t }: { w: string; t: string }) => `已签收完成${w}${t}，如有任何售后问题欢迎随时联系我们。`;
const CANCELLED_PROOF = () => "已按取消流程处理完成，如有疑问欢迎随时联系我们。";
const PLAIN_ORDER_PROOF_STATUSES: ReadonlySet<OrderPackageDoc["status"]> = new Set(["cancelled_full", "cancelled_made", "returned", "quality_refunded"]);
const PROOF_TEXT_BUILDERS: Record<OrderPackageDoc["status"], (ctx: { w: string; t: string }) => string> = {
  confirming: () => "已收到，目前正在核对订单信息并安排排期，很快会为您分配专属手艺人。",
  waiting_dispatch: () => "正在为您匹配档期合适的专属手艺人，派单后将第一时间投入手工钩织。",
  offered: ({ w }) => `已派发给手艺人确认档期${w}，确认后将立即开始手工钩织。`,
  making: ({ w }) => `已由专属手艺人投入手工钩织制作${w}，完成后将进入质检与封袋发货环节。`,
  photo_review: ({ w }) => `已钩织完成${w}，目前正在进行成品照片质检审核，审核通过后即安排封袋发出。`,
  awaiting_seal: ({ w }) => `已通过成品审核${w}，目前正在贴码封袋打包，即将预约快递发出。`,
  ready_to_ship: ({ w, t }) => `已完成钩织、质检并封袋就绪${w}${t}，正在安排快递上门揽收发出。`,
  shipped: ({ w, t }) => `已由手艺人发出${w}${t}，快递正在派送途中，请留意物流动态。`,
  signed: SIGNED_PROOF, settled_ready: SIGNED_PROOF, settled: SIGNED_PROOF,
  manual_hold: ({ w }) => `当前处于人工核查与排期协调中${w}，我们正在优先跟进，确认后立即推进履约。`,
  lost_compensated: ({ t }) => `${t}因物流异常已纳入平台兜底赔付处理，请留意退款或售后通知。`,
  cancelled_full: CANCELLED_PROOF, cancelled_made: CANCELLED_PROOF,
  returned: ({ t }) => `${t}已进入退货完成状态，相关售后款项请留意平台通知。`,
  quality_refunded: () => "已按品质售后退款处理完成，请留意平台退款通知。",
};

function buildOrderFulfillmentSafeProofText(input: {
  externalOrderId: string; packageStatus: OrderPackageDoc["status"]; skuSummary: string;
  weaverRegion?: string; weaverNo?: string; trackingNo?: string;
}): string {
  const itemPart = input.skuSummary ? `（${input.skuSummary}）` : "";
  const weaverLabel = [input.weaverRegion, input.weaverNo].filter(Boolean).join(" · ");
  const prefix = PLAIN_ORDER_PROOF_STATUSES.has(input.packageStatus) ? "订单" : "手工定制订单";
  const body = PROOF_TEXT_BUILDERS[input.packageStatus]({
    w: weaverLabel ? `，承接手艺人 ${weaverLabel}` : "",
    t: input.trackingNo ? `，运单号 ${input.trackingNo}` : "",
  });
  return `您好，您的${prefix} ${input.externalOrderId}${itemPart}${body}`;
}

export async function lookupDoudianOrderFulfillmentCard(db: DbAdapter, params: { externalOrderId: string }): Promise<OrderFulfillmentCard> {
  const extId = safeTrimStr(params.externalOrderId);
  if (!extId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "externalOrderId 不能为空");
  const resolved = await resolveDouyinExternalOrderIndices(db, [extId]);
  if (resolved.resaleIds.has(extId)) return { found: false, externalOrderId: extId, resaleDedup: true };
  const directAmbig = resolved.ambiguous.get(extId);
  if (directAmbig) return { found: false, externalOrderId: extId, ambiguousIndexReason: directAmbig.reason };
  const matches = resolved.byId.get(extId) ?? [];
  if (matches.length === 0) {
    const firstAmbig = resolved.ambiguous.values().next().value;
    return firstAmbig ? { found: false, externalOrderId: extId, ambiguousIndexReason: firstAmbig.reason } : { found: false, externalOrderId: extId };
  }
  const isDirect = matches.length === 1 && extractDouyinExternalOrderId(matches[0]!) === extId;
  const matchedBy: "direct" | "parent" = isDirect ? "direct" : "parent";
  let idx: ExternalOrderIndexDoc = matches[0]!;
  if (!isDirect) {
    const synthDocs = matches.filter((d) => isSyntheticChildOfParent(extractDouyinExternalOrderId(d), extId));
    const pool = synthDocs.length > 0 ? synthDocs : matches;
    if (pool.length === 1) {
      idx = pool[0]!;
    } else {
      const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, pool.map((d) => d.packageId));
      idx = pool.find((d) => {
        const p = pkgMap.get(d.packageId);
        return Boolean(p && !["confirming", "waiting_dispatch", "offered", "cancelled_full", "refunded", "quality_refunded", "returned"].includes(p.status));
      }) ?? pool[0]!;
    }
  }
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId);
  if (!pkg) return { found: false, externalOrderId: extId };
  const matchedExternalOrderId = extractDouyinExternalOrderId(idx);
  const [ship, weaver, reviews] = await Promise.all([
    db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
    pkg.assignedWeaverId ? db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId) : Promise.resolve(null),
    db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkg._id, scene: "shipment_qc" }),
  ]);
  reviews.sort((a, b) => b.createdAt - a.createdAt);
  const proj = projectDoubleBlindWeaverIdentity(weaver ?? undefined);
  let weaverRegion = proj.weaverProvince;
  if (!weaverRegion && weaver) {
    const sendAddr = await resolveDefaultWeaverSendAddress(db, weaver);
    weaverRegion = normalizeProvinceBase(sendAddr?.province ?? "") || (weaver.regionCode ? REGION_LABELS[weaver.regionCode] : undefined);
  }
  const skuSummary = pkg.itemsSnapshot.map((i) => `${i.skuName || i.skuCode} ×${i.qty}`).join(" / ");
  const safeProofText = buildOrderFulfillmentSafeProofText({ externalOrderId: extId, packageStatus: pkg.status, skuSummary, weaverRegion, weaverNo: weaver?.weaverNo, trackingNo: ship?.trackingNo });
  return {
    found: true, externalOrderId: extId, matchedExternalOrderId, matchedBy, packageId: pkg._id, packageStatus: pkg.status,
    weaverNo: weaver?.weaverNo, ...(weaverRegion ? { weaverRegion } : {}), safeProofText,
    startedMakingAt: pkg.acceptedAt, isMakingOrPast: !["confirming", "waiting_dispatch", "offered", "cancelled_full"].includes(pkg.status),
    skuSummary, bagQrCode: pkg.bagQrCode, trackingNo: ship?.trackingNo, carrierCode: ship?.carrierCode, shipmentStatus: ship?.status,
    pickedUpAt: ship?.pickedUpAt, signedAt: pkg.signedAt, sealedPhotoFileId: ship?.sealedPhotoFileId, qcPhotos: reviews[0]?.photoSlots, anomalyTypes: ship?.anomalyTypes,
  };
}

export async function batchLookupDoudianOrderFulfillmentCards(db: DbAdapter, params: { externalOrderIds: readonly string[] }) {
  const uniqueIds = [...new Set((params.externalOrderIds ?? []).map(safeTrimStr).filter(Boolean))].slice(0, 200);
  const cards: Record<string, Awaited<ReturnType<typeof lookupDoudianOrderFulfillmentCard>>> = {};
  await runBounded(uniqueIds, 20, async (externalOrderId) => { cards[externalOrderId] = await lookupDoudianOrderFulfillmentCard(db, { externalOrderId }); });
  return { cards };
}
