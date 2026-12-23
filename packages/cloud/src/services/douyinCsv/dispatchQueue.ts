import {
  ACTIVE_PRE_SHIP, AUTO_RESHIP_JD_NEAR_DEADLINE_MIN_WAIT_MS, AUTO_RESHIP_MAX_COUNT, AUTO_RESHIP_NEAR_DEADLINE_MIN_WAIT_MS,
  AUTO_RESHIP_OVERDUE_PICKUP_HOURS, COLLECTIONS, HOUR_MS, REGION_LABELS, URGENT_JD_RELAY_HORIZON_MS, AppError, ERROR_CODES, asPackageId,
  computeDesiredDoudianFlagColor, computeDoudianPickupSchedule, elapsedPickupHoursCst, hasUrgentDoudianRiskTag, isSyntheticChildOfParent,
  normalizeDoudianShopId, normalizeProvinceBase, projectDoubleBlindWeaverIdentity,
  type AddressDoc, type DoudianInternalFlagColor, type ExpectedSenderAddress, type ExternalOrderIndexDoc,
  type OrderFulfillmentCard, type OrderPackageDoc, type PackageId, type PhotoReviewDoc, type ShipmentDoc, type UserDoc, type UserId,
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../../kit/address.ts";
import { runBounded } from "../../kit/concurrency.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../../kit/db.ts";
import { externalOrderIndexId, shipmentId } from "../../kit/ids.ts";
import { addToMapSet, casPatchDoc, hasActiveAftersaleFreeze, pushToMapList } from "../../kit/orderLifecycle.ts";
import {
  ensureCriticalAlertTicket, safeTrimStr,
  type AutoReshipTaskItem, type DoudianDispatchGroup, type FlagSyncTaskItem,
  type MultiPackageRiskLevel, type UrgentCancelShipmentTaskItem,
} from "./shared.ts";

export async function buildDoudianDispatchQueue(db: DbAdapter, params: { shopId?: string; nowUtcMs?: number; onlyEligibleNow?: boolean } = {}): Promise<DoudianDispatchGroup[]> {
  const now = params.nowUtcMs ?? Date.now(), targetShopId = params.shopId ? normalizeDoudianShopId(params.shopId) : undefined;
  const filtered = (await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", status: "ready_to_ship" }))
    .filter((p) => !hasActiveAftersaleFreeze(p) && !p.pendingRiskHoldReason && (!targetShopId || normalizeDoudianShopId(p.doudianShopId) === targetShopId));
  if (filtered.length === 0) return [];
  const weaverIds = [...new Set(filtered.map((p) => p.assignedWeaverId).filter((v): v is UserId => Boolean(v)))];
  const allExtIdxKeys = [...new Set(filtered.flatMap((p) => p.externalOrderIds).map((id) => externalOrderIndexId("douyin_online", id)))];
  const [weaverMap, shipMap, extIdxMap, weaverSendAddrs] = await Promise.all([
    getManyByIds<UserDoc>(db, COLLECTIONS.USERS, weaverIds),
    getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, filtered.map((p) => shipmentId(p._id))),
    allExtIdxKeys.length > 0 ? getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, allExtIdxKeys) : Promise.resolve(new Map<string, ExternalOrderIndexDoc>()),
    weaverIds.length > 0 ? findWhereChunked<AddressDoc>(db, COLLECTIONS.ADDRESSES, "ownerUserId", weaverIds, { type: "weaver_send" }) : Promise.resolve([] as AddressDoc[]),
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
      const s = shipMap.get(shipmentId(p._id)), isScheduled = s?.status === "pickup_scheduled" || Boolean(s?.trackingNo);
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
      const parentExternalOrderIds = p.externalOrderIds.map((extId) => safeTrimStr(extIdxMap.get(externalOrderIndexId("douyin_online", extId))?.parentExternalOrderId) || extId);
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
    const riskPackageCount = pkgs.filter((p) => { const s = shipMap.get(shipmentId(p._id)); return !(s?.status === "pickup_scheduled" || Boolean(s?.trackingNo)); }).length;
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
  const activePkgIdSet = new Set<string>(activePkgs.map((p) => p._id));
  const scheduledOtherPkgIds = [...new Set(pickupScheduledShips.map((s) => s.packageId).filter((id): id is PackageId => Boolean(id) && !activePkgIdSet.has(id)))];
  const scheduledOtherPkgMap = scheduledOtherPkgIds.length > 0 ? await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, scheduledOtherPkgIds) : new Map<string, OrderPackageDoc>();
  const scopedCancelled = [...scheduledOtherPkgMap.values()].filter(
    (p) => p.channel === "douyin_online" && (p.status === "cancelled_full" || p.status === "cancelled_made") && matchShop(p),
  );
  const scopedManualHoldScheduled = [...scheduledOtherPkgMap.values()].filter(
    (p) => p.channel === "douyin_online" && p.status === "manual_hold" && matchShop(p),
  );
  const weaverIds = [...new Set([...scopedActive, ...scopedManualHoldScheduled].map((p) => p.assignedWeaverId).filter((v): v is UserId => Boolean(v)))];
  const weaverMap = weaverIds.length > 0 ? await getManyByIds<UserDoc>(db, COLLECTIONS.USERS, weaverIds) : new Map<string, UserDoc>();
  const knownActiveExternalOrderIds: string[] = [], pickupTrackingOrderIds: string[] = [];
  const autoReshipTasks: AutoReshipTaskItem[] = [], urgentCancelShipments: UrgentCancelShipmentTaskItem[] = [], flagSyncTasks: FlagSyncTaskItem[] = [];
  const autoReshipDirtyAlerts: Array<{ pkgId: PackageId; weaverId: UserId; syncState: string }> = [];
  const expectedAddrByWeaver = new Map(allReadyGroups.filter((g) => g.expectedSenderAddress).map((g) => [g.weaverId, g.expectedSenderAddress!]));
  for (const pkg of scopedActive) {
    const s = pkg.status === "ready_to_ship" ? (shipMap.get(shipmentId(pkg._id)) ?? shipByPkgId.get(pkg._id)) : undefined;
    const isScheduled = s?.status === "pickup_scheduled" && Boolean(s.trackingNo);
    if (!pkg.earlyRefundPendingAt && !isScheduled) knownActiveExternalOrderIds.push(...pkg.externalOrderIds);
    if (isScheduled && s?.trackingNo) {
      pickupTrackingOrderIds.push(...pkg.externalOrderIds);
      if (pkg.aftersaleState === "cancel_pickup_pending" || Boolean(pkg.earlyRefundPendingAt)) {
        urgentCancelShipments.push({ packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, trackingNo: s.trackingNo, reason: pkg.aftersaleState === "cancel_pickup_pending" ? (pkg.aftersaleNote || "买家已确认退单，需取消未揽收寄件退预扣") : "买家退单需取消未揽收寄件退预扣" });
      } else if (!(pkg.aftersaleState && pkg.aftersaleState !== "resolved") && pkg.assignedWeaverId) {
        const w = weaverMap.get(pkg.assignedWeaverId);
        if (w?.doudianAddrSyncState === "dirty_addr_changed") {
          autoReshipDirtyAlerts.push({ pkgId: pkg._id, weaverId: pkg.assignedWeaverId, syncState: w.doudianAddrSyncState });
          autoReshipTasks.push({
            packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, weaverId: pkg.assignedWeaverId, weaverNo: w.weaverNo ?? pkg.assignedWeaverId,
            doudianAddressAlias: w.doudianAddressAlias ?? s.doudianAddressAlias ?? pkg.assignedWeaverId, trackingNo: s.trackingNo, failedCarrierCode: s.carrierCode,
            excludedCarriers: [...new Set([...(s.excludedCarriers ?? []), ...(s.carrierCode ? [s.carrierCode] : [])])], blockedCarriers: w.blockedCarriers ?? [],
            preferJdUrgentRelay: false, cancelOnly: true, reason: s.reshipReason || "织女抖店地址已变更，先自动取消旧址待揽收运单以释放地址替换锁",
          });
        } else if ((s.autoReshipCount ?? 0) < AUTO_RESHIP_MAX_COUNT) {
          const scheduledAt = s.pickupScheduledAt ?? s.updatedAt;
          const elapsedWait = Math.max(0, now - scheduledAt);
          const minNearDeadlineWait = s.carrierCode === "jd" ? AUTO_RESHIP_JD_NEAR_DEADLINE_MIN_WAIT_MS : AUTO_RESHIP_NEAR_DEADLINE_MIN_WAIT_MS;
          const overdue = elapsedPickupHoursCst(scheduledAt, now) >= AUTO_RESHIP_OVERDUE_PICKUP_HOURS;
          const hasPriorWaybill = (s.autoReshipCount ?? 0) > 0 || (s.voidedTrackingNos?.length ?? 0) > 0;
          const firstScheduledAt =
            hasPriorWaybill && typeof s.dispatchEligibleAt === "number" && Number.isFinite(s.dispatchEligibleAt) && s.dispatchEligibleAt < scheduledAt
              ? s.dispatchEligibleAt
              : scheduledAt;
          const pickupDeadlineAt = firstScheduledAt + 24 * HOUR_MS;
          const effectiveDeadlineAt =
            typeof pkg.promisedShipDeadlineAt === "number" && Number.isFinite(pkg.promisedShipDeadlineAt)
              ? Math.min(pkg.promisedShipDeadlineAt, pickupDeadlineAt)
              : pickupDeadlineAt;
          const nearDeadline = effectiveDeadlineAt - now <= 6 * HOUR_MS && elapsedWait >= minNearDeadlineWait;
          if (s.reshipRequestedAt || overdue || nearDeadline) {
            if (w?.doudianAddrSyncState !== "synced") {
              autoReshipDirtyAlerts.push({ pkgId: pkg._id, weaverId: pkg.assignedWeaverId, syncState: w?.doudianAddrSyncState ?? "pending_sync" });
            } else {
              autoReshipTasks.push({
                packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, weaverId: pkg.assignedWeaverId, weaverNo: w?.weaverNo ?? pkg.assignedWeaverId,
                doudianAddressAlias: w?.doudianAddressAlias ?? s.doudianAddressAlias ?? pkg.assignedWeaverId,
                ...(expectedAddrByWeaver.get(pkg.assignedWeaverId) ? { expectedSenderAddress: expectedAddrByWeaver.get(pkg.assignedWeaverId) } : {}),
                trackingNo: s.trackingNo, failedCarrierCode: s.carrierCode,
                excludedCarriers: [...new Set([...(s.excludedCarriers ?? []), ...(s.carrierCode ? [s.carrierCode] : [])])], blockedCarriers: w?.blockedCarriers ?? [],
                preferJdUrgentRelay: Boolean(nearDeadline), reason: s.reshipReason || (nearDeadline ? "临近揽收超时红线自动换快递" : `超过 ${AUTO_RESHIP_OVERDUE_PICKUP_HOURS} 小时未揽收自动换快递`),
              });
            }
          }
        }
      }
    }
    const desiredFlag = computeDesiredDoudianFlagColor(pkg);
    if (desiredFlag !== (pkg.syncedDoudianFlagColor ?? "none") && pkg.externalOrderIds.length > 0 && !isScheduled) flagSyncTasks.push({ packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, flagColor: desiredFlag });
  }
  for (const pkg of scopedCancelled) {
    const s = shipMap.get(shipmentId(pkg._id)) ?? shipByPkgId.get(pkg._id);
    if (s?.status === "pickup_scheduled" && s.trackingNo) urgentCancelShipments.push({ packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, trackingNo: s.trackingNo, reason: "包裹已取消但抖店运单仍处于待揽收，需取消寄件退回预扣" });
  }
  for (const pkg of scopedManualHoldScheduled) {
    const s = shipMap.get(shipmentId(pkg._id)) ?? shipByPkgId.get(pkg._id);
    if (s?.status === "pickup_scheduled" && s.trackingNo) {
      pickupTrackingOrderIds.push(...pkg.externalOrderIds);
      if (pkg.aftersaleState === "cancel_pickup_pending" || Boolean(pkg.earlyRefundPendingAt)) {
        urgentCancelShipments.push({
          packageId: pkg._id,
          externalOrderIds: pkg.externalOrderIds,
          trackingNo: s.trackingNo,
          reason: pkg.aftersaleState === "cancel_pickup_pending"
            ? (pkg.aftersaleNote || "人工挂起包裹存在已确认退单，需取消未揽收寄件退预扣")
            : "人工挂起包裹存在买家退单，需取消未揽收寄件退预扣",
        });
      } else if (!(pkg.aftersaleState && pkg.aftersaleState !== "resolved") && pkg.assignedWeaverId) {
        const w = weaverMap.get(pkg.assignedWeaverId);
        if (w?.doudianAddrSyncState === "dirty_addr_changed") {
          autoReshipDirtyAlerts.push({ pkgId: pkg._id, weaverId: pkg.assignedWeaverId, syncState: w.doudianAddrSyncState });
          autoReshipTasks.push({
            packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, weaverId: pkg.assignedWeaverId, weaverNo: w.weaverNo ?? pkg.assignedWeaverId,
            doudianAddressAlias: w.doudianAddressAlias ?? s.doudianAddressAlias ?? pkg.assignedWeaverId, trackingNo: s.trackingNo, failedCarrierCode: s.carrierCode,
            excludedCarriers: [...new Set([...(s.excludedCarriers ?? []), ...(s.carrierCode ? [s.carrierCode] : [])])], blockedCarriers: w.blockedCarriers ?? [],
            preferJdUrgentRelay: false, cancelOnly: true, reason: "人工挂起包裹所属织女抖店地址已变更，先自动取消旧址待揽收运单释放替换锁",
          });
        }
      }
    }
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
    const reshipExtKeys = [...new Set(autoReshipTasks.flatMap((t) => t.externalOrderIds).map((id) => externalOrderIndexId("douyin_online", id)))];
    const reshipIdxMap = reshipExtKeys.length > 0 ? await getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, reshipExtKeys) : new Map<string, ExternalOrderIndexDoc>();
    for (const task of autoReshipTasks) {
      task.parentExternalOrderIds = task.externalOrderIds.map((extId) => safeTrimStr(reshipIdxMap.get(externalOrderIndexId("douyin_online", extId))?.parentExternalOrderId) || extId);
    }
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

function buildOrderFulfillmentSafeProofText(input: {
  externalOrderId: string;
  packageStatus: OrderPackageDoc["status"];
  skuSummary: string;
  weaverRegion?: string;
  weaverNo?: string;
  trackingNo?: string;
}): string {
  const itemPart = input.skuSummary ? `（${input.skuSummary}）` : "";
  const weaverLabel = [input.weaverRegion, input.weaverNo].filter(Boolean).join(" · ");
  const weaverPart = weaverLabel ? `，承接手艺人 ${weaverLabel}` : "";
  const trackPart = input.trackingNo ? `，运单号 ${input.trackingNo}` : "";
  switch (input.packageStatus) {
    case "confirming":
      return `您好，您的手工定制订单 ${input.externalOrderId}${itemPart}已收到，目前正在核对订单信息并安排排期，很快会为您分配专属手艺人。`;
    case "waiting_dispatch":
      return `您好，您的手工定制订单 ${input.externalOrderId}${itemPart}正在为您匹配档期合适的专属手艺人，派单后将第一时间投入手工钩织。`;
    case "offered":
      return `您好，您的手工定制订单 ${input.externalOrderId}${itemPart}已派发给手艺人确认档期${weaverPart}，确认后将立即开始手工钩织。`;
    case "making":
      return `您好，您的手工定制订单 ${input.externalOrderId}${itemPart}已由专属手艺人投入手工钩织制作${weaverPart}，完成后将进入质检与封袋发货环节。`;
    case "photo_review":
      return `您好，您的手工定制订单 ${input.externalOrderId}${itemPart}已钩织完成${weaverPart}，目前正在进行成品照片质检审核，审核通过后即安排封袋发出。`;
    case "awaiting_seal":
      return `您好，您的手工定制订单 ${input.externalOrderId}${itemPart}已通过成品审核${weaverPart}，目前正在贴码封袋打包，即将预约快递发出。`;
    case "ready_to_ship":
      return `您好，您的手工定制订单 ${input.externalOrderId}${itemPart}已完成钩织、质检并封袋就绪${weaverPart}${trackPart}，正在安排快递上门揽收发出。`;
    case "shipped":
      return `您好，您的手工定制订单 ${input.externalOrderId}${itemPart}已由手艺人发出${weaverPart}${trackPart}，快递正在派送途中，请留意物流动态。`;
    case "signed":
    case "settled_ready":
    case "settled":
      return `您好，您的手工定制订单 ${input.externalOrderId}${itemPart}已签收完成${weaverPart}${trackPart}，如有任何售后问题欢迎随时联系我们。`;
    case "manual_hold":
      return `您好，您的手工定制订单 ${input.externalOrderId}${itemPart}当前处于人工核查与排期协调中${weaverPart}，我们正在优先跟进，确认后立即推进履约。`;
    case "lost_compensated":
      return `您好，您的手工定制订单 ${input.externalOrderId}${itemPart}${trackPart}因物流异常已纳入平台兜底赔付处理，请留意退款或售后通知。`;
    case "cancelled_full":
    case "cancelled_made":
      return `您好，您的订单 ${input.externalOrderId}${itemPart}已按取消流程处理完成，如有疑问欢迎随时联系我们。`;
    case "returned":
      return `您好，您的订单 ${input.externalOrderId}${itemPart}${trackPart}已进入退货完成状态，相关售后款项请留意平台通知。`;
    case "quality_refunded":
      return `您好，您的订单 ${input.externalOrderId}${itemPart}已按品质售后退款处理完成，请留意平台退款通知。`;
    default: {
      const _exhaustive: never = input.packageStatus;
      return _exhaustive;
    }
  }
}

export async function lookupDoudianOrderFulfillmentCard(db: DbAdapter, params: { externalOrderId: string }): Promise<OrderFulfillmentCard> {
  const extId = safeTrimStr(params.externalOrderId);
  if (!extId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "externalOrderId 不能为空");
  const directIdx = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extId));
  let idx: ExternalOrderIndexDoc | null = directIdx;
  let matchedBy: "direct" | "parent" = "direct";
  if (!idx) {
    const byParent = await db.findWhere<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { parentExternalOrderId: extId });
    if (byParent.length > 0) {
      matchedBy = "parent";
      const synthDocs = byParent.filter((d) => isSyntheticChildOfParent(d._id.replace(/^douyin_online:/, ""), extId));
      const pool = synthDocs.length > 0 ? synthDocs : byParent;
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
  }
  const pkg = idx ? await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId) : null;
  if (!pkg || !idx) return { found: false, externalOrderId: extId };
  const matchedExternalOrderId = idx._id.replace(/^douyin_online:/, "");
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
  const safeProofText = buildOrderFulfillmentSafeProofText({
    externalOrderId: extId,
    packageStatus: pkg.status,
    skuSummary,
    weaverRegion,
    weaverNo: weaver?.weaverNo,
    trackingNo: ship?.trackingNo,
  });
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
