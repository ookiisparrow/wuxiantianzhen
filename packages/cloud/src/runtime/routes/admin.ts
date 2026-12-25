import { AppError, ERROR_CODES, asPackageId, asPhotoReviewId, asRefundId, asSettlementBatchId, asSkuCode, asTicketId, asUserId, type DoudianAddrSyncState } from "@wxtz/shared";
import { getAnalyticsSummaryFast } from "../../kit/analytics.ts";
import { getTypedConfig, resolveDispatchWindow } from "../../kit/config.ts";
import { sanitizeUserForClient } from "../../kit/crypto.ts";
import {
  allowEmptyString, optionalBoolean, optionalBoundedInt, optionalEnum, optionalInt,
  optionalPositiveInt, optionalString, optionalStringArray, requireBoolean,
  requireEnum, requirePlainObject, requireString,
} from "../../kit/parse.ts";
import * as adminConsole from "../../services/adminConsoleService.ts";
import * as adminSession from "../../services/adminSessionService.ts";
import * as mall from "../../services/buyerMall.ts";
import * as catalog from "../../services/catalogAdmin.ts";
import * as dispatch from "../../services/dispatch.ts";
import * as douyin from "../../services/douyinCsv.ts";
import * as fulfillment from "../../services/fulfillment.ts";
import * as funnelSvc from "../../services/funnel.ts";
import * as governance from "../../services/governance.ts";
import * as supply from "../../services/supplyAndPayout.ts";
import { recordAdminAudit, signAdminJwt, type AdminTokenPayload } from "../adminJwt.ts";
import { adminDispatchRoutes } from "./adminDispatch.ts";
import { adminHealthRoutes } from "./adminHealth.ts";
import { invalidateBuyerCatalogCache } from "./buyer.ts";
import {
  assertLoginNotRateLimited, assertNotMiniProgramClient, clearLoginFailures, computePasscodeFingerprint,
  constantTimePasscodeMatch, markAdminDeviceRevoked, recordLoginFailure, requireAdminSession, type AuditedAdminResult,
} from "./guards.ts";
import { getConfigString, resolveReviewPhotos } from "./helpers.ts";
import type { CloudRequestContext, RouteContext } from "./types.ts";
import { defineRoutes } from "./types.ts";

type RC = RouteContext;
type P = Record<string, unknown>;
type DB = CloudRequestContext["db"];
const reqS = <T extends object, K extends keyof T & string>(p: T, k: K, max = 80) => requireString(p[k], k, max);
const optS = <T extends object, K extends keyof T & string>(p: T, k: K, max = 64) => optionalString(p[k], k, max);
const optB = <T extends object, K extends keyof T & string>(p: T, k: K) => optionalBoolean(p[k], k);
const optI = <T extends object, K extends keyof T & string>(p: T, k: K) => optionalInt(p[k], k);
const optPI = <T extends object, K extends keyof T & string>(p: T, k: K) => optionalPositiveInt(p[k], k);
const optBI = <T extends object, K extends keyof T & string>(p: T, k: K, min: number, max: number) => optionalBoundedInt(p[k], k, min, max);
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
const catalogUpsert = <D extends { _id: string }, TP, Pay = P>(action: string, parse: (raw: Pay) => TP, run: (db: DB, body: TP, now: number) => Promise<D>, describe: (doc: D) => string) =>
  auditedCall<D, Pay>(action, ({ ctx, now }, p) => { requirePlainObject(p, "payload"); return run(ctx.db, parse(p), now); }, describe, (r) => r._id);
const pubUpsert = <D extends { _id: string }, TP, Pay = P>(action: string, parse: (raw: Pay) => TP, run: (db: DB, body: TP, now: number) => Promise<D>, describe: (doc: D) => string) =>
  catalogUpsert<D, TP, Pay>(action, parse, async (db, b, now) => { const doc = await run(db, b, now); invalidateBuyerCatalogCache(db); return doc; }, describe);
const optPasscodeFp = (ctx: CloudRequestContext) => {
  const exp = adminSession.resolveExpectedAdminPasscode(ctx.adminPasscode);
  return { expected: exp, passcodeFp: exp.length >= 8 ? computePasscodeFingerprint(exp, ctx.adminJwtSecret) : undefined };
};
const loadSettings = (ctx: CloudRequestContext, now: number) =>
  adminSession.buildSettingsSnapshot(ctx.db, {
    now, legalEntityId: ctx.legalEntityId, wxpayMchId: ctx.wxpayMchId,
    bagStickers: catalog.listBagStickerInventoryAndLowStock(ctx.db, { nowUtcMs: now }),
    computeMonthSalesFen: (legalEntityId) => governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId),
  }).then(async (snap) => ({ ...snap, bagStickers: await snap.bagStickers }));

