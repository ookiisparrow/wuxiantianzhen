import crypto from "node:crypto";
import {
  AppError, CLOUD_ACTION_META, CONTRACT_EPOCH, ERROR_CODES, MIN_SUPPORTED_CONTRACT_EPOCH,
  buildServerProtocolMeta, parseClientProtocolMeta,
  type CloudActionAuthLevel, type CloudActionInput, type CloudActionOutput, type ProductDoc, type ServerProtocolMeta, type SharedCloudActionName,
} from "@wxtz/shared";
import { parseAdminJwtExtraClaims } from "../kit/routeAuth.ts";
import { validateCloudActionPayload } from "./payloadValidator.ts";
import { sanitizeErrorDetails } from "./projection.ts";
import { assertCronCaller, assertNotMiniProgramClient, requireAdminSession, requireReviewerSession } from "./routes/guards.ts";
import type { ApiResponse, CloudRequestContext, RouteContext, RouteHandler, RouteMap, WebhookSecretsConfig } from "./routes/types.ts";

export type { ApiResponse, CloudRequestContext, ProductDoc, RouteContext, RouteHandler, RouteMap, WebhookSecretsConfig };
export { requireAdminSession } from "./routes/guards.ts";
type ChunkLoader = () => Promise<RouteMap>;
function memoizeChunk(importer: () => Promise<{ routes: RouteMap }>): ChunkLoader {
  let cached: Promise<RouteMap> | null = null;
  return () => (cached ??= importer().then((m) => m.routes).catch((err: unknown) => { cached = null; throw err; }));
}
type MissingChunkActions<Expected extends string, Actual extends readonly string[]> = Exclude<Expected, Actual[number]>;
export type TypedActionRouteMap<A extends SharedCloudActionName = SharedCloudActionName> = {
  readonly [K in A]: (rc: RouteContext, payload: Readonly<CloudActionInput<K>>) => Promise<CloudActionOutput<K>>;
};
function defineActionChunk<
  M extends { readonly routes: RouteMap },
  const A extends readonly (keyof M["routes"] & SharedCloudActionName)[],
