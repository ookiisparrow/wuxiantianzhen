import { asPackageId, asUserId } from "@wxtz/shared";
import type {
  DoudianAddressTodoItem, DoudianDispatchGroupItem, DouyinCommitResultView, ExpectedSenderAddress,
  OrderFulfillmentCard, OrderPackageDoc, PackageItemSnapshot, RefundDoc, ShipmentDoc,
} from "@wxtz/shared";
import { resolveDispatchWindow } from "../../kit/config.ts";
import {
  optionalBoolean, optionalEnum, optionalInt, optionalPositiveInt, optionalString,
  optionalStringArray, requireArray, requireEnum, requirePlainObject, requireString,
} from "../../kit/parse.ts";
import * as adminConsole from "../../services/adminConsoleService.ts";
import * as mall from "../../services/buyerMall.ts";
import * as dispatch from "../../services/dispatch.ts";
import * as douyin from "../../services/douyinCsv.ts";
import * as governance from "../../services/governance.ts";
import type { AdminTokenPayload } from "../adminJwt.ts";
import { mapObjects, pickList, pickNumRecord, pickObjRecord, pickOrNull, pickScalars, pickStrArr } from "../projection.ts";
import { auditedAdmin, requireAdminSession } from "./guards.ts";
import { defineRoutes, type RouteContext } from "./types.ts";

type RC = RouteContext;
type P = Record<string, unknown>;
export const reqS = <T extends object, K extends keyof T & string>(p: T, k: K, max = 80) => requireString(p[k], k, max);
export const optS = <T extends object, K extends keyof T & string>(p: T, k: K, max = 64) => optionalString(p[k], k, max);
export const optB = <T extends object, K extends keyof T & string>(p: T, k: K) => optionalBoolean(p[k], k);
export const optI = <T extends object, K extends keyof T & string>(p: T, k: K) => optionalInt(p[k], k);
export const optPI = <T extends object, K extends keyof T & string>(p: T, k: K) => optionalPositiveInt(p[k], k);
export const optE = <T extends object, K extends keyof T & string, E extends string>(p: T, k: K, vals: readonly E[]) => optionalEnum(p[k], k, vals);
export const adminRead = <R, Pay = P>(fn: (rc: RC, p: Pay) => Promise<R>) =>
  async (rc: RC, p: Pay): Promise<R> => { await requireAdminSession(rc.ctx, rc.now); return fn(rc, p); };
export const auditedCall = <R, Pay = P>(action: string, run: (rc: RC, p: Pay, adm: AdminTokenPayload) => Promise<R>, summary: (res: R, p: Pay) => string, targetId?: (res: R, p: Pay) => string | undefined) =>
  auditedAdmin<R, Pay>(action, async (rc, p, adm) => { const res = await run(rc, p, adm); return { data: res, ...(targetId ? { targetId: targetId(res, p) } : {}), summary: summary(res, p) }; });

