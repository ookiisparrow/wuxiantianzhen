import { asPackageId, asUserId } from "@wxtz/shared";
import type {
  DoudianAddressTodoItem, DoudianDispatchGroupItem, DouyinCommitResultView, ExpectedSenderAddress,
  OrderFulfillmentCard, OrderPackageDoc, PackageItemSnapshot, RefundDoc, ShipmentDoc,
} from "@wxtz/shared";
import { resolveDispatchWindow } from "../../kit/config.ts";
import {
  compactObject, isPlainObject, optionalBoolean, optionalEnum, optionalInt, optionalPositiveInt, optionalString,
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
const REFUND_SCALAR_SPEC = "_id orderId packageId channel trigger autoApproved amountFen wxRefundId weaverCraftPolicy restockQcPassed status operatorId reason returnStationStatus returnAdvanceFen returnBalanceFen resaleOrderId resaleCorrectedFromOrderId resalePriceFen resoldAt courierClaimStatus courierClaimedFen courierClaimRefNo courierClaimUpdatedAt version createdAt completedAt";
const ADDR_TODO_DETAIL_SPEC = "contactName contactPhone province city district detail";
const compact = compactObject;
const optSA = <S extends string>(v: readonly S[] | undefined): S[] | undefined => (v !== undefined ? pickStrArr(v) : undefined);
const projectOptObj = <T extends object>(k: string, val: T | null): Record<string, T> | undefined =>
  val ? { [k]: val } : undefined;
const projectExpectedSender = (a: ExpectedSenderAddress | undefined) =>
  projectOptObj("expectedSenderAddress", pickOrNull(a, "province city district detail contactPhoneLast4"));
const pkgIdArg = (p: P) => asPackageId(reqS(p, "packageId", 80));
const optReason = (p: P) => optS(p, "reason", 300);
const optShopId = (p: P) => optS(p, "doudianShopId", 32);
const optStrArr = (p: P, k: string, maxItems: number, maxLen = 64) =>
  p[k] !== undefined ? optionalStringArray(p[k], k, maxItems, maxLen) : undefined;
const reqE = <T extends object, K extends keyof T & string, E extends string>(p: T, k: K, vals: readonly E[]) => requireEnum(p[k], k, vals);

const projectAftersaleMap = (src: Record<string, "pending_review" | "confirmed"> | undefined): Record<string, "pending_review" | "confirmed"> => {
  const out: Record<string, "pending_review" | "confirmed"> = {};
  if (!isPlainObject(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (k !== "__proto__" && k !== "constructor" && k !== "prototype" && (v === "pending_review" || v === "confirmed")) out[k] = v;
  }
  return out;
};
const projectPkgItem = (it: PackageItemSnapshot): PackageItemSnapshot => ({
  ...pickScalars(it, "skuCode skuName qty standardMin materialCostFen craftFeeFen yarnPoolAccrualFen weaverShipShareFen saleType"),
  yarnBomSnapshot: pickList(it.yarnBomSnapshot, "yarnCode consumedG"),
  ...projectOptObj("customSpec", pickOrNull(it.customSpec, "text yarnCode customCraftBonusFen")),
});
export const projectAdminPackage = (pkg: OrderPackageDoc): OrderPackageDoc => compact({
  ...pickScalars(pkg, PKG_SCALAR_SPEC),
  orderIds: pickStrArr(pkg.orderIds),
  externalOrderIds: pickStrArr(pkg.externalOrderIds),
  doudianRiskTags: optSA(pkg.doudianRiskTags),
  aftersaleOrderIds: optSA(pkg.aftersaleOrderIds),
  confirmedRefundOrderIds: optSA(pkg.confirmedRefundOrderIds),
  pendingAftersaleOrderIds: optSA(pkg.pendingAftersaleOrderIds),
  itemsSnapshot: mapObjects(pkg.itemsSnapshot, projectPkgItem),
  orderAftersaleMap: pkg.orderAftersaleMap !== undefined ? projectAftersaleMap(pkg.orderAftersaleMap) : undefined,
});
const projectAdminShipment = (s: ShipmentDoc): ShipmentDoc => compact({
  ...pickScalars(s, SHIPMENT_SCALAR_SPEC, true),
  excludedCarriers: optSA(s.excludedCarriers),
  anomalyTypes: optSA(s.anomalyTypes),
  reconciledBillKeys: optSA(s.reconciledBillKeys),
  voidedTrackingNos: optSA(s.voidedTrackingNos),
  reconciledBillAmountsByKey: s.reconciledBillAmountsByKey !== undefined ? pickNumRecord(s.reconciledBillAmountsByKey) : undefined,
});
export const projectAdminRefund = (r: RefundDoc): RefundDoc => pickScalars(r, REFUND_SCALAR_SPEC);
export const projectDoudianDispatchGroup = (g: DoudianDispatchGroupItem): DoudianDispatchGroupItem => compact({
  ...pickScalars(g, "weaverId weaverNo doudianShopId doudianAddressAlias doudianAddrSyncState blockedReason preferJdUrgentRelay earliestDeadlineAt packageCount pickupScheduledCount unscheduledPackageCount deferredPackageCount riskLevel commaOrderIds unscheduledCommaOrderIds"),
  blockedCarriers: optSA(g.blockedCarriers),
  ...projectExpectedSender(g.expectedSenderAddress),
  packages: mapObjects(g.packages, (p) => compact({
    ...pickScalars(p, "packageId bagQrCode skuSummary buyerCity trackingNo shipmentStatus dispatchEligibleAt expectedPickupText preferJdUrgentRelay promisedShipDeadlineAt buyerNote"),
    externalOrderIds: pickStrArr(p.externalOrderIds),
    parentExternalOrderIds: optSA(p.parentExternalOrderIds),
    excludedCarriers: optSA(p.excludedCarriers),
    doudianRiskTags: optSA(p.doudianRiskTags),
  })),
});
export const projectDoudianAddressTodo = (t: DoudianAddressTodoItem): DoudianAddressTodoItem => ({
  ...pickScalars(t, "userId weaverNo doudianShopId doudianAddressAlias doudianAddrSyncState smartFillLine"),
  ...projectOptObj("address", pickOrNull(t.address, ADDR_TODO_DETAIL_SPEC)),
});
const SKIPPED_ORDER_ERR_SPEC = "externalOrderId parentExternalOrderId reason";
const RESALE_CONFLICT_ERR_SPEC = "externalOrderId parentExternalOrderId resaleRefundId expectedSkuCode expectedQty actualSkuCode actualQty reason";
const projectDouyinCommit = (r: DouyinCommitResultView): DouyinCommitResultView => compact({
  ...pickScalars(r, "createdPackages mergedOrders cancelledPreMake cancelledInMake earlyRefundChoiceQueued heldForRiskReview pendingReviewHeld autoUnfrozenCount pickupScheduledUpdated shippedUpdated signedUpdated"),
  cancelPickupPendingPackageIds: pickStrArr(r.cancelPickupPendingPackageIds),
  inTransitInterceptPackageIds: pickStrArr(r.inTransitInterceptPackageIds),
  signedReturnPendingPackageIds: pickStrArr(r.signedReturnPendingPackageIds),
  needsAdminRefundExternalIds: pickStrArr(r.needsAdminRefundExternalIds),
  skippedOrderErrors: pickList(r.skippedOrderErrors ?? [], SKIPPED_ORDER_ERR_SPEC),
  resaleConflictErrors: pickList(r.resaleConflictErrors ?? [], RESALE_CONFLICT_ERR_SPEC),
});
const projectFulfillmentCard = (c: OrderFulfillmentCard): OrderFulfillmentCard => {
  const qcPhotos = isPlainObject(c.qcPhotos) ? pickScalars(c.qcPhotos, "frontOnScaleCard sidePlumpness", true) : undefined;
  return compact({
    ...pickScalars(c, "found externalOrderId matchedExternalOrderId matchedBy resaleDedup ambiguousIndexReason packageId packageStatus weaverNo weaverRegion safeProofText startedMakingAt isMakingOrPast skuSummary bagQrCode trackingNo carrierCode shipmentStatus pickedUpAt signedAt sealedPhotoFileId", true),
    qcPhotos: qcPhotos && Object.keys(qcPhotos).length ? qcPhotos : undefined,
    anomalyTypes: optSA(c.anomalyTypes),
  });
};
const projectReshipResult = (res: { shipment: ShipmentDoc; carrierAutoBlocked?: string }) => ({
  shipment: projectAdminShipment(res.shipment),
  ...pickScalars(res, "carrierAutoBlocked"),
});
const blockedSuffix = (c?: string) => (c ? `（已自动拉黑 ${c}）` : "");
const shipTargetId = (r: { shipment: { _id: string } }) => r.shipment._id;
const pkgTargetId = (r: { _id: string }) => r._id;

export const adminDispatchRoutes = defineRoutes({
  "admin.previewDouyinCsv": adminRead(async ({ ctx }, p) => {
    const res = await douyin.previewDouyinImport(ctx.db, adminConsole.parseDouyinCsvImportArgs(p));
    return {
      ...pickScalars(res, "valid newOrderCount mergedIntoExistingPkgCount refundSignalsCount logisticsUpdatesCount"),
      blockingErrors: pickStrArr(res.blockingErrors),
      skippedOrderErrors: pickList(res.skippedOrderErrors ?? [], SKIPPED_ORDER_ERR_SPEC),
      resaleConflictErrors: pickList(res.resaleConflictErrors ?? [], RESALE_CONFLICT_ERR_SPEC),
    };
  }),
  "admin.commitDouyinCsv": auditedCall("commitDouyinCsv", async ({ ctx, now }, p) => {
    const prep = await adminConsole.prepareCommitDouyinCsvContext(ctx.db, {
      now, skipCoolingOff: optB(p, "skipCoolingOff") ?? false, explicitDispatchableAt: optI(p, "dispatchableAtMs"),
      saleMode: optE(p, "saleMode", ["presale", "spot"] as const) ?? "presale", fallbackLegalEntityId: ctx.legalEntityId, autoDispatchNow: optB(p, "autoDispatchNow") ?? false,
    });
    const closedRefundExternalIds = optStrArr(p, "closedRefundExternalIds", 500), closedRefundEntries = adminConsole.parseClosedRefundEntries(p.closedRefundEntries), maxSingleCustomerMin = optPI(p, "maxSingleCustomerMin");
    const res = await douyin.commitDouyinImport(ctx.db, {
      ...adminConsole.parseDouyinCsvImportArgs(p), ...(closedRefundExternalIds?.length ? { closedRefundExternalIds } : {}), ...(closedRefundEntries?.length ? { closedRefundEntries } : {}),
      ...(maxSingleCustomerMin !== undefined ? { maxSingleCustomerMin } : {}), legalEntityId: prep.legalEntityId, doudianShopId: optShopId(p),
      dispatchableAtMs: prep.dispatchableAtMs, ...(prep.spotDispatchableAtMs !== undefined ? { spotDispatchableAtMs: prep.spotDispatchableAtMs } : {}),
      enableEarlyMakeRefundChoice: optB(p, "enableEarlyMakeRefundChoice") ?? false, nowUtcMs: now,
    });
    const dispatchTick = prep.dispatchTickCfg ? await dispatch.dispatchPoolTick(ctx.db, { nowUtcMs: now, ...prep.dispatchTickCfg }) : null;
    return { ...projectDouyinCommit(res), ...(dispatchTick ? { autoDispatchedCount: dispatchTick.dispatchedCount } : {}) };
  }, (r) => `导入抖店新包裹 ${r.createdPackages}，合并 ${r.mergedOrders}，拦退单 ${r.cancelledPreMake}${r.autoDispatchedCount !== undefined ? `，即时派单 ${r.autoDispatchedCount}` : ""}`),
  "admin.listDoudianDispatchQueue": adminRead(async ({ ctx, now }, p) => {
    const shopId = optShopId(p), onlyEligibleNow = optB(p, "onlyEligibleNow") ?? false;
    const raw = await adminConsole.listDoudianDispatchQueueWithTodos(ctx.db, { ...(shopId ? { shopId } : {}), loadGroups: () => douyin.buildDoudianDispatchQueue(ctx.db, { shopId, nowUtcMs: now, onlyEligibleNow }) });
    const groups = mapObjects(raw.groups, projectDoudianDispatchGroup), addressTodos = mapObjects(raw.addressTodos, projectDoudianAddressTodo);
    return { groups, addressTodos };
  }),
  "admin.getCopilotStateSnapshot": adminRead(async ({ ctx, now }, p) => {
    const shopId = optShopId(p);
    const snap = await adminConsole.buildCopilotStateSnapshotWithTodos(ctx.db, { ...(shopId ? { shopId } : {}), loadSnapshot: () => douyin.getDoudianCopilotStateSnapshot(ctx.db, { shopId, nowUtcMs: now }) });
    return {
      knownActiveExternalOrderIds: pickStrArr(snap.knownActiveExternalOrderIds),
      pickupTrackingOrderIds: pickStrArr(snap.pickupTrackingOrderIds),
      readyDispatchGroups: mapObjects(snap.readyDispatchGroups, projectDoudianDispatchGroup),
      deferredDispatchCount: snap.deferredDispatchCount,
      autoReshipTasks: mapObjects(snap.autoReshipTasks, (t) => compact({
        ...pickScalars(t, "packageId weaverId weaverNo doudianAddressAlias trackingNo failedCarrierCode preferJdUrgentRelay cancelOnly reason"),
        externalOrderIds: pickStrArr(t.externalOrderIds),
        parentExternalOrderIds: optSA(t.parentExternalOrderIds),
        excludedCarriers: pickStrArr(t.excludedCarriers),
        blockedCarriers: pickStrArr(t.blockedCarriers),
        ...projectExpectedSender(t.expectedSenderAddress),
      })),
      urgentCancelShipments: mapObjects(snap.urgentCancelShipments, (u) => ({ ...pickScalars(u, "packageId trackingNo reason"), externalOrderIds: pickStrArr(u.externalOrderIds) })),
      flagSyncTasks: mapObjects(snap.flagSyncTasks, (f) => ({ ...pickScalars(f, "packageId flagColor"), externalOrderIds: pickStrArr(f.externalOrderIds) })),
      addressTodos: mapObjects(snap.addressTodos, projectDoudianAddressTodo),
      addressDeletionTodos: mapObjects(snap.addressDeletionTodos, (t) => pickScalars(t, "userId weaverNo doudianShopId doudianAddressAlias doudianAddrSyncState")),
      doudianSettings: pickScalars(snap.doudianSettings, "driver shipPolicy presaleCoolMin spotCoolMin"),
    };
  }),
  "admin.recordAutoReship": auditedCall(
    "recordAutoReship",
    async ({ ctx, now }, p) => projectReshipResult(await douyin.recordAutoReshipOutcome(ctx.db, {
      packageId: pkgIdArg(p), failedCarrierCode: optS(p, "failedCarrierCode", 32), newTrackingNo: reqS(p, "newTrackingNo", 64),
      newCarrierCode: optS(p, "newCarrierCode", 32), courierName: optS(p, "courierName", 40), courierPhone: optS(p, "courierPhone", 32),
      stationPhone: optS(p, "stationPhone", 32), nowUtcMs: now,
    })),
    (r) => `自动换快递重约成功 ${r.shipment.packageId} -> ${r.shipment.carrierCode ?? ""} ${r.shipment.trackingNo ?? ""}${blockedSuffix(r.carrierAutoBlocked)}`,
    shipTargetId,
  ),
  "admin.recordAutoReshipCancelOnly": auditedCall(
    "recordAutoReshipCancelOnly",
    async ({ ctx, now }, p) => projectReshipResult(await douyin.recordAutoReshipCancelOnly(ctx.db, {
      packageId: pkgIdArg(p), failedCarrierCode: optS(p, "failedCarrierCode", 32),
      expectedTrackingNo: optS(p, "expectedTrackingNo", 64), reason: optReason(p), nowUtcMs: now,
    })),
    (r) => `自动换快递已撤旧单并回退待发 ${r.shipment.packageId}${blockedSuffix(r.carrierAutoBlocked)}`,
    shipTargetId,
  ),
  "admin.recordSyncedDoudianFlags": auditedCall("recordSyncedDoudianFlags", async ({ ctx, now }, p) => {
    const items = requireArray(p.items, "items", 200).map((it, i) => {
      const o = requirePlainObject(it, `items[${i}]`);
      return { packageId: pkgIdArg(o), flagColor: requireEnum(o.flagColor, `items[${i}].flagColor`, ["none", "yellow", "red", "green"] as const) };
    });
    return pickScalars(await douyin.recordSyncedDoudianFlags(ctx.db, { items, nowUtcMs: now }), "updatedCount");
  }, (r) => `已记录抖店 4 色内部旗帜同步 ${r.updatedCount} 单`),
  "admin.reconcileDouyinShippingBills": auditedCall("reconcileDouyinShippingBills", async ({ ctx, now }, p) => {
    const res = await douyin.reconcileDouyinShippingBills(ctx.db, { bills: adminConsole.parseDouyinShippingBillRows(p.bills), tolerateNegativeNet: optB(p, "tolerateNegativeNet"), nowUtcMs: now });
    return compact({
      ...pickScalars(res, "updatedCount skippedReversalCount"),
      notFoundTrackingNos: pickStrArr(res.notFoundTrackingNos),
      casConflictTrackingNos: optSA(res.casConflictTrackingNos),
      negativeNetTrackingNos: optSA(res.negativeNetTrackingNos),
    });
  }, (r) => `对账回填抖店在线寄件运费 ${r.updatedCount} 单（未命中 ${r.notFoundTrackingNos.length} 单）`),
  "admin.lookupOrderFulfillmentCard": adminRead(async ({ ctx }, p) => projectFulfillmentCard(await douyin.lookupDoudianOrderFulfillmentCard(ctx.db, { externalOrderId: reqS(p, "externalOrderId", 64) }))),
  "admin.batchLookupOrderFulfillmentCards": adminRead(async ({ ctx }, p) => {
    const externalOrderIds = optStrArr(p, "externalOrderIds", 200) ?? [];
    const res = await douyin.batchLookupDoudianOrderFulfillmentCards(ctx.db, { externalOrderIds });
    return { cards: pickObjRecord(res.cards, projectFulfillmentCard, new Set(externalOrderIds.map((id) => id.trim()).filter(Boolean))) };
  }),
  "admin.reportDoudianAnomalies": auditedCall(
    "reportDoudianAnomalies",
    async ({ ctx, now }, p, adm) => pickScalars(await adminConsole.reportDoudianAnomaliesWorkflow(ctx.db, {
      rawItems: p.items,
      importLogistics: (rows) => douyin.importDouyinLogisticsCsv(ctx.db, { rows, nowUtcMs: now }),
      createTicket: ({ relatedId, content }) => governance.submitTicket(ctx.db, { userId: asUserId(adm.sub), role: "weaver", type: "order_issue", relatedId, content, nowUtcMs: now }),
    }), "ticketsCreated ticketsSkippedExisting logisticsSynced"),
    (r) => `包裹中心异常推送：新建工单 ${r.ticketsCreated} 条，跳过已开 ${r.ticketsSkippedExisting} 条`,
  ),
  "admin.resetCancelledDouyinPickup": auditedCall("resetCancelledDouyinPickup", async ({ ctx, now }, p) => {
    const rawPkgId = optS(p, "packageId", 80), res = await douyin.resetCancelledDouyinPickup(ctx.db, { packageId: rawPkgId ? asPackageId(rawPkgId) : undefined, trackingNo: optS(p, "trackingNo", 64), reason: optReason(p), nowUtcMs: now });
    return { ...pickScalars(res, "reset alreadyReset packageId voidedTrackingNo"), shipment: projectAdminShipment(res.shipment) };
  }, (r) => (r.alreadyReset ? `包裹 ${r.packageId} 运单已处于待重发状态` : `重置已取消抖店运单 ${r.voidedTrackingNo ?? ""}（包裹 ${r.packageId} 已回退待重发）`), (r) => r.packageId),
  "admin.importDouyinLogistics": auditedCall("importDouyinLogistics", async ({ ctx, now }, p) => {
    const res = await douyin.importDouyinLogisticsCsv(ctx.db, { rows: adminConsole.parseDouyinLogisticsRows(p.rows), nowUtcMs: now });
    return {
      ...pickScalars(res, "pickupScheduledUpdated shippedUpdated signedUpdated mergedDuplicatesCount"),
      notFoundIds: pickStrArr(res.notFoundIds),
      casConflictIds: pickStrArr(res.casConflictIds),
      casConflictExternalOrderIds: pickStrArr(res.casConflictExternalOrderIds),
    };
  }, (r) => `回导抖店物流：待揽收单号 ${r.pickupScheduledUpdated} 单，实揽发货 ${r.shippedUpdated} 单，签收 ${r.signedUpdated} 单（去重 ${r.mergedDuplicatesCount} 行）`),
  "admin.releaseCoolingPackage": auditedCall("releaseCoolingPackage", async ({ ctx, now }, p) => {
    const packageId = pkgIdArg(p);
    const tick = await adminConsole.releaseCoolingPackageForDispatch(ctx.db, {
      packageId, now,
      runDispatchTick: (dc) => {
        const dw = resolveDispatchWindow(dc);
        return dispatch.dispatchPoolTick(ctx.db, { nowUtcMs: now, ...(typeof dc.miniappHorizonDays === "number" ? { mpHorizonDays: dc.miniappHorizonDays } : {}), ...(typeof dc.douyinHorizonDays === "number" ? { liveHorizonDays: dc.douyinHorizonDays } : {}), ...(dw ? { dispatchWindow: dw } : {}) });
      },
    });
    const safeTick = pickScalars(tick, "promotedConfirming dispatchedCount movedToManualHold outsideDispatchWindow lockContended");
    return { packageId, dispatchedCount: safeTick.dispatchedCount, tick: safeTick };
  }, (r) => `放行包裹 ${r.packageId} 冷静期并立即派单 (${r.dispatchedCount})`, (r) => r.packageId),
  "admin.releaseAftersaleHold": auditedCall(
    "releaseAftersaleHold",
    async ({ ctx, now }, p, adm) => projectAdminPackage(await mall.releaseAftersaleHold(ctx.db, {
      packageId: pkgIdArg(p), adminUserId: adm.sub, reason: optReason(p),
      resetScheduledWaybill: optB(p, "resetScheduledWaybill"), logisticsPort: ctx.ports.logistics, nowUtcMs: now,
    })),
    (r) => `解除包裹 ${r._id} 售后冻结，恢复正常履约`,
    pkgTargetId,
  ),
  "admin.confirmDouyinPickupCancelled": auditedCall(
    "confirmDouyinPickupCancelled",
    async ({ ctx, now }, p, adm) => {
      const res = await mall.confirmDouyinPickupCancelled(ctx.db, {
        packageId: pkgIdArg(p), outcome: reqE(p, "outcome", ["cancelled", "already_picked_up", "cancel_failed"] as const),
        adminUserId: adm.sub, reason: optReason(p), nowUtcMs: now,
      });
      return { package: projectAdminPackage(res.package), outcome: res.outcome };
    },
    (r, p) => `抖店已打单退货撤件结果 (${r.package._id}) -> ${p.outcome}`,
    (r) => r.package._id,
  ),
  "admin.resolveInTransitReturn": auditedCall(
    "resolveInTransitReturn",
    async ({ ctx, now }, p, adm) => {
      const res = await mall.resolveInTransitReturn(ctx.db, {
        packageId: pkgIdArg(p), outcome: reqE(p, "outcome", ["return_to_weaver_stock", "return_to_station", "failed_to_signed_return"] as const),
        adminUserId: adm.sub, interceptFeeFen: optI(p, "interceptFeeFen"), returnTrackingNo: optS(p, "returnTrackingNo", 64),
        advanceRatioBp: optI(p, "advanceRatioBp"), advanceFen: optPI(p, "advanceFen"), reason: optReason(p), paymentPort: ctx.ports.payment, nowUtcMs: now,
      });
      return { ...pickScalars(res, "outcome packageId packageStatus interceptFeeFen"), ...(res.refund !== undefined ? { refund: projectAdminRefund(res.refund) } : {}) };
    },
    (r, p) => `在途退货拦截收口 (${r.packageId}) -> ${p.outcome}`,
    (r) => r.packageId,
  ),
  "admin.confirmPendingAftersaleRefund": auditedCall(
    "confirmPendingAftersaleRefund",
    async ({ ctx, now }, p) => projectDouyinCommit(await adminConsole.confirmPendingAftersaleRefundWorkflow(ctx.db, {
      packageId: pkgIdArg(p), confirmedExternalOrderIds: optStrArr(p, "confirmedExternalOrderIds", 50),
      resolvedRealRefundIds: optStrArr(p, "resolvedRealRefundIds", 50) ?? [], reason: optReason(p), now,
      commitRefunds: (extIds, reasonText) => douyin.commitDouyinImport(ctx.db, {
        orderRows: [],
        refundRows: extIds.map((externalOrderId) => ({ externalOrderId, refundStatus: "refunded", stage: "confirmed", reason: reasonText })),
        dispatchableAtMs: now, nowUtcMs: now,
      }),
    })),
    (_r, p) => `确认待审核退单 (${reqS(p, "packageId", 80)})，已转正式退单流转`,
    (_r, p) => reqS(p, "packageId", 80),
  ),
  "admin.updateAftersaleReturnTracking": auditedCall(
    "updateAftersaleReturnTracking",
    async ({ ctx, now }, p) => projectAdminPackage(await mall.updateAftersaleReturnTracking(ctx.db, {
      packageId: pkgIdArg(p), returnTrackingNo: reqS(p, "returnTrackingNo", 64), note: optS(p, "note", 300), nowUtcMs: now,
    })),
    (r) => `登记包裹 ${r._id} 退货物流单号 ${r.aftersaleReturnTrackingNo}`,
    pkgTargetId,
  ),
});

export const routes = adminDispatchRoutes;