>(
  importer: () => Promise<M>,
  actions: A,
  ..._missing: [
    MissingChunkActions<keyof M["routes"] & string, A>,
  ] extends [never]
    ? M["routes"] extends TypedActionRouteMap<A[number]>
      ? []
      : [contractMismatch: M["routes"]]
    : [missingActions: readonly ["MISSING_ACTION_IN_ROUTER_CHUNK_TABLE:", MissingChunkActions<keyof M["routes"] & string, A>]]
): readonly [ChunkLoader, A] {
  return [memoizeChunk(importer), actions] as const;
}
const CHUNK_ACTION_GROUPS = [
  defineActionChunk(() => import("./routes/auth.ts"), ["auth.login"]),
  defineActionChunk(() => import("./routes/weaver.ts"), [
    "weaver.funnelStep1", "weaver.unlockExamSample", "weaver.submitTrialPhotos", "weaver.scheduleSampleShipment",
    "weaver.signContract", "weaver.confirmStarterKitReceived", "weaver.dashboard", "weaver.saveBankCard",
    "weaver.saveAddress", "weaver.reportTrackingNo", "weaver.verifyWaybillByTrackingNo", "weaver.reportCourierNoShow", "weaver.resolveEarlyRefundChoice",
    "weaver.respondOffer", "weaver.getHeadPattern", "weaver.getPatternSignedUrl", "weaver.releaseOrder",
    "weaver.submitFinishedWork", "weaver.sealAndSubmit", "weaver.saveYarnDraft", "weaver.submitYarnClaim",
    "weaver.cancelYarnClaim", "weaver.confirmYarnReceived", "weaver.setAcceptingOrders", "weaver.requestExit",
    "weaver.submitTicket", "weaver.myTickets",
  ]),
  defineActionChunk(() => import("./routes/reviewer.ts"), ["reviewer.login", "reviewer.listPending", "reviewer.getCard", "reviewer.decide", "reviewer.listHistory"]),
  defineActionChunk(() => import("./routes/buyer.ts"), [
    "buyer.listCatalog", "buyer.saveAddress", "buyer.checkSellability", "buyer.createOrder", "buyer.listOrders",
    "buyer.confirmReceipt", "buyer.requestRefund", "buyer.subscribeRestock", "buyer.submitTicket", "buyer.myTickets",
    "buyer.claimPassport",
  ]),
  defineActionChunk(() => import("./routes/admin.ts"), [
    "admin.login", "admin.refreshSession", "admin.issueDeviceSession", "admin.listDeviceSessions", "admin.revokeDeviceSession",
    "admin.overview", "admin.shipStarterKit", "admin.funnelPassPortfolio", "admin.funnelApproveContract",
    "admin.funnelSampleInspect", "admin.funnelReleaseWaitCapacity", "admin.funnelPassTrialPhotos", "admin.arbitratePhotoReview",
    "admin.upsertReviewer", "admin.listReviewers", "admin.reassignManualHold", "admin.releaseManualHold", "admin.listTickets", "admin.resolveTicket",
    "admin.setConfig", "admin.getConfig", "admin.getSettingsSnapshot", "admin.updateSettings", "admin.generateBagStickers", "admin.listWeaverUnusedBagStickers",
    "admin.recordBagStickerReplenish", "admin.confirmPackageSigned", "admin.upsertWeaverProfile", "admin.manageWeaverStatus",
    "admin.liveSafeStockPlan", "admin.holdPackage", "admin.setAlertWebhook", "admin.promoteWeaverPool",
    "admin.syncWeaverDoudianAddress", "admin.checkWeaverAddressDeletePreflight",
    "admin.exportSupplierYarnCsv", "admin.redownloadSupplierYarnCsv",
    "admin.exportBankPayoutCsv", "admin.redownloadBankPayoutCsv", "admin.voidSettlementBatch", "admin.confirmBankPayoutPaid",
    "admin.resolveRefund", "admin.recordDouyinReturnAtStation", "admin.completeReturnStationResale",
    "admin.recordPackageLogisticsLoss", "admin.recordCourierClaimRecovery",
    "admin.upsertYarn", "admin.upsertPatternModule", "admin.upsertPattern", "admin.upsertStyle",
    "admin.bindStyleDoudianProduct", "admin.upsertProduct", "admin.listCatalogStudioAssets", "admin.publishUnifiedCatalogItem",
    "admin.listWeavers", "admin.toggleStyleEnrollment", "admin.getRecruitAdminState", "admin.getAnalyticsSummary",
    "admin.systemHealthCheck", "admin.workstationHeartbeat", "admin.listDeadLetters", "admin.resolveDeadLetter",
  ]),
  defineActionChunk(() => import("./routes/adminDispatch.ts"), [
    "admin.previewDouyinCsv", "admin.commitDouyinCsv", "admin.listDoudianDispatchQueue", "admin.getCopilotStateSnapshot",
    "admin.recordAutoReship", "admin.recordAutoReshipCancelOnly", "admin.recordSyncedDoudianFlags", "admin.reconcileDouyinShippingBills",
    "admin.lookupOrderFulfillmentCard", "admin.batchLookupOrderFulfillmentCards", "admin.reportDoudianAnomalies",
    "admin.importDouyinLogistics", "admin.resetCancelledDouyinPickup", "admin.releaseCoolingPackage",
    "admin.releaseAftersaleHold", "admin.confirmDouyinPickupCancelled", "admin.resolveInTransitReturn",
    "admin.confirmPendingAftersaleRefund", "admin.updateAftersaleReturnTracking",
  ]),
  defineActionChunk(() => import("./routes/system.ts"), [
    "system.health", "webhook.wxpay", "webhook.kuaidi100", "cron.dispatchTick", "cron.fiveMinuteWatchdog",
    "cron.dailySettleAndReconcile", "cron.dailyDueAndStockAlert", "cron.weeklyGovernance",
  ]),
] as const;
export type CloudActionName = (typeof CHUNK_ACTION_GROUPS)[number][1][number];
type DuplicateAcrossChunks<Groups extends readonly (readonly [unknown, readonly string[]])[], Seen extends string = never> =
  Groups extends readonly [readonly [unknown, infer A extends readonly string[]], ...infer Rest extends readonly (readonly [unknown, readonly string[]])[]]
    ? Extract<A[number], Seen> | DuplicateAcrossChunks<Rest, Seen | A[number]>
    : never;
