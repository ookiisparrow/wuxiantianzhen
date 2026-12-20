import { asPackageId, asUserId } from "@wxtz/shared";
import {
  optionalBoolean,
  optionalEnum,
  optionalInt,
  optionalPositiveInt,
  optionalString,
  optionalStringArray,
  requireArray,
  requireEnum,
  requirePlainObject,
  requireString,
} from "../../kit/parse.ts";
import * as adminConsole from "../../services/adminConsoleService.ts";
import * as mall from "../../services/buyerMall.ts";
import * as dispatch from "../../services/dispatch.ts";
import * as douyin from "../../services/douyinCsv.ts";
import * as governance from "../../services/governance.ts";
import { recordAdminAudit, type AdminTokenPayload } from "../adminJwt.ts";
import { requireAdminSession, type AuditedAdminResult } from "./guards.ts";
import { defineRoutes, type RouteContext } from "./types.ts";

type RC = RouteContext;
type P = Record<string, unknown>;
const reqS = <T extends object, K extends keyof T & string>(p: T, k: K, max = 80) => requireString(p[k], k, max);
const optS = <T extends object, K extends keyof T & string>(p: T, k: K, max = 64) => optionalString(p[k], k, max);
const optB = <T extends object, K extends keyof T & string>(p: T, k: K) => optionalBoolean(p[k], k);
const optI = <T extends object, K extends keyof T & string>(p: T, k: K) => optionalInt(p[k], k);
const optPI = <T extends object, K extends keyof T & string>(p: T, k: K) => optionalPositiveInt(p[k], k);
const optE = <T extends object, K extends keyof T & string, E extends string>(p: T, k: K, vals: readonly E[]) => optionalEnum(p[k], k, vals);
const adminRead = <R, Pay = P>(fn: (rc: RC, p: Pay) => Promise<R>) =>
  async (rc: RC, p: Pay): Promise<R> => { await requireAdminSession(rc.ctx, rc.now); return fn(rc, p); };
const auditedAdmin = <R, Pay = P>(action: string, handler: (rc: RC, p: Pay, adm: AdminTokenPayload) => Promise<AuditedAdminResult<R>>) =>
  async (rc: RC, p: Pay): Promise<R> => {
    const adm = await requireAdminSession(rc.ctx, rc.now), { data, targetId, summary } = await handler(rc, p, adm);
    await recordAdminAudit(rc.ctx.db, { actorUserId: adm.sub, action, ...(targetId !== undefined ? { targetId } : {}), summary, nowUtcMs: rc.now });
    return data;
  };
const auditedCall = <R, Pay = P>(action: string, run: (rc: RC, p: Pay, adm: AdminTokenPayload) => Promise<R>, summary: (res: R, p: Pay) => string, targetId?: (res: R, p: Pay) => string | undefined) =>
  auditedAdmin<R, Pay>(action, async (rc, p, adm) => { const res = await run(rc, p, adm); return { data: res, ...(targetId ? { targetId: targetId(res, p) } : {}), summary: summary(res, p) }; });