export const routes = defineRoutes({
  "admin.login": async ({ ctx, now }, p) => {
    assertNotMiniProgramClient(ctx);
    const { expected, passcodeFp } = optPasscodeFp(ctx);
    if (!passcodeFp) throw new AppError(ERROR_CODES.FORBIDDEN, "未配置运营登录口令（WXTZ_ADMIN_PASSCODE 需至少 8 位），禁止签发管理凭证");
    return adminSession.loginAdminSession(ctx.db, {
      p, now, expectedPasscode: expected, passcodeFp,
      assertNotRateLimited: (sub) => assertLoginNotRateLimited(ctx, "admin", sub, now),
      checkPasscode: (passcode) => constantTimePasscodeMatch(passcode, expected),
      onFailure: (sub) => recordLoginFailure(ctx, "admin", sub, now), onSuccess: (sub) => clearLoginFailures("admin", sub),
      onDeviceRevoked: (id) => markAdminDeviceRevoked(ctx.db, id), signJwt: (claims) => signAdminJwt(claims, ctx.adminJwtSecret),
      recordAudit: (a) => recordAdminAudit(ctx.db, { ...a, action: "admin.login", nowUtcMs: now }),
    });
  },
  "admin.refreshSession": async ({ ctx, now }, p) => {
    assertNotMiniProgramClient(ctx);
    const deviceId = reqS(p, "deviceId", 64), refreshToken = reqS(p, "refreshToken", 256);
    if (!/^dev_[a-f0-9]{8,32}$/.test(deviceId)) throw new AppError(ERROR_CODES.FORBIDDEN, "设备会话编号非法，请重新登录");
    const rateKey = `refresh:${deviceId}`, { expected, passcodeFp } = optPasscodeFp(ctx);
    assertLoginNotRateLimited(ctx, "admin", rateKey, now);
    const rotated = await adminSession.rotateAdminDeviceSession(ctx.db, {
      deviceId, refreshToken, now, expectedPasscodeLength: expected.length, expectedPasscodeFp: passcodeFp,
      hasPasscodeConfig: ctx.adminPasscode !== undefined || process.env.WXTZ_ADMIN_PASSCODE !== undefined, isProd: process.env.NODE_ENV === "production",
      onFailure: () => recordLoginFailure(ctx, "admin", rateKey, now), onSuccess: () => clearLoginFailures("admin", rateKey),
    });
    return { token: signAdminJwt(rotated.claims, ctx.adminJwtSecret), expiresAt: rotated.expiresAt, sub: rotated.sub, deviceId: rotated.deviceId, refreshToken: rotated.refreshToken, refreshExpiresAt: rotated.refreshExpiresAt };
  },
  "admin.issueDeviceSession": auditedAdmin("issueDeviceSession", ({ ctx, now }, p, adm) =>
    adminSession.issueDeviceSessionWorkflow(ctx.db, { p, adminSub: adm.sub, now, passcodeFp: optPasscodeFp(ctx).passcodeFp, onDeviceRevoked: (id) => markAdminDeviceRevoked(ctx.db, id), signJwt: (claims) => signAdminJwt(claims, ctx.adminJwtSecret) }),
  ),
  "admin.listDeviceSessions": adminRead(({ ctx, now }) => adminSession.listSanitizedDeviceSessions(ctx.db, now)),
  "admin.revokeDeviceSession": auditedAdmin("revokeDeviceSession", ({ ctx, now }, p) =>
    adminSession.revokeDeviceSessionWorkflow(ctx.db, { p, now, onDeviceRevoked: (id) => markAdminDeviceRevoked(ctx.db, id) }),
  ),
  "admin.getSettingsSnapshot": adminRead(({ ctx, now }) => loadSettings(ctx, now)),
  "admin.updateSettings": auditedAdmin("updateSettings", async ({ ctx, now }, p, adm) => {
    const { updatedSections } = await adminSession.updateAdminSettings(ctx.db, { body: requirePlainObject(p, "payload"), adminSub: adm.sub, now, fallbackLegalEntityId: ctx.legalEntityId });
    return { data: { updatedSections, snapshot: await loadSettings(ctx, now) }, targetId: updatedSections.join(","), summary: `更新系统配置分区：${updatedSections.join("、")}` };
  }),
  "admin.recordBagStickerReplenish": auditedAdmin("recordBagStickerReplenish", async ({ ctx, now }, p, adm) => {
    const res = await catalog.recordBagStickerReplenishment(ctx.db, { weaverId: asUserId(reqS(p, "weaverId")), mode: requireEnum(p.mode, "mode", ["solo", "yarn"] as const), qty: optBI(p, "qty", 1, 500), note: optS(p, "note", 300), batchId: optS(p, "batchId", 80), idempotencyKey: optS(p, "idempotencyKey", 120), operatorId: adm.sub, nowUtcMs: now });
    return { data: res, targetId: res.batchId, summary: `登记织女 ${res.weaverNo} 袋码补寄 (${res.mode}) ${res.createdCount} 枚，批次 ${res.batchId}${res.idempotentReplay ? "（幂等重放）" : ""}` };
  }),
  "admin.overview": adminRead(({ ctx, now }) => adminConsole.getAdminOverviewData(ctx.db, {
    now, envStage: ctx.envStage, envId: ctx.envId, legalEntityId: ctx.legalEntityId, loadDoudianDispatchGroups: () => douyin.buildDoudianDispatchQueue(ctx.db),
    computeMonthSalesFen: (legalEntityId) => governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId), resolveReviewPhotos: (reviews) => resolveReviewPhotos(ctx, reviews),
  })),
  "admin.shipStarterKit": auditedCall("shipStarterKit", ({ ctx, now }, p) => funnelSvc.shipStarterKitToWeaver(ctx.db, { userId: asUserId(reqS(p, "userId")), trackingNo: reqS(p, "trackingNo", 64), carrier: optS(p, "carrier", 32), costFen: optI(p, "costFen"), nowUtcMs: now }), (r) => `寄发平台自备开工套装给 ${r.userId}，单号 ${r.starterKitTrackingNo}`, (r) => r._id),
  "admin.funnelPassPortfolio": auditedAdmin("funnelPassPortfolio", async ({ ctx, now }, p, adm) => {
    const userId = asUserId(reqS(p, "userId")), { approvedCount, funnelId } = await fulfillment.approveFunnelPortfolioReviews(ctx.db, { userId, adminSub: adm.sub, now });
    return { data: { approvedCount }, targetId: funnelId, summary: `通过申请织女 ${userId} 历史作品初筛（共审结 ${approvedCount} 单）` };
  }),
  "admin.funnelApproveContract": auditedAdmin("funnelApproveContract", async ({ ctx, now }, p) => {
    const res = await funnelSvc.signContractAndApproveWeaver(ctx.db, { userId: asUserId(reqS(p, "userId")), weaverNo: optS(p, "weaverNo", 32), contractVersion: optS(p, "contractVersion") ?? (await getConfigString(ctx.db, "legal", "contractVersion")), dailyCapacityMin: optPI(p, "dailyCapacityMin") ?? 240, nowUtcMs: now });
    return { data: sanitizeUserForClient(res), targetId: res._id, summary: `确认实物考级终验与合作协议签署 (${res.contractVersion})，正式开通织女 ${res.weaverNo}` };
  }),
  "admin.funnelSampleInspect": auditedCall("funnelSampleInspect", ({ ctx, now }, p) => funnelSvc.recordPhysicalSampleInspection(ctx.db, { userId: asUserId(reqS(p, "userId")), trackingNo: reqS(p, "trackingNo", 64), passed: requireBoolean(p.passed, "passed"), nowUtcMs: now, shippingModeConfirmed: optE(p, "shippingModeConfirmed", ["auto_pickup", "self_dropoff"] as const) }), (r, p) => `登记实物寄样验收 ${r.userId}（单号 ${p.trackingNo}）-> ${p.passed ? "通过" : "不通过"} (${r.stage})`, (r) => r._id),
  "admin.funnelReleaseWaitCapacity": auditedCall("funnelReleaseWaitCapacity", ({ ctx, now }, p) => funnelSvc.releaseWaitCapacityToContract(ctx.db, { userId: asUserId(reqS(p, "userId")), nowUtcMs: now }), (r) => `放行供需等候池织女 ${r.userId} 进入待签约阶段`, (r) => r._id),
  "admin.funnelPassTrialPhotos": auditedCall("funnelPassTrialPhotos", ({ ctx, now }, p) => funnelSvc.passTrialPhotosToSampleInspect(ctx.db, asUserId(reqS(p, "userId")), now), (r) => `通过申请织女 ${r.userId} 试钩拍照审核，进入实物寄样阶段`, (r) => r._id),
  "admin.arbitratePhotoReview": auditedCall("arbitratePhotoReview", ({ ctx, now }, p, adm) => fulfillment.adminArbitratePhotoReview(ctx.db, { reviewId: asPhotoReviewId(reqS(p, "reviewId")), adminUserId: adm.sub, approve: requireBoolean(p.approve, "approve"), notifyPort: ctx.ports.notify, nowUtcMs: now, rejectPartTags: p.rejectPartTags !== undefined ? optionalStringArray(p.rejectPartTags, "rejectPartTags", 10, 64) : undefined, rejectReason: optS(p, "rejectReason", 300) }), (r, p) => `10秒仲裁审照单 ${p.reviewId} -> ${r.reviewStatus}`, (_r, p) => String(p.reviewId)),
  "admin.upsertReviewer": auditedCall("upsertReviewer", ({ ctx, now }, p) => fulfillment.upsertReviewerAccount(ctx.db, { username: reqS(p, "username", 64), displayName: reqS(p, "displayName", 64), password: optS(p, "password", 128), status: optE(p, "status", ["active", "disabled"] as const), boundUserId: p.boundUserId !== undefined ? allowEmptyString(p.boundUserId, "boundUserId", "", 80) : undefined, nowUtcMs: now }), (r) => `维护审核员账号 ${r.username} (${r.displayName}) [${r.status}]`, (r) => r._id),
  "admin.listReviewers": adminRead(({ ctx }, p) => adminConsole.listReviewerAccounts(ctx.db, optBI(p, "limit", 1, 200) ?? 100)),
  "admin.reassignManualHold": auditedCall("reassignManualHold", ({ ctx, now }, p) => { const targetWeaverId = optS(p, "targetWeaverId", 80); return catalog.reassignManualHoldPackage(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), targetWeaverId: targetWeaverId ? asUserId(targetWeaverId) : undefined, logisticsPort: ctx.ports.logistics, nowUtcMs: now }); }, (r, p) => (p.targetWeaverId ? `异常包裹 ${r.package._id} 定向改派给织女 ${p.targetWeaverId}` : `异常包裹 ${r.package._id} 重置回公共派单池`), (r) => r.package._id),
  "admin.releaseManualHold": auditedCall("releaseManualHold", ({ ctx, now }, p, adm) => catalog.releaseManualHoldPackage(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), adminUserId: adm.sub, reason: optS(p, "reason", 300), nowUtcMs: now }), (r) => `人工核实原位放行暂挂包裹 ${r.package._id} -> ${r.package.status}`, (r) => r.package._id),
  "admin.listTickets": adminRead(({ ctx }, p) => { const userId = optS(p, "userId", 80); return governance.listTickets(ctx.db, { status: optE(p, "status", ["open", "processing", "resolved"] as const), userId: userId ? asUserId(userId) : undefined, role: optE(p, "role", ["buyer", "weaver"] as const), limit: optBI(p, "limit", 1, 200) ?? 100 }); }),
  "admin.resolveTicket": auditedCall("resolveTicket", ({ ctx, now }, p, adm) => governance.replyAndResolveTicket(ctx.db, { ticketId: asTicketId(reqS(p, "ticketId")), handlerId: adm.sub, reply: allowEmptyString(p.reply, "reply", "", 2000), nextStatus: optE(p, "nextStatus", ["processing", "resolved"] as const), nowUtcMs: now }), (r) => `处理工单 ${r._id} -> ${r.status}`, (r) => r._id),
  "admin.setConfig": auditedAdmin("setConfig", async ({ ctx, now }, p, adm) => {
    const prepared = adminSession.prepareSetConfigInput(p), res = await catalog.upsertSystemConfig(ctx.db, prepared.key, prepared.value, adm.sub, now);
    if (prepared.syncedRecruitRegions) await catalog.upsertSystemConfig(ctx.db, "recruit", { activeRecruitRegions: prepared.syncedRecruitRegions }, adm.sub, now);
    return { data: res, targetId: res._id, summary: `更新系统动态配置项 ${res._id}` };
  }),
  "admin.getConfig": adminRead(({ ctx }, p) => catalog.getSystemConfig(ctx.db, reqS(p, "key"))),
  "admin.generateBagStickers": auditedAdmin("generateBagStickers", async ({ ctx, now }, p) => {
    const args = adminConsole.parseGenerateBagStickersArgs(p, now), res = await catalog.generateBagStickerBatch(ctx.db, args);
    return { data: res, targetId: res.batchId, summary: `为织女 ${args.weaverId} 生成封袋贴纸批次 ${res.batchId} (${res.createdCount} 张)` };
  }),
  "admin.listWeaverUnusedBagStickers": adminRead(({ ctx }, p) => catalog.listWeaverUnusedBagStickers(ctx.db, { weaverId: asUserId(reqS(p, "weaverId", 80)), limit: optBI(p, "limit", 1, 100) })),
  "admin.confirmPackageSigned": auditedAdmin("confirmPackageSigned", async ({ ctx, now }, p, adm) => {
    const res = await fulfillment.confirmPackageSigned(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), signedAtMs: optPI(p, "signedAtMs"), operatorId: adm.sub, now });
    return { data: res, targetId: res.packageId, summary: `运营确认包裹 ${res.packageId} 已签收（7天后自动进入待结款）` };
  }),
  "admin.upsertWeaverProfile": auditedAdmin("upsertWeaverProfile", async ({ ctx, now }, p) => {
    const res = await catalog.upsertWeaverProfileService(ctx.db, adminSession.parseUpsertWeaverProfilePayload(requirePlainObject(p, "payload")), { bankCryptoSecret: ctx.bankCryptoSecret ?? process.env.WXTZ_BANK_CRYPTO_KEY, now });
    invalidateBuyerCatalogCache(ctx.db);
    return { data: { user: sanitizeUserForClient(res.user), address: res.address, stockCount: res.stockCount }, targetId: res.user._id, summary: `维护织女档案 ${res.user.weaverNo ?? res.user._id}（${res.user.realName ?? res.user.nickname ?? ""} · ${res.user.pool ?? "mp"}）` };
  }),
  "admin.manageWeaverStatus": auditedAdmin("manageWeaverStatus", async ({ ctx, now }, p) => {
    const res = await governance.adminManageWeaverStatus(ctx.db, { userId: asUserId(reqS(p, "userId")), clearPenaltyPause: optB(p, "clearPenaltyPause"), penaltyPauseUntil: optI(p, "penaltyPauseUntil"), creditScore: optBI(p, "creditScore", 0, 130), acceptingOrders: optB(p, "acceptingOrders"), now });
    invalidateBuyerCatalogCache(ctx.db);
    return { data: sanitizeUserForClient(res), targetId: res._id, summary: `调整织女 ${res.weaverNo ?? res._id} 治理状态（信用分 ${res.creditScore}，接单 ${res.acceptingOrders ? "开" : "关"}）` };
  }),
  "admin.liveSafeStockPlan": adminRead(({ ctx, now }, p) => adminConsole.computeLiveSafeStockPlanSnapshot(ctx.db, {
    horizonDays: optBI(p, "horizonDays", 1, 90), doudianShopId: optS(p, "doudianShopId", 32), shareWeights: p.shareWeights,
    fallbackLegalEntityId: ctx.legalEntityId, now, computeMonthSalesFen: (legalEntityId) => governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId),
  })),
  "admin.holdPackage": auditedAdmin("holdPackage", async ({ ctx, now }, p, adm) => {
    const packageId = asPackageId(reqS(p, "packageId")), reason = optS(p, "reason", 200), res = await catalog.holdPackageByAdmin(ctx.db, { packageId, reason, operatorId: adm.sub, nowUtcMs: now });
    return { data: res, targetId: packageId, summary: `手动暂挂包裹 ${packageId}（manual_hold）${reason ? `：${reason}` : ""}` };
  }),
  "admin.setAlertWebhook": auditedAdmin("setAlertWebhook", async ({ ctx, now }, p, adm) => {
    const { view, cleared } = await adminSession.updateAlertWebhookConfig(ctx.db, { rawUrl: p.url, rawEnabled: p.enabled, now, adminSub: adm.sub });
    return { data: view, targetId: "alertWebhook", summary: cleared ? "已清空云端手机告警 Webhook" : `已更新云端手机告警 Webhook（enabled=${view.enabled}, hasUrl=${view.hasUrl}）` };
  }),
  "admin.releaseCoolingPackage": auditedAdmin("releaseCoolingPackage", async ({ ctx, now }, p) => {
    const packageId = asPackageId(reqS(p, "packageId"));
    const tick = await adminConsole.releaseCoolingPackageForDispatch(ctx.db, {
      packageId, now,
      runDispatchTick: async () => {
        const dc = await getTypedConfig(ctx.db, "dispatch"), dw = resolveDispatchWindow(dc);
        return dispatch.dispatchPoolTick(ctx.db, { nowUtcMs: now, ...(typeof dc.miniappHorizonDays === "number" ? { mpHorizonDays: dc.miniappHorizonDays } : {}), ...(typeof dc.douyinHorizonDays === "number" ? { liveHorizonDays: dc.douyinHorizonDays } : {}), ...(dw ? { dispatchWindow: dw } : {}) });
      },
    });
    return { data: { packageId, dispatchedCount: tick.dispatchedCount, tick }, targetId: packageId, summary: `放行包裹 ${packageId} 冷静期并立即派单 (${tick.dispatchedCount})` };
  }),
  "admin.promoteWeaverPool": auditedAdmin("promoteWeaverPool", async ({ ctx, now }, p) => {
    const pool = requireEnum(p.pool, "pool", ["live", "mp"] as const), doc = await catalog.promoteWeaverPoolService(ctx.db, { userId: asUserId(reqS(p, "userId")), pool, doudianShopId: optS(p, "doudianShopId", 32), markSynced: optB(p, "markSynced"), now });
    return { data: sanitizeUserForClient(doc), targetId: doc._id, summary: `切换织女 ${doc.weaverNo ?? doc._id} 至 ${pool} 排产池` };
  }),
  "admin.syncWeaverDoudianAddress": auditedAdmin("syncWeaverDoudianAddress", async ({ ctx, now }, p) => {
    const state: DoudianAddrSyncState = requireEnum(p.state, "state", ["pending_sync", "synced", "dirty_addr_changed", "cold_evicted", "retired"] as const);
    const doc = await catalog.syncWeaverDoudianAddressService(ctx.db, { userId: asUserId(reqS(p, "userId")), state, doudianShopId: optS(p, "doudianShopId", 32), fallbackCarrierTag: optS(p, "fallbackCarrierTag", 16), markAddressDeleted: optB(p, "markAddressDeleted"), now });
    return { data: sanitizeUserForClient(doc), targetId: doc._id, summary: `抖店地址态更新 ${doc.weaverNo ?? doc._id} (${doc.doudianAddressAlias ?? ""}) -> ${state}` };
  }),
  "admin.checkWeaverAddressDeletePreflight": adminRead(async ({ ctx }, p) => {
    const rawUserId = optS(p, "userId", 80);
    let userId = rawUserId ? asUserId(rawUserId) : undefined;
    const rawNo = optS(p, "weaverNo", 64), weaverNo = rawNo ? rawNo.toUpperCase() : undefined;
    if (!userId && weaverNo) { userId = await adminConsole.findWeaverUserIdByNo(ctx.db, weaverNo); if (!userId) return { userId: "", weaverNo, userExists: false, canDelete: false, reason: "weaver_not_found", inFlightPackageIds: [], inFlightByStatus: {}, blockingShopIds: [] }; }
    if (!userId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请提供 userId 或 weaverNo");
    return catalog.checkWeaverAddressDeletePreflight(ctx.db, { userId, doudianShopId: optS(p, "doudianShopId", 32), allowDirtyAddressReplace: optB(p, "allowDirtyAddressReplace") });
  }),
  "admin.exportSupplierYarnCsv": auditedCall("exportSupplierYarnCsv", ({ ctx, now }, p) => supply.exportSupplierCsvAndMarkDispatched(ctx.db, { weekKey: reqS(p, "weekKey", 32), nowUtcMs: now }), (r) => `导出江浙沪主供应商线材单 ${r.exportedClaimCount} 笔并标为 dispatched`, (r) => r.exportBatchId),
  "admin.redownloadSupplierYarnCsv": auditedCall("redownloadSupplierYarnCsv", ({ ctx }, p) => supply.redownloadSupplierYarnCsv(ctx.db, reqS(p, "exportBatchId")), (r) => `重新下载线材供应商批次 ${r.exportBatchId} CSV（${r.exportedClaimCount} 笔）`, (r) => r.exportBatchId),
  "admin.exportBankPayoutCsv": auditedCall("exportBankPayoutCsv", async ({ ctx, now, bankCryptoSecret }, p) => { const es = optB(p, "excelSafeBankCard"); return supply.createSettlementBatchAndExportBankCsv(ctx.db, now, bankCryptoSecret, await getConfigString(ctx.db, "finance", "legalEntityId", ctx.legalEntityId), es !== undefined ? { excelSafeBankCard: es } : undefined); }, (r) => `生成14天网银批量结款单 ${r.payeeCount} 人，总额 ${r.totalAmountFen} 分`, (r) => r.batchId),
  "admin.redownloadBankPayoutCsv": auditedCall("redownloadBankPayoutCsv", ({ ctx, bankCryptoSecret }, p) => supply.redownloadBankPayoutCsv(ctx.db, { batchId: asSettlementBatchId(reqS(p, "batchId")), bankCryptoSecret, excelSafeBankCard: optB(p, "excelSafeBankCard") }), (r) => `重新下载网银结款批次 ${r.batchId} CSV（${r.payeeCount} 人，总额 ${r.totalAmountFen} 分）`, (r) => r.batchId),
  "admin.voidSettlementBatch": auditedCall("voidSettlementBatch", ({ ctx, now }, p) => supply.voidSettlementBatch(ctx.db, { batchId: asSettlementBatchId(reqS(p, "batchId")), reason: reqS(p, "reason", 500), now }), (r, p) => `作废未打款结款批次 ${r._id}：${p.reason}`, (r) => r._id),
  "admin.confirmBankPayoutPaid": auditedAdmin("confirmBankPayoutPaid", async ({ ctx, now }, p) => {
    const { batchId, failedWeaverIds, failReasons } = adminConsole.parseConfirmBankPayoutPaidArgs(p);
    const res = await supply.confirmSettlementBatchPaid(ctx.db, batchId, now, failedWeaverIds !== undefined || failReasons !== undefined ? { failedWeaverIds, failReasons } : undefined);
    return { data: res, targetId: batchId, summary: `确认结款批次汇出完成：成功 ${res.paidPayees} 人 / 失败 ${res.failedPayees} 人 / ${res.settledPackages} 包` };
  }),
  "admin.resolveRefund": auditedCall("resolveRefund", ({ ctx, now }, p, adm) => mall.resolvePendingRefundByAdmin(ctx.db, { refundId: asRefundId(reqS(p, "refundId")), adminUserId: adm.sub, approve: requireBoolean(p.approve, "approve"), paymentPort: ctx.ports.payment, logisticsPort: ctx.ports.logistics, nowUtcMs: now }), (r, p) => `${p.approve ? "同意" : "驳回"}退款单 ${r._id} (${r.trigger}) -> ${r.status}`, (r) => r._id),
  "admin.recordDouyinReturnAtStation": auditedCall("recordDouyinReturnAtStation", ({ ctx, now }, p, adm) => mall.recordDouyinReturnAtStation(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), adminUserId: adm.sub, advanceRatioBp: optI(p, "advanceRatioBp"), advanceFen: optPI(p, "advanceFen"), reason: optS(p, "reason", 500), nowUtcMs: now }), (r) => `抖店7天退回平台站点 ${r.refund.packageId}，先付织女 ${r.advanceFen} 分，待重售尾款 ${r.remainingBalanceFen} 分`, (r) => r.refund._id),
  "admin.completeReturnStationResale": auditedCall("completeReturnStationResale", ({ ctx, now }, p, adm) => mall.completeReturnStationResale(ctx.db, { refundId: asRefundId(reqS(p, "refundId")), adminUserId: adm.sub, resaleOrderId: reqS(p, "resaleOrderId"), resalePriceFen: optI(p, "resalePriceFen"), nowUtcMs: now }), (r) => `退货站点重售 (${r.refund.resaleOrderId})，补付织女尾款 ${r.paidBalanceFen} 分`, (r) => r.refund._id),
  "admin.recordPackageLogisticsLoss": auditedCall("recordPackageLogisticsLoss", ({ ctx, now }, p, adm) => mall.recordPackageLogisticsLoss(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), adminUserId: adm.sub, buyerRefundFen: optI(p, "buyerRefundFen"), reason: optS(p, "reason", 500), paymentPort: ctx.ports.payment, nowUtcMs: now }), (r) => `包裹 ${r.packageId} 快递丢件先结织女全额工价，立项快递理赔`, (r) => r._id),
  "admin.recordCourierClaimRecovery": auditedCall("recordCourierClaimRecovery", ({ ctx, now }, p, adm) => mall.recordCourierClaimRecovery(ctx.db, { refundId: asRefundId(reqS(p, "refundId")), adminUserId: adm.sub, claimedFen: optPI(p, "claimedFen"), claimRefNo: optS(p, "claimRefNo", 80), writeOff: optB(p, "writeOff"), nowUtcMs: now }), (r) => `快递丢件理赔结案 ${r._id} -> ${r.courierClaimStatus} (${r.courierClaimedFen ?? 0} 分)`, (r) => r._id),
  "admin.upsertYarn": catalogUpsert("upsertYarn", adminSession.parseUpsertYarnPayload, (db, b) => catalog.upsertYarnCatalogItem(db, b), (r) => `维护线材/辅料目录 ${r._id} (${r.name})`),
  "admin.upsertPatternModule": catalogUpsert("upsertPatternModule", adminSession.parseUpsertPatternModulePayload, (db, b, now) => catalog.upsertPatternModule(db, b, now), (r) => `维护可拼装图解部件 ${r._id} (${r.name})`),
  "admin.upsertPattern": catalogUpsert("upsertPattern", adminSession.parseUpsertPatternPayload, (db, b, now) => catalog.upsertPattern(db, b, now), (r) => `维护歌词式图解 ${r._id} (款号 ${r.skuCode})`),
  "admin.upsertStyle": pubUpsert("upsertStyle", adminSession.parseUpsertStylePayload, (db, b, now) => catalog.upsertStyleWithBom(db, b, now), (r) => `维护款式与克重BOM ${r._id} (材料费 ${r.materialCostFen} 分 / 计提 ${r.yarnPoolAccrualFen} 分)`),
  "admin.bindStyleDoudianProduct": auditedAdmin("bindStyleDoudianProduct", async ({ ctx }, p) => {
    const doudianProductId = p.doudianProductId !== undefined ? allowEmptyString(p.doudianProductId, "doudianProductId", "") : undefined, autoSyncDoudianStock = optB(p, "autoSyncDoudianStock");
    const doc = await catalog.bindStyleDoudianProduct(ctx.db, { skuCode: asSkuCode(reqS(p, "skuCode", 64)), ...(doudianProductId !== undefined ? { doudianProductId } : {}), ...(autoSyncDoudianStock !== undefined ? { autoSyncDoudianStock } : {}) });
    invalidateBuyerCatalogCache(ctx.db);
    return { data: doc, targetId: doc._id, summary: `绑定款式 ${doc._id} 抖店商品 (${doc.doudianProductId ?? "未绑定"}) · 自动补库=${doc.autoSyncDoudianStock === true ? "开" : "关"}` };
  }),
  "admin.upsertProduct": pubUpsert("upsertProduct", adminSession.parseUpsertProductPayload, (db, b, now) => catalog.upsertProduct(db, b, now), (r) => `维护上架商品 ${r._id} (${r.title})`),
  "admin.listCatalogStudioAssets": adminRead(({ ctx }) => catalog.listCatalogStudioAssets(ctx.db)),
  "admin.publishUnifiedCatalogItem": auditedAdmin("publishUnifiedCatalogItem", async ({ ctx, now }, p) => {
    const parsed = adminSession.parsePublishUnifiedCatalogPayload(requirePlainObject(p, "payload")), published = await catalog.publishUnifiedCatalogItem(ctx.db, parsed.input, now);
    invalidateBuyerCatalogCache(ctx.db);
    const data = await adminConsole.computePublishedCatalogStockAllocation(ctx.db, { now, horizonDays: parsed.horizonDays, doudianShopId: parsed.doudianShopId, fallbackLegalEntityId: ctx.legalEntityId, published, computeMonthSalesFen: (legalEntityId) => governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId) });
    return { data, targetId: published.style._id, summary: `一次建品三端同源落库 ${published.style._id} (${published.product._id})，安全初始库存 ${data.initialSafeStock} 件` };
  }),
  "admin.listWeavers": adminRead(({ ctx }) => adminConsole.listWeaversOverview(ctx.db)),
  "admin.toggleStyleEnrollment": auditedAdmin("toggleStyleEnrollment", async ({ ctx, now }, p, adm) => {
    const weaverId = asUserId(reqS(p, "weaverId", 80)), skuCode = asSkuCode(reqS(p, "skuCode", 64)), certified = requireBoolean(p.certified, "certified");
    const nextDoc = await adminSession.toggleStyleEnrollmentRecord(ctx.db, { weaverId, skuCode, certified, adminSub: adm.sub, now });
    invalidateBuyerCatalogCache(ctx.db);
    return { data: nextDoc, targetId: nextDoc._id, summary: `${certified ? "开通" : "撤销"}织女 ${weaverId} 款式 ${skuCode} 认证` };
  }),
  "admin.getRecruitAdminState": adminRead(({ ctx }) => adminConsole.getRecruitAdminStateSnapshot(ctx.db)),
  "admin.getAnalyticsSummary": adminRead(({ ctx, now }, p) => getAnalyticsSummaryFast(ctx.db, now, { forceRefresh: optB(p, "refresh") ?? false })),
  ...adminDispatchRoutes,
  ...adminHealthRoutes,
});