const PKG_SCALAR_SPEC = "_id channel legalEntityId doudianShopId poolTarget buyerUserId buyerProvince buyerCity preferredWeaverId totalMin status preHoldStatus pendingRiskHoldReason assignedWeaverId queueSeq isReadyStockReuse reservedStockDocId attemptCount lastManualResetAttempt reviewMode bagQrCode passportClaimedByUserId passportClaimedAt dispatchableAt promisedShipDeadlineAt buyerNote regionProtectUntilAt earlyRefundPendingAt pendingStockQcAt aftersaleState aftersaleRequestedAt aftersaleReturnTrackingNo aftersaleInterceptFeeFen aftersaleNote syncedDoudianFlagColor acceptedAt lastProgressAt stallPromptedAt dueAt shippedAt signedAt settleEligibleAt settledBatchId weaverStatCountedAt version updatedAt";
const SHIPMENT_SCALAR_SPEC = "_id packageId fulfillMode hubId pickupWindow sealedPhotoFileId doudianAddressAlias senderAddrId receiverAddrId kuaidi100TaskId kuaidi100OrderId pickupCode carrierCode trackingNo courierName courierPhone stationPhone expectedPickupText dispatchEligibleAt preferJdUrgentRelay reshipRequestedAt reshipReason autoReshipCount doudianFlagColor pickupScheduledAt pickedUpAt labelVerifiedAt shippingCostFen selfShipReimbFen insuredFeeFen pickupRetryCount pickupAmbiguousRetryCount pickupSchedulingLockAt reconciledWaybillNetFen shipFeeLedgerSeq shipFeeLedgerNetFen wxShippingUploadedAt wxShippingSyncStatus wxShippingLastError wxShippingRetryCount status version updatedAt";
const REFUND_SCALAR_SPEC = "_id orderId packageId channel trigger autoApproved amountFen wxRefundId weaverCraftPolicy restockQcPassed status operatorId reason returnStationStatus returnAdvanceFen returnBalanceFen resaleOrderId resalePriceFen resoldAt courierClaimStatus courierClaimedFen courierClaimRefNo courierClaimUpdatedAt version createdAt completedAt";
const ADDR_TODO_DETAIL_SPEC = "contactName contactPhone province city district detail";