type _EnsureContractParity = Exclude<CloudActionName, SharedCloudActionName> | Exclude<SharedCloudActionName, CloudActionName> | DuplicateAcrossChunks<typeof CHUNK_ACTION_GROUPS>;
type _AssertNever<T extends never> = T;
export type _CloudContractParityCheck = _AssertNever<_EnsureContractParity>;
const ACTION_CHUNK_LOADERS: Readonly<Record<string, ChunkLoader>> = Object.freeze(
  CHUNK_ACTION_GROUPS.reduce<Record<string, ChunkLoader>>((acc, [loader, actions]) => {
    for (const a of actions) {
      if (Object.hasOwn(acc, a)) throw new Error(`Duplicate cloud action registration: ${a}`);
      acc[a] = loader;
    }
    return acc;
  }, {}),
);
export const REGISTERED_CLOUD_ACTIONS: readonly CloudActionName[] = Object.freeze(Object.keys(ACTION_CHUNK_LOADERS) as CloudActionName[]);
async function assertRouterAuthLevel(
  action: CloudActionName,
  ctx: CloudRequestContext,
  payload: Record<string, unknown>,
  now: number,
): Promise<void> {
  const authLevel: CloudActionAuthLevel = CLOUD_ACTION_META[action].authLevel;
  switch (authLevel) {
    case "public":
      return;
    case "buyer":
      if (!ctx.openid || ctx.app !== "mp-buyer") {
        throw new AppError(ERROR_CODES.FORBIDDEN, "当前端无权调用买家接口，请在买家小程序内打开");
      }
      return;
    case "weaver":
      if (!ctx.openid || ctx.app !== "mp-weaver") {
        throw new AppError(ERROR_CODES.FORBIDDEN, "当前端无权调用织女接口，请在织女小程序内打开");
      }
      return;
    case "reviewer":
      await requireReviewerSession(ctx, payload, now);
      return;
    case "admin_or_workstation":
      await requireAdminSession(ctx, now);
      return;
    case "admin_only":
      await requireAdminSession(ctx, now);
      if (parseAdminJwtExtraClaims(ctx.adminToken).deviceId) {
        throw new AppError(ERROR_CODES.FORBIDDEN, "设备工作站凭证无权调用仅限人工运营的管理接口");
      }
      return;
    case "webhook":
      assertNotMiniProgramClient(ctx);
      if (ctx.invocationSource !== "http_gateway" && ctx.invocationSource !== "internal") {
        throw new AppError(ERROR_CODES.FORBIDDEN, "外部回调仅允许经 HTTP 网关或内部通道调用");
      }
      return;
    case "cron":
      await assertCronCaller(ctx, now);
      return;
    default: {
      const exhaustive: never = authLevel;
      throw new AppError(ERROR_CODES.FORBIDDEN, `Unknown authLevel: ${String(exhaustive)}`);
    }
  }
}
export async function dispatchCloudAction(
  ctx: CloudRequestContext,
  action: string,
  payload: Record<string, unknown> = {},
  opts?: { clientMeta?: unknown },
): Promise<ApiResponse & { serverMeta?: ServerProtocolMeta }> {
  const now = ctx.nowUtcMs ?? Date.now();
  const requestId = `req_${now.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const bankCryptoSecret = ctx.bankCryptoSecret ?? process.env.WXTZ_BANK_CRYPTO_KEY;
  let parsedClientMeta: ReturnType<typeof parseClientProtocolMeta>;
  try {
    parsedClientMeta = parseClientProtocolMeta(opts?.clientMeta);
    const serverMeta = parsedClientMeta !== undefined ? buildServerProtocolMeta(parsedClientMeta.epoch) : undefined;
    if (parsedClientMeta !== undefined && parsedClientMeta.epoch < MIN_SUPPORTED_CONTRACT_EPOCH) {
      return {
        ok: false,
        code: ERROR_CODES.UPGRADE_REQUIRED,
        message: "当前客户端版本过旧，请更新后再试",
        requestId,
        ...(serverMeta ? { serverMeta } : {}),
      };
    }
    const loader = Object.hasOwn(ACTION_CHUNK_LOADERS, action) ? ACTION_CHUNK_LOADERS[action] : undefined;
    if (!loader) throw new AppError(ERROR_CODES.NOT_FOUND, `Unknown cloud action: ${action}`);
    if (payload !== undefined && payload !== null && (typeof payload !== "object" || Array.isArray(payload))) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请求载荷 payload 必须为对象");
    }
    const normalizedPayload = (payload ?? {}) as Record<string, unknown>;
    const typedAction = action as CloudActionName;
    await assertRouterAuthLevel(typedAction, ctx, normalizedPayload, now);
    const validatedPayload = validateCloudActionPayload(typedAction, normalizedPayload, parsedClientMeta?.epoch ?? CONTRACT_EPOCH);
    const routes = await loader();
    const handler = Object.hasOwn(routes, action) ? routes[action] : undefined;
    if (!handler) throw new AppError(ERROR_CODES.NOT_FOUND, `Unknown cloud action: ${action}`);
    const data = await handler({ ctx, now, bankCryptoSecret, requestId, legalEntityId: ctx.legalEntityId }, validatedPayload);
    return serverMeta ? { ok: true, data, serverMeta } : { ok: true, data };
  } catch (err: unknown) {
    const serverMeta = parsedClientMeta !== undefined ? buildServerProtocolMeta(parsedClientMeta.epoch) : undefined;
    if (err instanceof AppError) {
      if (ctx.invocationSource === "timer") {
        console.error(JSON.stringify({ level: "error", service: "wxtz-api", requestId, action, source: "timer", code: err.code, message: err.message }));
      }
      const authLvl = Object.hasOwn(CLOUD_ACTION_META, action) ? CLOUD_ACTION_META[action as CloudActionName].authLevel : undefined;
      const safeDetails = err.details !== undefined ? sanitizeErrorDetails(err.details, authLvl !== "admin_only" && authLvl !== "admin_or_workstation") : undefined;
      return { ok: false, code: err.code, message: err.message, ...(safeDetails !== undefined ? { details: safeDetails } : {}), requestId, ...(serverMeta ? { serverMeta } : {}) };
    }
    console.error(JSON.stringify({ level: "error", service: "wxtz-api", requestId, action, source: ctx.invocationSource ?? "unknown", code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err), ...(err instanceof Error && err.stack ? { stack: err.stack } : {}) }));
    return { ok: false, code: "INTERNAL_ERROR", message: "系统繁忙，请稍后重试", requestId, ...(serverMeta ? { serverMeta } : {}) };
  }
}
export async function dispatchTypedCloudAction<A extends CloudActionName>(
  ctx: CloudRequestContext,
  action: A,
  payload: CloudActionInput<A>,
  opts?: { clientMeta?: unknown },
): Promise<ApiResponse<CloudActionOutput<A>> & { serverMeta?: ServerProtocolMeta }> {
  return (await dispatchCloudAction(ctx, action, payload as Record<string, unknown>, opts)) as ApiResponse<CloudActionOutput<A>> & { serverMeta?: ServerProtocolMeta };
}