export const adminDispatchRoutes = defineRoutes({
  "admin.previewDouyinCsv": adminRead(({ ctx }, p) => douyin.previewDouyinImport(ctx.db, adminConsole.parseDouyinCsvImportArgs(p))),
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
    return { data: { ...res, ...(dispatchTick ? { autoDispatchedCount: dispatchTick.dispatchedCount } : {}) }, summary: `导入抖店新包裹 ${res.createdPackages}，合并 ${res.mergedOrders}，拦退单 ${res.cancelledPreMake}${dispatchTick ? `，即时派单 ${dispatchTick.dispatchedCount}` : ""}` };
  }),
  "admin.listDoudianDispatchQueue": adminRead(async ({ ctx, now }, p) => {
    const shopId = optS(p, "doudianShopId", 32), onlyEligibleNow = optB(p, "onlyEligibleNow") ?? false;
    const { groups, addressTodos } = await adminConsole.listDoudianDispatchQueueWithTodos(ctx.db, { ...(shopId ? { shopId } : {}), loadGroups: () => douyin.buildDoudianDispatchQueue(ctx.db, { shopId, nowUtcMs: now, onlyEligibleNow }) });
    return { groups, addressTodos };
  }),
  "admin.getCopilotStateSnapshot": adminRead(({ ctx, now }, p) => {
    const shopId = optS(p, "doudianShopId", 32);
    return adminConsole.buildCopilotStateSnapshotWithTodos(ctx.db, { ...(shopId ? { shopId } : {}), loadSnapshot: () => douyin.getDoudianCopilotStateSnapshot(ctx.db, { shopId, nowUtcMs: now }) });
  }),
  "admin.recordAutoReship": auditedAdmin("recordAutoReship", async ({ ctx, now }, p) => {
    const res = await douyin.recordAutoReshipOutcome(ctx.db, { packageId: asPackageId(reqS(p, "packageId", 80)), failedCarrierCode: optS(p, "failedCarrierCode", 32), newTrackingNo: reqS(p, "newTrackingNo", 64), newCarrierCode: optS(p, "newCarrierCode", 32), courierName: optS(p, "courierName", 40), courierPhone: optS(p, "courierPhone", 32), stationPhone: optS(p, "stationPhone", 32), nowUtcMs: now });
    return { data: res, targetId: res.shipment._id, summary: `自动换快递重约成功 ${res.shipment.packageId} -> ${res.shipment.carrierCode ?? ""} ${res.shipment.trackingNo ?? ""}${res.carrierAutoBlocked ? `（已自动拉黑 ${res.carrierAutoBlocked}）` : ""}` };
  }),
  "admin.recordAutoReshipCancelOnly": auditedAdmin("recordAutoReshipCancelOnly", async ({ ctx, now }, p) => {
    const res = await douyin.recordAutoReshipCancelOnly(ctx.db, { packageId: asPackageId(reqS(p, "packageId", 80)), failedCarrierCode: optS(p, "failedCarrierCode", 32), expectedTrackingNo: optS(p, "expectedTrackingNo", 64), reason: optS(p, "reason", 300), nowUtcMs: now });
    return { data: res, targetId: res.shipment._id, summary: `自动换快递已撤旧单并回退待发 ${res.shipment.packageId}${res.carrierAutoBlocked ? `（已自动拉黑 ${res.carrierAutoBlocked}）` : ""}` };
  }),
  "admin.recordSyncedDoudianFlags": auditedAdmin("recordSyncedDoudianFlags", async ({ ctx, now }, p) => {
    const items = requireArray(p.items, "items", 200).map((it, i) => { const o = requirePlainObject(it, `items[${i}]`); return { packageId: asPackageId(reqS(o, "packageId", 80)), flagColor: requireEnum(o.flagColor, `items[${i}].flagColor`, ["none", "yellow", "red", "green"] as const) }; });
    const res = await douyin.recordSyncedDoudianFlags(ctx.db, { items, nowUtcMs: now });
    return { data: res, summary: `已记录抖店 4 色内部旗帜同步 ${res.updatedCount} 单` };
  }),
  "admin.reconcileDouyinShippingBills": auditedAdmin("reconcileDouyinShippingBills", async ({ ctx, now }, p) => {
    const res = await douyin.reconcileDouyinShippingBills(ctx.db, { bills: adminConsole.parseDouyinShippingBillRows(p.bills), tolerateNegativeNet: optB(p, "tolerateNegativeNet"), nowUtcMs: now });
    return { data: res, summary: `对账回填抖店在线寄件运费 ${res.updatedCount} 单（未命中 ${res.notFoundTrackingNos.length} 单）` };
  }),
  "admin.lookupOrderFulfillmentCard": adminRead(({ ctx }, p) => douyin.lookupDoudianOrderFulfillmentCard(ctx.db, { externalOrderId: reqS(p, "externalOrderId", 64) })),
  "admin.batchLookupOrderFulfillmentCards": adminRead(({ ctx }, p) => douyin.batchLookupDoudianOrderFulfillmentCards(ctx.db, { externalOrderIds: p.externalOrderIds === undefined ? [] : optionalStringArray(p.externalOrderIds, "externalOrderIds", 200, 64) })),
  "admin.reportDoudianAnomalies": auditedAdmin("reportDoudianAnomalies", async ({ ctx, now }, p, adm) => {
    const res = await adminConsole.reportDoudianAnomaliesWorkflow(ctx.db, { rawItems: p.items, importLogistics: (rows) => douyin.importDouyinLogisticsCsv(ctx.db, { rows, nowUtcMs: now }), createTicket: ({ relatedId, content }) => governance.submitTicket(ctx.db, { userId: asUserId(adm.sub), role: "weaver", type: "order_issue", relatedId, content, nowUtcMs: now }) });
    return { data: res, summary: `包裹中心异常推送：新建工单 ${res.ticketsCreated} 条，跳过已开 ${res.ticketsSkippedExisting} 条` };
  }),
  "admin.resetCancelledDouyinPickup": auditedAdmin("resetCancelledDouyinPickup", async ({ ctx, now }, p) => {
    const rawPkgId = optS(p, "packageId", 80), res = await douyin.resetCancelledDouyinPickup(ctx.db, { packageId: rawPkgId ? asPackageId(rawPkgId) : undefined, trackingNo: optS(p, "trackingNo", 64), reason: optS(p, "reason", 300), nowUtcMs: now });
    return { data: res, targetId: res.packageId, summary: res.alreadyReset ? `包裹 ${res.packageId} 运单已处于待重发状态` : `重置已取消抖店运单 ${res.voidedTrackingNo ?? ""}（包裹 ${res.packageId} 已回退待重发）` };
  }),
  "admin.importDouyinLogistics": auditedAdmin("importDouyinLogistics", async ({ ctx, now }, p) => {
    const res = await douyin.importDouyinLogisticsCsv(ctx.db, { rows: adminConsole.parseDouyinLogisticsRows(p.rows), nowUtcMs: now });
    return { data: res, summary: `回导抖店物流：待揽收单号 ${res.pickupScheduledUpdated} 单，实揽发货 ${res.shippedUpdated} 单，签收 ${res.signedUpdated} 单（去重 ${res.mergedDuplicatesCount} 行）` };
  }),
  "admin.releaseAftersaleHold": auditedCall("releaseAftersaleHold", ({ ctx, now }, p, adm) => mall.releaseAftersaleHold(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), adminUserId: adm.sub, reason: optS(p, "reason", 300), resetScheduledWaybill: optB(p, "resetScheduledWaybill"), logisticsPort: ctx.ports.logistics, nowUtcMs: now }), (r) => `解除包裹 ${r._id} 售后冻结，恢复正常履约`, (r) => r._id),
  "admin.confirmDouyinPickupCancelled": auditedCall("confirmDouyinPickupCancelled", ({ ctx, now }, p, adm) => mall.confirmDouyinPickupCancelled(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), outcome: requireEnum(p.outcome, "outcome", ["cancelled", "already_picked_up", "cancel_failed"] as const), adminUserId: adm.sub, reason: optS(p, "reason", 300), nowUtcMs: now }), (r, p) => `抖店已打单退货撤件结果 (${r.package._id}) -> ${p.outcome}`, (r) => r.package._id),
  "admin.resolveInTransitReturn": auditedCall("resolveInTransitReturn", ({ ctx, now }, p, adm) => mall.resolveInTransitReturn(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), outcome: requireEnum(p.outcome, "outcome", ["return_to_weaver_stock", "return_to_station", "failed_to_signed_return"] as const), adminUserId: adm.sub, interceptFeeFen: optI(p, "interceptFeeFen"), returnTrackingNo: optS(p, "returnTrackingNo", 64), advanceRatioBp: optI(p, "advanceRatioBp"), advanceFen: optPI(p, "advanceFen"), reason: optS(p, "reason", 300), paymentPort: ctx.ports.payment, nowUtcMs: now }), (r, p) => `在途退货拦截收口 (${r.packageId}) -> ${p.outcome}`, (r) => r.packageId),
  "admin.confirmPendingAftersaleRefund": auditedAdmin("confirmPendingAftersaleRefund", async ({ ctx, now }, p) => {
    const packageId = asPackageId(reqS(p, "packageId")), confirmedExternalOrderIds = p.confirmedExternalOrderIds !== undefined ? optionalStringArray(p.confirmedExternalOrderIds, "confirmedExternalOrderIds", 50, 64) : undefined;
    const resolvedRealRefundIds = p.resolvedRealRefundIds !== undefined ? optionalStringArray(p.resolvedRealRefundIds, "resolvedRealRefundIds", 50, 64) : [];
    const res = await adminConsole.confirmPendingAftersaleRefundWorkflow(ctx.db, {
      packageId, confirmedExternalOrderIds, resolvedRealRefundIds, reason: optS(p, "reason", 300), now,
      commitRefunds: (extIds, reasonText) => douyin.commitDouyinImport(ctx.db, { orderRows: [], refundRows: extIds.map((externalOrderId) => ({ externalOrderId, refundStatus: "refunded", stage: "confirmed", reason: reasonText })), dispatchableAtMs: now, nowUtcMs: now }),
    });
    return { data: res, targetId: packageId, summary: `确认待审核退单 (${packageId})，已转正式退单流转` };
  }),
  "admin.updateAftersaleReturnTracking": auditedCall("updateAftersaleReturnTracking", ({ ctx, now }, p) => mall.updateAftersaleReturnTracking(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), returnTrackingNo: reqS(p, "returnTrackingNo", 64), note: optS(p, "note", 300), nowUtcMs: now }), (r) => `登记包裹 ${r._id} 退货物流单号 ${r.aftersaleReturnTrackingNo}`, (r) => r._id),
});