const projectAftersaleMap = (src: Record<string, "pending_review" | "confirmed"> | undefined): Record<string, "pending_review" | "confirmed"> => {
  const out: Record<string, "pending_review" | "confirmed"> = {};
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (k !== "__proto__" && k !== "constructor" && k !== "prototype" && (v === "pending_review" || v === "confirmed")) out[k] = v;
  }
  return out;
};
const projectPkgItem = (it: PackageItemSnapshot): PackageItemSnapshot => {
  const customSpec = pickOrNull(it.customSpec, "text yarnCode customCraftBonusFen");
  return {
    ...pickScalars(it, "skuCode skuName qty standardMin materialCostFen craftFeeFen yarnPoolAccrualFen weaverShipShareFen saleType"),
    yarnBomSnapshot: pickList(it.yarnBomSnapshot, "yarnCode consumedG"),
    ...(customSpec ? { customSpec } : {}),
  };
};
export const projectAdminPackage = (pkg: OrderPackageDoc): OrderPackageDoc => ({
  ...pickScalars(pkg, PKG_SCALAR_SPEC),
  orderIds: pickStrArr(pkg.orderIds),
  externalOrderIds: pickStrArr(pkg.externalOrderIds),
  itemsSnapshot: mapObjects(pkg.itemsSnapshot, projectPkgItem),
  ...(pkg.doudianRiskTags !== undefined ? { doudianRiskTags: pickStrArr(pkg.doudianRiskTags) } : {}),
  ...(pkg.aftersaleOrderIds !== undefined ? { aftersaleOrderIds: pickStrArr(pkg.aftersaleOrderIds) } : {}),
  ...(pkg.confirmedRefundOrderIds !== undefined ? { confirmedRefundOrderIds: pickStrArr(pkg.confirmedRefundOrderIds) } : {}),
  ...(pkg.pendingAftersaleOrderIds !== undefined ? { pendingAftersaleOrderIds: pickStrArr(pkg.pendingAftersaleOrderIds) } : {}),
  ...(pkg.orderAftersaleMap !== undefined ? { orderAftersaleMap: projectAftersaleMap(pkg.orderAftersaleMap) } : {}),
});
const projectAdminShipment = (s: ShipmentDoc): ShipmentDoc => ({
  ...pickScalars(s, SHIPMENT_SCALAR_SPEC, true),
  ...(s.excludedCarriers !== undefined ? { excludedCarriers: pickStrArr(s.excludedCarriers) } : {}),
  ...(s.anomalyTypes !== undefined ? { anomalyTypes: pickStrArr(s.anomalyTypes) } : {}),
  ...(s.reconciledBillKeys !== undefined ? { reconciledBillKeys: pickStrArr(s.reconciledBillKeys) } : {}),
  ...(s.voidedTrackingNos !== undefined ? { voidedTrackingNos: pickStrArr(s.voidedTrackingNos) } : {}),
  ...(s.reconciledBillAmountsByKey !== undefined ? { reconciledBillAmountsByKey: pickNumRecord(s.reconciledBillAmountsByKey) } : {}),
});
export const projectAdminRefund = (r: RefundDoc): RefundDoc => pickScalars(r, REFUND_SCALAR_SPEC);
const projectExpectedSender = (a: ExpectedSenderAddress | undefined) => pickOrNull(a, "province city district detail contactPhoneLast4");
export const projectDoudianDispatchGroup = (g: DoudianDispatchGroupItem): DoudianDispatchGroupItem => {
  const expectedSenderAddress = projectExpectedSender(g.expectedSenderAddress);
  return {
    ...pickScalars(g, "weaverId weaverNo doudianShopId doudianAddressAlias doudianAddrSyncState blockedReason preferJdUrgentRelay earliestDeadlineAt packageCount pickupScheduledCount unscheduledPackageCount deferredPackageCount riskLevel commaOrderIds unscheduledCommaOrderIds"),
    ...(g.blockedCarriers !== undefined ? { blockedCarriers: pickStrArr(g.blockedCarriers) } : {}),
    ...(expectedSenderAddress ? { expectedSenderAddress } : {}),
    packages: mapObjects(g.packages, (p) => ({
      ...pickScalars(p, "packageId bagQrCode skuSummary buyerCity trackingNo shipmentStatus dispatchEligibleAt expectedPickupText preferJdUrgentRelay promisedShipDeadlineAt buyerNote"),
      externalOrderIds: pickStrArr(p.externalOrderIds),
      ...(p.parentExternalOrderIds !== undefined ? { parentExternalOrderIds: pickStrArr(p.parentExternalOrderIds) } : {}),
      ...(p.excludedCarriers !== undefined ? { excludedCarriers: pickStrArr(p.excludedCarriers) } : {}),
      ...(p.doudianRiskTags !== undefined ? { doudianRiskTags: pickStrArr(p.doudianRiskTags) } : {}),
    })),
  };
};
export const projectDoudianAddressTodo = (t: DoudianAddressTodoItem): DoudianAddressTodoItem => {
  const address = pickOrNull(t.address, ADDR_TODO_DETAIL_SPEC);
  return { ...pickScalars(t, "userId weaverNo doudianShopId doudianAddressAlias doudianAddrSyncState smartFillLine"), ...(address ? { address } : {}) };
};
const projectDouyinCommit = (r: DouyinCommitResultView): DouyinCommitResultView => ({
  ...pickScalars(r, "createdPackages mergedOrders cancelledPreMake cancelledInMake earlyRefundChoiceQueued heldForRiskReview pendingReviewHeld autoUnfrozenCount pickupScheduledUpdated shippedUpdated signedUpdated"),
  cancelPickupPendingPackageIds: pickStrArr(r.cancelPickupPendingPackageIds),
  inTransitInterceptPackageIds: pickStrArr(r.inTransitInterceptPackageIds),
  signedReturnPendingPackageIds: pickStrArr(r.signedReturnPendingPackageIds),
  needsAdminRefundExternalIds: pickStrArr(r.needsAdminRefundExternalIds),
  ...(r.skippedOrderErrors !== undefined ? { skippedOrderErrors: pickList(r.skippedOrderErrors, "externalOrderId parentExternalOrderId reason") } : {}),
});
const projectFulfillmentCard = (c: OrderFulfillmentCard): OrderFulfillmentCard => {
  const qcPhotos = c.qcPhotos && typeof c.qcPhotos === "object" && !Array.isArray(c.qcPhotos)
    ? pickScalars(c.qcPhotos, "frontOnScaleCard sidePlumpness", true)
    : undefined;
  return {
    ...pickScalars(c, "found externalOrderId matchedExternalOrderId matchedBy resaleDedup ambiguousIndexReason packageId packageStatus weaverNo weaverRegion safeProofText startedMakingAt isMakingOrPast skuSummary bagQrCode trackingNo carrierCode shipmentStatus pickedUpAt signedAt sealedPhotoFileId", true),
    ...(qcPhotos && Object.keys(qcPhotos).length ? { qcPhotos } : {}),
    ...(c.anomalyTypes !== undefined ? { anomalyTypes: pickStrArr(c.anomalyTypes) } : {}),
  };
};

export const adminDispatchRoutes = defineRoutes({
  "admin.previewDouyinCsv": adminRead(async ({ ctx }, p) => {
    const res = await douyin.previewDouyinImport(ctx.db, adminConsole.parseDouyinCsvImportArgs(p));
    return { ...pickScalars(res, "valid newOrderCount mergedIntoExistingPkgCount refundSignalsCount logisticsUpdatesCount"), blockingErrors: pickStrArr(res.blockingErrors) };
  }),
  "admin.commitDouyinCsv": auditedAdmin("commitDouyinCsv", async ({ ctx, now }, p) => {
    const autoDispatchNow = optB(p, "autoDispatchNow") ?? false, skipCoolingOff = optB(p, "skipCoolingOff") ?? false, explicitDispatchableAt = optI(p, "dispatchableAtMs"), saleMode = optE(p, "saleMode", ["presale", "spot"] as const) ?? "presale";
    const prep = await adminConsole.prepareCommitDouyinCsvContext(ctx.db, { now, skipCoolingOff, explicitDispatchableAt, saleMode, fallbackLegalEntityId: ctx.legalEntityId, autoDispatchNow });
    const closedRefundExternalIds = p.closedRefundExternalIds !== undefined ? optionalStringArray(p.closedRefundExternalIds, "closedRefundExternalIds", 500, 64) : undefined, closedRefundEntries = adminConsole.parseClosedRefundEntries(p.closedRefundEntries), maxSingleCustomerMin = optPI(p, "maxSingleCustomerMin");
    const res = await douyin.commitDouyinImport(ctx.db, {
      ...adminConsole.parseDouyinCsvImportArgs(p), ...(closedRefundExternalIds?.length ? { closedRefundExternalIds } : {}), ...(closedRefundEntries?.length ? { closedRefundEntries } : {}),
      ...(maxSingleCustomerMin !== undefined ? { maxSingleCustomerMin } : {}), legalEntityId: prep.legalEntityId, doudianShopId: optS(p, "doudianShopId", 32),
      dispatchableAtMs: prep.dispatchableAtMs, ...(prep.spotDispatchableAtMs !== undefined ? { spotDispatchableAtMs: prep.spotDispatchableAtMs } : {}),
      enableEarlyMakeRefundChoice: optB(p, "enableEarlyMakeRefundChoice") ?? false, nowUtcMs: now,
    });
    const dispatchTick = prep.dispatchTickCfg ? await dispatch.dispatchPoolTick(ctx.db, { nowUtcMs: now, ...prep.dispatchTickCfg }) : null;
    return { data: { ...projectDouyinCommit(res), ...(dispatchTick ? { autoDispatchedCount: dispatchTick.dispatchedCount } : {}) }, summary: `导入抖店新包裹 ${res.createdPackages}，合并 ${res.mergedOrders}，拦退单 ${res.cancelledPreMake}${dispatchTick ? `，即时派单 ${dispatchTick.dispatchedCount}` : ""}` };
  }),
  "admin.listDoudianDispatchQueue": adminRead(async ({ ctx, now }, p) => {
    const shopId = optS(p, "doudianShopId", 32), onlyEligibleNow = optB(p, "onlyEligibleNow") ?? false;
    const raw = await adminConsole.listDoudianDispatchQueueWithTodos(ctx.db, { ...(shopId ? { shopId } : {}), loadGroups: () => douyin.buildDoudianDispatchQueue(ctx.db, { shopId, nowUtcMs: now, onlyEligibleNow }) });
    const groups = mapObjects(raw.groups, projectDoudianDispatchGroup), addressTodos = mapObjects(raw.addressTodos, projectDoudianAddressTodo);
    return { groups, addressTodos };
  }),
  "admin.getCopilotStateSnapshot": adminRead(async ({ ctx, now }, p) => {
    const shopId = optS(p, "doudianShopId", 32);
    const snap = await adminConsole.buildCopilotStateSnapshotWithTodos(ctx.db, { ...(shopId ? { shopId } : {}), loadSnapshot: () => douyin.getDoudianCopilotStateSnapshot(ctx.db, { shopId, nowUtcMs: now }) });
    return {
      knownActiveExternalOrderIds: pickStrArr(snap.knownActiveExternalOrderIds),
      readyDispatchGroups: mapObjects(snap.readyDispatchGroups, projectDoudianDispatchGroup),
      deferredDispatchCount: snap.deferredDispatchCount,
      autoReshipTasks: mapObjects(snap.autoReshipTasks, (t) => {
        const expectedSenderAddress = projectExpectedSender(t.expectedSenderAddress);
        return {
          ...pickScalars(t, "packageId weaverId weaverNo doudianAddressAlias trackingNo failedCarrierCode preferJdUrgentRelay cancelOnly reason"),
          externalOrderIds: pickStrArr(t.externalOrderIds),
          ...(t.parentExternalOrderIds !== undefined ? { parentExternalOrderIds: pickStrArr(t.parentExternalOrderIds) } : {}),
          ...(expectedSenderAddress ? { expectedSenderAddress } : {}),
          excludedCarriers: pickStrArr(t.excludedCarriers),
          blockedCarriers: pickStrArr(t.blockedCarriers),
        };
      }),
      urgentCancelShipments: mapObjects(snap.urgentCancelShipments, (u) => ({ ...pickScalars(u, "packageId trackingNo reason"), externalOrderIds: pickStrArr(u.externalOrderIds) })),
      flagSyncTasks: mapObjects(snap.flagSyncTasks, (f) => ({ ...pickScalars(f, "packageId flagColor"), externalOrderIds: pickStrArr(f.externalOrderIds) })),
      pickupTrackingOrderIds: pickStrArr(snap.pickupTrackingOrderIds),
      addressTodos: mapObjects(snap.addressTodos, projectDoudianAddressTodo),
      addressDeletionTodos: mapObjects(snap.addressDeletionTodos, (t) => pickScalars(t, "userId weaverNo doudianShopId doudianAddressAlias doudianAddrSyncState")),
      doudianSettings: pickScalars(snap.doudianSettings, "driver shipPolicy presaleCoolMin spotCoolMin"),
    };
  }),
  "admin.recordAutoReship": auditedAdmin("recordAutoReship", async ({ ctx, now }, p) => {
    const res = await douyin.recordAutoReshipOutcome(ctx.db, { packageId: asPackageId(reqS(p, "packageId", 80)), failedCarrierCode: optS(p, "failedCarrierCode", 32), newTrackingNo: reqS(p, "newTrackingNo", 64), newCarrierCode: optS(p, "newCarrierCode", 32), courierName: optS(p, "courierName", 40), courierPhone: optS(p, "courierPhone", 32), stationPhone: optS(p, "stationPhone", 32), nowUtcMs: now });
    return { data: { shipment: projectAdminShipment(res.shipment), ...pickScalars(res, "carrierAutoBlocked") }, targetId: res.shipment._id, summary: `自动换快递重约成功 ${res.shipment.packageId} -> ${res.shipment.carrierCode ?? ""} ${res.shipment.trackingNo ?? ""}${res.carrierAutoBlocked ? `（已自动拉黑 ${res.carrierAutoBlocked}）` : ""}` };
  }),
  "admin.recordAutoReshipCancelOnly": auditedAdmin("recordAutoReshipCancelOnly", async ({ ctx, now }, p) => {
    const res = await douyin.recordAutoReshipCancelOnly(ctx.db, { packageId: asPackageId(reqS(p, "packageId", 80)), failedCarrierCode: optS(p, "failedCarrierCode", 32), expectedTrackingNo: optS(p, "expectedTrackingNo", 64), reason: optS(p, "reason", 300), nowUtcMs: now });
    return { data: { shipment: projectAdminShipment(res.shipment), ...pickScalars(res, "carrierAutoBlocked") }, targetId: res.shipment._id, summary: `自动换快递已撤旧单并回退待发 ${res.shipment.packageId}${res.carrierAutoBlocked ? `（已自动拉黑 ${res.carrierAutoBlocked}）` : ""}` };
  }),
  "admin.recordSyncedDoudianFlags": auditedAdmin("recordSyncedDoudianFlags", async ({ ctx, now }, p) => {
    const items = requireArray(p.items, "items", 200).map((it, i) => { const o = requirePlainObject(it, `items[${i}]`); return { packageId: asPackageId(reqS(o, "packageId", 80)), flagColor: requireEnum(o.flagColor, `items[${i}].flagColor`, ["none", "yellow", "red", "green"] as const) }; });
    const res = await douyin.recordSyncedDoudianFlags(ctx.db, { items, nowUtcMs: now });
    return { data: pickScalars(res, "updatedCount"), summary: `已记录抖店 4 色内部旗帜同步 ${res.updatedCount} 单` };
  }),
  "admin.reconcileDouyinShippingBills": auditedAdmin("reconcileDouyinShippingBills", async ({ ctx, now }, p) => {
    const res = await douyin.reconcileDouyinShippingBills(ctx.db, { bills: adminConsole.parseDouyinShippingBillRows(p.bills), tolerateNegativeNet: optB(p, "tolerateNegativeNet"), nowUtcMs: now });
    return {
      data: {
        ...pickScalars(res, "updatedCount skippedReversalCount"),
        notFoundTrackingNos: pickStrArr(res.notFoundTrackingNos),
        ...(res.casConflictTrackingNos !== undefined ? { casConflictTrackingNos: pickStrArr(res.casConflictTrackingNos) } : {}),
        ...(res.negativeNetTrackingNos !== undefined ? { negativeNetTrackingNos: pickStrArr(res.negativeNetTrackingNos) } : {}),
      },
      summary: `对账回填抖店在线寄件运费 ${res.updatedCount} 单（未命中 ${res.notFoundTrackingNos.length} 单）`,
    };
  }),
  "admin.lookupOrderFulfillmentCard": adminRead(async ({ ctx }, p) => projectFulfillmentCard(await douyin.lookupDoudianOrderFulfillmentCard(ctx.db, { externalOrderId: reqS(p, "externalOrderId", 64) }))),
  "admin.batchLookupOrderFulfillmentCards": adminRead(async ({ ctx }, p) => {
    const externalOrderIds = p.externalOrderIds === undefined ? [] : optionalStringArray(p.externalOrderIds, "externalOrderIds", 200, 64);
    const res = await douyin.batchLookupDoudianOrderFulfillmentCards(ctx.db, { externalOrderIds });
    return { cards: pickObjRecord(res.cards, projectFulfillmentCard, new Set(externalOrderIds.map((id) => id.trim()).filter(Boolean))) };
  }),
  "admin.reportDoudianAnomalies": auditedAdmin("reportDoudianAnomalies", async ({ ctx, now }, p, adm) => {
    const res = await adminConsole.reportDoudianAnomaliesWorkflow(ctx.db, { rawItems: p.items, importLogistics: (rows) => douyin.importDouyinLogisticsCsv(ctx.db, { rows, nowUtcMs: now }), createTicket: ({ relatedId, content }) => governance.submitTicket(ctx.db, { userId: asUserId(adm.sub), role: "weaver", type: "order_issue", relatedId, content, nowUtcMs: now }) });
    return { data: pickScalars(res, "ticketsCreated ticketsSkippedExisting logisticsSynced"), summary: `包裹中心异常推送：新建工单 ${res.ticketsCreated} 条，跳过已开 ${res.ticketsSkippedExisting} 条` };
  }),
  "admin.resetCancelledDouyinPickup": auditedAdmin("resetCancelledDouyinPickup", async ({ ctx, now }, p) => {
    const rawPkgId = optS(p, "packageId", 80), res = await douyin.resetCancelledDouyinPickup(ctx.db, { packageId: rawPkgId ? asPackageId(rawPkgId) : undefined, trackingNo: optS(p, "trackingNo", 64), reason: optS(p, "reason", 300), nowUtcMs: now });
    return { data: { ...pickScalars(res, "reset alreadyReset packageId voidedTrackingNo"), shipment: projectAdminShipment(res.shipment) }, targetId: res.packageId, summary: res.alreadyReset ? `包裹 ${res.packageId} 运单已处于待重发状态` : `重置已取消抖店运单 ${res.voidedTrackingNo ?? ""}（包裹 ${res.packageId} 已回退待重发）` };
  }),
  "admin.importDouyinLogistics": auditedAdmin("importDouyinLogistics", async ({ ctx, now }, p) => {
    const res = await douyin.importDouyinLogisticsCsv(ctx.db, { rows: adminConsole.parseDouyinLogisticsRows(p.rows), nowUtcMs: now });
    return {
      data: {
        ...pickScalars(res, "pickupScheduledUpdated shippedUpdated signedUpdated mergedDuplicatesCount"),
        notFoundIds: pickStrArr(res.notFoundIds), casConflictIds: pickStrArr(res.casConflictIds), casConflictExternalOrderIds: pickStrArr(res.casConflictExternalOrderIds),
      },
      summary: `回导抖店物流：待揽收单号 ${res.pickupScheduledUpdated} 单，实揽发货 ${res.shippedUpdated} 单，签收 ${res.signedUpdated} 单（去重 ${res.mergedDuplicatesCount} 行）`,
    };
  }),
  "admin.releaseCoolingPackage": auditedAdmin("releaseCoolingPackage", async ({ ctx, now }, p) => {
    const packageId = asPackageId(reqS(p, "packageId"));
    const tick = await adminConsole.releaseCoolingPackageForDispatch(ctx.db, {
      packageId, now,
      runDispatchTick: (dc) => {
        const dw = resolveDispatchWindow(dc);
        return dispatch.dispatchPoolTick(ctx.db, { nowUtcMs: now, ...(typeof dc.miniappHorizonDays === "number" ? { mpHorizonDays: dc.miniappHorizonDays } : {}), ...(typeof dc.douyinHorizonDays === "number" ? { liveHorizonDays: dc.douyinHorizonDays } : {}), ...(dw ? { dispatchWindow: dw } : {}) });
      },
    });
    const safeTick = pickScalars(tick, "promotedConfirming dispatchedCount movedToManualHold outsideDispatchWindow lockContended");
    return { data: { packageId, dispatchedCount: safeTick.dispatchedCount, tick: safeTick }, targetId: packageId, summary: `放行包裹 ${packageId} 冷静期并立即派单 (${safeTick.dispatchedCount})` };
  }),
  "admin.releaseAftersaleHold": auditedCall("releaseAftersaleHold", async ({ ctx, now }, p, adm) => projectAdminPackage(await mall.releaseAftersaleHold(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), adminUserId: adm.sub, reason: optS(p, "reason", 300), resetScheduledWaybill: optB(p, "resetScheduledWaybill"), logisticsPort: ctx.ports.logistics, nowUtcMs: now })), (r) => `解除包裹 ${r._id} 售后冻结，恢复正常履约`, (r) => r._id),
  "admin.confirmDouyinPickupCancelled": auditedCall("confirmDouyinPickupCancelled", async ({ ctx, now }, p, adm) => {
    const res = await mall.confirmDouyinPickupCancelled(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), outcome: requireEnum(p.outcome, "outcome", ["cancelled", "already_picked_up", "cancel_failed"] as const), adminUserId: adm.sub, reason: optS(p, "reason", 300), nowUtcMs: now });
    return { package: projectAdminPackage(res.package), outcome: res.outcome };
  }, (r, p) => `抖店已打单退货撤件结果 (${r.package._id}) -> ${p.outcome}`, (r) => r.package._id),
  "admin.resolveInTransitReturn": auditedCall("resolveInTransitReturn", async ({ ctx, now }, p, adm) => {
    const res = await mall.resolveInTransitReturn(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), outcome: requireEnum(p.outcome, "outcome", ["return_to_weaver_stock", "return_to_station", "failed_to_signed_return"] as const), adminUserId: adm.sub, interceptFeeFen: optI(p, "interceptFeeFen"), returnTrackingNo: optS(p, "returnTrackingNo", 64), advanceRatioBp: optI(p, "advanceRatioBp"), advanceFen: optPI(p, "advanceFen"), reason: optS(p, "reason", 300), paymentPort: ctx.ports.payment, nowUtcMs: now });
    return { ...pickScalars(res, "outcome packageId packageStatus interceptFeeFen"), ...(res.refund !== undefined ? { refund: projectAdminRefund(res.refund) } : {}) };
  }, (r, p) => `在途退货拦截收口 (${r.packageId}) -> ${p.outcome}`, (r) => r.packageId),
  "admin.confirmPendingAftersaleRefund": auditedAdmin("confirmPendingAftersaleRefund", async ({ ctx, now }, p) => {
    const packageId = asPackageId(reqS(p, "packageId")), confirmedExternalOrderIds = p.confirmedExternalOrderIds !== undefined ? optionalStringArray(p.confirmedExternalOrderIds, "confirmedExternalOrderIds", 50, 64) : undefined;
    const resolvedRealRefundIds = p.resolvedRealRefundIds !== undefined ? optionalStringArray(p.resolvedRealRefundIds, "resolvedRealRefundIds", 50, 64) : [];
    const res = await adminConsole.confirmPendingAftersaleRefundWorkflow(ctx.db, {
      packageId, confirmedExternalOrderIds, resolvedRealRefundIds, reason: optS(p, "reason", 300), now,
      commitRefunds: (extIds, reasonText) => douyin.commitDouyinImport(ctx.db, { orderRows: [], refundRows: extIds.map((externalOrderId) => ({ externalOrderId, refundStatus: "refunded", stage: "confirmed", reason: reasonText })), dispatchableAtMs: now, nowUtcMs: now }),
    });
    return { data: projectDouyinCommit(res), targetId: packageId, summary: `确认待审核退单 (${packageId})，已转正式退单流转` };
  }),
  "admin.updateAftersaleReturnTracking": auditedCall("updateAftersaleReturnTracking", async ({ ctx, now }, p) => projectAdminPackage(await mall.updateAftersaleReturnTracking(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), returnTrackingNo: reqS(p, "returnTrackingNo", 64), note: optS(p, "note", 300), nowUtcMs: now })), (r) => `登记包裹 ${r._id} 退货物流单号 ${r.aftersaleReturnTrackingNo}`, (r) => r._id),
});

export const routes = adminDispatchRoutes;
