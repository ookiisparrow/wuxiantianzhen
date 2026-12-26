import { AppError, ERROR_CODES, asFen, asPackageId, asPhotoReviewId, asRefundId, asSettlementBatchId, asSkuCode, asTicketId, asUserId } from "@wxtz/shared";
import type {
  AdminOverviewResponse, AdminSettingsSnapshotView, ClientSafeReviewerView, ClientSafeUserView,
  DoudianAddrSyncState, DoudianListingDraftSpec, PatternDoc, PatternModuleDoc, PatternStep, PhotoReviewDoc,
  ProductDoc, RecruitFunnelDoc, SettlementBatchDoc, StyleDoc, SystemConfigDoc, TicketDoc, UserDoc, YarnCatalogDoc,
} from "@wxtz/shared";
import { getAnalyticsSummaryFast } from "../../kit/analytics.ts";
import { getTypedConfig, resolveDispatchWindow } from "../../kit/config.ts";
import { CLIENT_SAFE_USER_KEYS, sanitizeUserForClient } from "../../kit/crypto.ts";
import {
  allowEmptyString, optionalBoundedInt, optionalStringArray, requireBoolean, requireEnum, requirePlainObject,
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
import { recordAdminAudit, signAdminJwt } from "../adminJwt.ts";
import {
  mapObjects, pick, pickKeys, pickList, pickNumRecord, pickObjRecord, pickOrNull, pickScalars,
  pickStrArr, pickStrRecord, sanitizeAdminBag, sanitizeMaskedCard,
} from "../projection.ts";
import {
  adminDispatchRoutes, adminRead, auditedCall, optB, optE, optI, optPI, optS,
  projectAdminPackage, projectAdminRefund, projectDoudianAddressTodo, projectDoudianDispatchGroup, reqS,
} from "./adminDispatch.ts";
import { adminHealthRoutes } from "./adminHealth.ts";
import { invalidateBuyerCatalogCache } from "./buyer.ts";
import {
  assertLoginNotRateLimited, assertNotMiniProgramClient, auditedAdmin, clearLoginFailures,
  computePasscodeFingerprint, constantTimePasscodeMatch, markAdminDeviceRevoked, recordLoginFailure,
} from "./guards.ts";
import { SAFE_ADDRESS_SPEC, getConfigString, resolveReviewPhotos } from "./helpers.ts";
import type { CloudRequestContext } from "./types.ts";
import { defineRoutes } from "./types.ts";

type P = Record<string, unknown>;
type DB = CloudRequestContext["db"];
const optBI = <T extends object, K extends keyof T & string>(p: T, k: K, min: number, max: number) => optionalBoundedInt(p[k], k, min, max);

const ADMIN_USER_KEYS = [...CLIENT_SAFE_USER_KEYS, "hasBankCard", "bankCardMasked"] as const;
const FUNNEL_ADMIN_SPEC = "_id userId stage silentPool regionCheckPassed ageConfirmed quizAttempts portfolioAttempts portfolioReviewId portfolioRejected portfolioRejectReason examSampleCode trialAttempts trialReviewId trialPassedAt sampleAttempts sampleShippingMode sampleTrackingNo samplePickupWindow samplePickupTaskId samplePickupOrderId samplePickupCode sampleShippedAt samplePickedUpAt sampleReceivedAt sampleInspectResult contractSignedAt contractVersion initialYarnOrderId starterKitStatus starterKitTrackingNo starterKitCarrier starterKitCostFen starterKitShippedAt starterKitReceivedAt exitedAt cycleNo depositStatus depositAmountFen depositRefId cooldownUntil firstOrderPkgId version updatedAt";
const REVIEWER_ADMIN_SPEC = "_id username displayName status tokenVersion boundUserId todayCount todayDate totalCount exquisiteCount passCount rejectCount createdAt updatedAt";
const PHOTO_REVIEW_ADMIN_SPEC = "_id scene targetId weaverId skuCode itemsSummary customEmbroideryText duplicateFlag isCalibrationSample isPublicStandard requiredVotes slaDeadlineAt slaAlertedAt voteCount avgScore scoreSpread status verdict rejectReason finalDecisionBy claimedBy claimedAt claimExpireAt version createdAt decidedAt";

const projectAdminUser = (user: UserDoc): ClientSafeUserView => {
  const base = pickKeys(sanitizeUserForClient(user), ADMIN_USER_KEYS);
  return {
    ...base, roles: pickStrArr(base.roles), tags: pickStrArr(base.tags), restDays: pickStrArr(base.restDays), stockQuota: pickNumRecord(base.stockQuota),
    ...(base.blockedCarriers !== undefined ? { blockedCarriers: pickStrArr(base.blockedCarriers) } : {}),
    ...(base.carrierNoShowCounts !== undefined ? { carrierNoShowCounts: pickNumRecord(base.carrierNoShowCounts) } : {}),
    ...(base.legacyBuyerOpenids !== undefined ? { legacyBuyerOpenids: pickStrArr(base.legacyBuyerOpenids) } : {}),
    ...(base.legacyWeaverOpenids !== undefined ? { legacyWeaverOpenids: pickStrArr(base.legacyWeaverOpenids) } : {}),
    ...(base.legacyUnionids !== undefined ? { legacyUnionids: pickStrArr(base.legacyUnionids) } : {}),
  };
};
const DEVICE_LOGIN_SPEC = "token expiresAt sub deviceId deviceLabel deviceType tokenPreview createdAt refreshToken refreshExpiresAt";
type DeviceLoginData = {
  token: string; expiresAt: number; sub: string; deviceId: string; deviceLabel: string;
  deviceType: "win11_helper" | "chrome_ext"; tokenPreview: string; createdAt: number;
  refreshToken: string; refreshExpiresAt: number; replacedDeviceIds?: string[];
};
const projectDeviceLogin = (res: DeviceLoginData) => ({
  ...pickScalars(res, DEVICE_LOGIN_SPEC),
  ...(res.replacedDeviceIds !== undefined ? { replacedDeviceIds: pickStrArr(res.replacedDeviceIds) } : {}),
});
const projectLoginSession = (res: Awaited<ReturnType<typeof adminSession.loginAdminSession>>) =>
  ("deviceId" in res ? projectDeviceLogin(res) : pickScalars(res, "token expiresAt sub"));
const projectDeviceSession = (d: AdminSettingsSnapshotView["devices"][number]) =>
  pickScalars(d, "deviceId name deviceType sub tokenPreview issuedAt expiresAt lastSeenAt active revoked");
const projectAdminFunnel = (f: RecruitFunnelDoc): RecruitFunnelDoc => pickScalars(f, FUNNEL_ADMIN_SPEC);
const projectAdminReviewer = (r: ClientSafeReviewerView): ClientSafeReviewerView => pickScalars(r, REVIEWER_ADMIN_SPEC);
const projectAdminTicket = (t: TicketDoc): TicketDoc => ({
  ...pickScalars(t, "_id userId role type relatedId content voiceFileId status reply handlerId alertSeverity pushClaimedAt pushedAt version createdAt updatedAt", true),
  photoFileIds: pickStrArr(t.photoFileIds),
});
const projectAdminPhotoReview = (r: PhotoReviewDoc): PhotoReviewDoc => {
  const photoSlots = pickOrNull(r.photoSlots, "frontOnScaleCard sidePlumpness");
  return {
    ...pickScalars(r, PHOTO_REVIEW_ADMIN_SPEC),
    ...(photoSlots ? { photoSlots } : {}),
    photoFileIds: pickStrArr(r.photoFileIds),
    imageHashes: pickStrArr(r.imageHashes),
    ...(r.rejectPartTags !== undefined ? { rejectPartTags: pickStrArr(r.rejectPartTags) } : {}),
  };
};
const projectSettlementBatch = (b: SettlementBatchDoc): SettlementBatchDoc => ({
  ...pickScalars(b, "_id batchDate legalEntityId payeeCount totalAmountFen status createdAt confirmingAt confirmLeaseOwner confirmLeaseExpiresAt paidAt voidedAt voidReason"),
  items: mapObjects(b.items, (it) => ({
    ...pickScalars(it, "weaverId weaverNo realName amountFen status failReason paidAt soleEntity"),
    bankCard: sanitizeMaskedCard(it.bankCard),
    packageIds: pickStrArr(it.packageIds),
    ...(it.entityAmounts !== undefined ? { entityAmounts: Object.fromEntries(Object.entries(pickNumRecord(it.entityAmounts)).map(([k, v]) => [k, asFen(v)] as const)) } : {}),
  })),
});
const KNOWN_CONFIG_VALUE_SPECS: Readonly<Record<string, string>> = {
  doudian: "driver shipPolicy presaleCoolMin spotCoolMin",
  dispatch: "dispatchStart dispatchEnd reviewSlaHours miniappHorizonDays douyinHorizonDays cancelFreeHours stallPingHours stallReclaimHours stockClearDays offerWindowMin",
  finance: "legalEntityId monthlyRevenueTaxAlertFen taxBrakeFen solePropMonthlyCeilingFen",
  yarn: "skeinRedeemUnitFen shippingFeeFen shippingFeeInProvFen shippingFeeCrossProvFen minShipSkeins",
  settlementPolicy: "douyinReturnAdvanceBp",
  recruit: "activeRecruitRegions",
  warehouse: "contactName contactPhone province city district detail fullAddress returnAddr",
  payment: "mchId oldMchId newMchId selfShipReimbFen",
  authMigration: "allowOpenidRebind allowUnionidRebind",
  legal: "contractVersion contractTitle contractSummary contractBody",
  recruitGate: "activeWeaverCount recent4WeekPackages avgWeeklyOrdersPerWeaver minWeeklyOrdersPerWeaver recommendOpenRecruitment accruedPayableFen unaccruedInFlightCraftFen projected14dCashOutflowFen",
  recruitPolicy: "passPercentile regionGates quizBank",
};
const projectQuizItem = (q: Record<string, unknown>): Record<string, unknown> => ({
  ...pickScalars(q, "no title tag weight answer"),
  ...(Array.isArray(q.options) ? { options: pickStrArr(q.options) } : {}),
});
const projectReconcileStatus = (src: Record<string, unknown> | null): Record<string, unknown> | null => {
  if (!src || typeof src !== "object" || Array.isArray(src)) return null;
  return {
    ...pickScalars(src, "ymd reconciledAt ok settledReadyCount failedCount reconciledWeavers mismatchCount"),
    ...(Array.isArray(src.mismatches) ? { mismatches: pickStrArr(src.mismatches) } : {}),
  };
};
const projectConfigDoc = (doc: SystemConfigDoc): SystemConfigDoc => {
  const rawVal = doc.value && typeof doc.value === "object" && !Array.isArray(doc.value)
    ? doc.value
    : Object.fromEntries(Object.entries(doc).filter(([k]) => k !== "_id" && k !== "value" && k !== "updatedBy" && k !== "updatedAt"));
  const spec = Object.hasOwn(KNOWN_CONFIG_VALUE_SPECS, doc._id) ? KNOWN_CONFIG_VALUE_SPECS[doc._id] : undefined;
  const narrowed = spec ? pick(rawVal, spec) : rawVal;
  return { ...pickScalars(doc, "_id updatedBy updatedAt"), value: sanitizeAdminBag(narrowed) };
};
const projectYarnCatalog = (y: YarnCatalogDoc): YarnCatalogDoc => ({
  ...pickScalars(y, "_id name brand itemType isBase12 isMaterialPack unitWeightG unitCostFen supplierId supplierSkuCode status"),
  ...(y.packItems !== undefined ? { packItems: pickList(y.packItems, "yarnCode qty") } : {}),
});
const projectPatternStepAdmin = (s: PatternStep): PatternStep => pickScalars(s, "rowNo text stitchCount note imageFileId imageUrl videoId", true);
const projectPatternModule = (m: PatternModuleDoc): PatternModuleDoc => ({
  ...pickScalars(m, "_id name category standardMin extraAccessoryCostFen authorUserId status updatedAt"),
  yarnBom: pickList(m.yarnBom, "yarnCode netWeightG slotKey"),
  steps: mapObjects(m.steps, projectPatternStepAdmin),
});
const projectPatternAdmin = (pat: PatternDoc): PatternDoc => ({
  ...pickScalars(pat, "_id skuCode version authorUserId copyrightDocId status updatedAt"),
  ...(pat.sourceModuleIds !== undefined ? { sourceModuleIds: pickStrArr(pat.sourceModuleIds) } : {}),
  parts: mapObjects(pat.parts, (pt) => ({ ...pickScalars(pt, "partName moduleId"), steps: mapObjects(pt.steps, projectPatternStepAdmin) })),
});
const projectStyleAdmin = (s: StyleDoc): StyleDoc => ({
  ...pickScalars(s, "_id name riskClass standardMin patternId wasteRateBp extraAccessoryCostFen materialCostFen yarnPoolAccrualFen craftFeeFen weaverShipShareFen ownerType creatorUserId tutorialVideoUrl qcOwner royaltyFen creatorQcFeeFen trafficCommissionBp requiresEnrollment enrollmentQuota enrollmentMinOrderCount licenseDocId doudianProductId autoSyncDoudianStock isZeroProfitSku customCraftBonusFen catalogRevision status", true),
  yarnBom: pickList(s.yarnBom, "yarnCode netWeightG slotKey"),
  ...(s.linkedProductIds !== undefined ? { linkedProductIds: pickStrArr(s.linkedProductIds) } : {}),
});
const projectProductAdmin = (p: ProductDoc): ProductDoc => ({
  ...pickScalars(p, "_id skuCode saleType title priceFen buyerShipFeeFen etaText sortOrder isOnSale updatedAt"),
  coverFileIds: pickStrArr(p.coverFileIds), detailFileIds: pickStrArr(p.detailFileIds),
});
const projectDoudianDraftSpec = (d: DoudianListingDraftSpec): DoudianListingDraftSpec => ({
  ...pickScalars(d, "skuCode templateProductId leafCategoryId title publishAction applicableAge"),
  mainImagePaths: pickStrArr(d.mainImagePaths), detailImagePaths: pickStrArr(d.detailImagePaths),
  shipMode: d.shipMode.kind === "spot" ? { kind: "spot" as const, hours: d.shipMode.hours } : { kind: "presale" as const, days: d.shipMode.days },
  skus: pickList(d.skus, "specLabel skuCode priceFen initialSafeStock"),
});
const projectSettingsSnapshot = (s: AdminSettingsSnapshotView): AdminSettingsSnapshotView => ({
  doudian: pickScalars(s.doudian, "driver shipPolicy presaleCoolMin spotCoolMin"),
  dispatch: pickScalars(s.dispatch, "dispatchStart dispatchEnd reviewSlaHours miniappHorizonDays douyinHorizonDays cancelFreeHours stallPingHours stallReclaimHours stockClearDays offerWindowMin"),
  yarn: pickScalars(s.yarn, "skeinRedeemUnitFen minShipSkeins shippingFeeFen shippingFeeInProvFen shippingFeeCrossProvFen"),
  settlementPolicy: pickScalars(s.settlementPolicy, "douyinReturnAdvanceBp"),
  entity: pickScalars(s.entity, "legalEntityId activeMchId oldMchId newMchId selfShipReimbFen allowOpenidRebind allowUnionidRebind currentMonthSalesFen monthlyRevenueTaxAlertFen taxBrakeFen solePropMonthlyCeilingFen d1SlotsUsed d2SlotsUsed doudianSlotLimit"),
  warehouse: pickScalars(s.warehouse, "contactName contactPhone province city district detail returnAddr"),
  legal: pickScalars(s.legal, "contractVersion contractTitle contractSummary contractBody"),
  alertWebhook: pickScalars(s.alertWebhook, "enabled hasUrl maskedUrl source"),
  devices: mapObjects(s.devices, projectDeviceSession),
  bagStickers: {
    ...pickScalars(s.bagStickers, "bagStockTotal lowStockThreshold"),
    weavers: mapObjects(s.bagStickers.weavers, (w) => pickScalars(w, "weaverId weaverNo realName region unusedCount")),
    lowStockQueue: mapObjects(s.bagStickers.lowStockQueue, (q) => pickScalars(q, "weaverId weaverNo realName region status remainingCount replenishMode replenishQty replenishBatchId replenishedAt note")),
  },
});
const projectAdminOverview = (ov: AdminOverviewResponse): AdminOverviewResponse => ({
  ...pickScalars(ov, "envStage envId readyToShipCount openTicketsCount currentMonthSalesFen d1SlotsUsed d2SlotsUsed"),
  readyPackages: mapObjects(ov.readyPackages, projectAdminPackage),
  doudianDispatchGroups: mapObjects(ov.doudianDispatchGroups, projectDoudianDispatchGroup),
  doudianAddressTodos: mapObjects(ov.doudianAddressTodos, projectDoudianAddressTodo),
  aftersaleCases: mapObjects(ov.aftersaleCases, (c) => ({
    ...pickScalars(c, "packageId channel doudianShopId aftersaleState stage status pkgStatus craftFeeFen primaryOrderId skuSummary weaverId weaverNo weaverName trackingNo carrierCode shipmentStatus courierName courierPhone stationPhone aftersaleReturnTrackingNo aftersaleNote aftersaleRequestedAt safeProofText"),
    orderIds: pickStrArr(c.orderIds), externalOrderIds: pickStrArr(c.externalOrderIds), aftersaleOrderIds: pickStrArr(c.aftersaleOrderIds),
    parentExternalOrderIds: pickStrArr(c.parentExternalOrderIds), parentOrderIdByExtId: pickStrRecord(c.parentOrderIdByExtId, c.externalOrderIds),
    confirmedRefundOrderIds: pickStrArr(c.confirmedRefundOrderIds), pendingAftersaleOrderIds: pickStrArr(c.pendingAftersaleOrderIds),
  })),
  manualHoldPackages: mapObjects(ov.manualHoldPackages, projectAdminPackage),
  escalatedReviews: mapObjects(ov.escalatedReviews, projectAdminPhotoReview),
  funnelCandidates: mapObjects(ov.funnelCandidates, projectAdminFunnel),
  pendingStarterKits: mapObjects(ov.pendingStarterKits, (k) => ({ ...projectAdminFunnel(k), ...pickScalars(k, "weaverNo realName smartAddr") })),
  pendingRefunds: mapObjects(ov.pendingRefunds, projectAdminRefund),
  returnStationItems: mapObjects(ov.returnStationItems, projectAdminRefund),
  pendingCourierClaims: mapObjects(ov.pendingCourierClaims, projectAdminRefund),
  openTickets: mapObjects(ov.openTickets, projectAdminTicket),
  taxPolicy: pickScalars(ov.taxPolicy, "monthlyRevenueTaxAlertFen taxBrakeFen solePropMonthlyCeilingFen"),
  coolingOrders: mapObjects(ov.coolingOrders, (c) => ({ ...pickScalars(c, "packageId channel skuSummary dispatchableAt remainMin"), orderIds: pickStrArr(c.orderIds), externalOrderIds: pickStrArr(c.externalOrderIds) })),
  inTransitPackages: mapObjects(ov.inTransitPackages, (p) => pickScalars(p, "packageId orderId weaverId trackingNo pickedUpAt status")),
  openSettlementBatches: mapObjects(ov.openSettlementBatches, projectSettlementBatch),
  settledBatches: mapObjects(ov.settledBatches, projectSettlementBatch),
  latestReconcileStatus: projectReconcileStatus(ov.latestReconcileStatus),
});

const catalogUpsert = <D extends { _id: string }, TP, Pay = P>(action: string, parse: (raw: Pay) => TP, run: (db: DB, body: TP, now: number) => Promise<D>, project: (doc: D) => D, describe: (doc: D) => string) =>
  auditedCall<D, Pay>(action, async ({ ctx, now }, p) => { requirePlainObject(p, "payload"); return project(await run(ctx.db, parse(p), now)); }, describe, (r) => r._id);
const pubUpsert = <D extends { _id: string }, TP, Pay = P>(action: string, parse: (raw: Pay) => TP, run: (db: DB, body: TP, now: number) => Promise<D>, project: (doc: D) => D, describe: (doc: D) => string) =>
  catalogUpsert<D, TP, Pay>(action, parse, async (db, b, now) => { const doc = await run(db, b, now); invalidateBuyerCatalogCache(db); return doc; }, project, describe);
const optPasscodeFp = (ctx: CloudRequestContext) => {
  const exp = adminSession.resolveExpectedAdminPasscode(ctx.adminPasscode);
  return { expected: exp, passcodeFp: exp.length >= 8 ? computePasscodeFingerprint(exp, ctx.adminJwtSecret) : undefined };
};
const loadSettings = (ctx: CloudRequestContext, now: number) =>
  adminSession.buildSettingsSnapshot(ctx.db, {
    now, legalEntityId: ctx.legalEntityId, wxpayMchId: ctx.wxpayMchId,
    bagStickers: catalog.listBagStickerInventoryAndLowStock(ctx.db, { nowUtcMs: now }),
    computeMonthSalesFen: (legalEntityId) => governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId),
  }).then(async (snap) => projectSettingsSnapshot({ ...snap, bagStickers: await snap.bagStickers }));

export const routes = defineRoutes({
  "admin.login": async ({ ctx, now }, p) => {
    assertNotMiniProgramClient(ctx);
    const { expected, passcodeFp } = optPasscodeFp(ctx);
    if (!passcodeFp) throw new AppError(ERROR_CODES.FORBIDDEN, "未配置运营登录口令（WXTZ_ADMIN_PASSCODE 需至少 8 位），禁止签发管理凭证");
    return projectLoginSession(await adminSession.loginAdminSession(ctx.db, {
      p, now, expectedPasscode: expected, passcodeFp,
      assertNotRateLimited: (sub) => assertLoginNotRateLimited(ctx, "admin", sub, now),
      checkPasscode: (passcode) => constantTimePasscodeMatch(passcode, expected),
      onFailure: (sub) => recordLoginFailure(ctx, "admin", sub, now), onSuccess: (sub) => clearLoginFailures("admin", sub),
      onDeviceRevoked: (id) => markAdminDeviceRevoked(ctx.db, id), signJwt: (claims) => signAdminJwt(claims, ctx.adminJwtSecret),
      recordAudit: (a) => recordAdminAudit(ctx.db, { ...a, action: "admin.login", nowUtcMs: now }),
    }));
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
    return pickScalars({ token: signAdminJwt(rotated.claims, ctx.adminJwtSecret), expiresAt: rotated.expiresAt, sub: rotated.sub, deviceId: rotated.deviceId, refreshToken: rotated.refreshToken, refreshExpiresAt: rotated.refreshExpiresAt }, "token expiresAt sub deviceId refreshToken refreshExpiresAt");
  },
  "admin.issueDeviceSession": auditedAdmin("issueDeviceSession", async ({ ctx, now }, p, adm) => {
    const res = await adminSession.issueDeviceSessionWorkflow(ctx.db, { p, adminSub: adm.sub, now, passcodeFp: optPasscodeFp(ctx).passcodeFp, onDeviceRevoked: (id) => markAdminDeviceRevoked(ctx.db, id), signJwt: (claims) => signAdminJwt(claims, ctx.adminJwtSecret) });
    return { ...res, data: projectDeviceLogin(res.data) };
  }),
  "admin.listDeviceSessions": adminRead(async ({ ctx, now }) => mapObjects(await adminSession.listSanitizedDeviceSessions(ctx.db, now), projectDeviceSession)),
  "admin.revokeDeviceSession": auditedAdmin("revokeDeviceSession", async ({ ctx, now }, p) => {
    const res = await adminSession.revokeDeviceSessionWorkflow(ctx.db, { p, now, onDeviceRevoked: (id) => markAdminDeviceRevoked(ctx.db, id) });
    return { ...res, data: { ...pickScalars(res.data, "revoked deviceId revokedCount keptDeviceId"), ...(res.data.revokedDeviceIds !== undefined ? { revokedDeviceIds: pickStrArr(res.data.revokedDeviceIds) } : {}) } };
  }),
  "admin.getSettingsSnapshot": adminRead(({ ctx, now }) => loadSettings(ctx, now)),
  "admin.updateSettings": auditedAdmin("updateSettings", async ({ ctx, now }, p, adm) => {
    const { updatedSections } = await adminSession.updateAdminSettings(ctx.db, { body: requirePlainObject(p, "payload"), adminSub: adm.sub, now, fallbackLegalEntityId: ctx.legalEntityId });
    return { data: { updatedSections: pickStrArr(updatedSections), snapshot: await loadSettings(ctx, now) }, targetId: updatedSections.join(","), summary: `更新系统配置分区：${updatedSections.join("、")}` };
  }),
  "admin.recordBagStickerReplenish": auditedAdmin("recordBagStickerReplenish", async ({ ctx, now }, p, adm) => {
    const res = await catalog.recordBagStickerReplenishment(ctx.db, { weaverId: asUserId(reqS(p, "weaverId")), mode: requireEnum(p.mode, "mode", ["solo", "yarn"] as const), qty: optBI(p, "qty", 1, 500), note: optS(p, "note", 300), batchId: optS(p, "batchId", 80), idempotencyKey: optS(p, "idempotencyKey", 120), operatorId: adm.sub, nowUtcMs: now });
    return { data: { ...pick(res, "weaverId weaverNo mode qty status batchId createdCount remainingCountAfter csvContent idempotentReplay"), codes: pickStrArr(res.codes) }, targetId: res.batchId, summary: `登记织女 ${res.weaverNo} 袋码补寄 (${res.mode}) ${res.createdCount} 枚，批次 ${res.batchId}${res.idempotentReplay ? "（幂等重放）" : ""}` };
  }),
  "admin.overview": adminRead(async ({ ctx, now }) => projectAdminOverview(await adminConsole.getAdminOverviewData(ctx.db, {
    now, envStage: ctx.envStage, envId: ctx.envId, legalEntityId: ctx.legalEntityId, loadDoudianDispatchGroups: () => douyin.buildDoudianDispatchQueue(ctx.db),
    computeMonthSalesFen: (legalEntityId) => governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId), resolveReviewPhotos: (reviews) => resolveReviewPhotos(ctx, reviews),
  }))),
  "admin.shipStarterKit": auditedCall("shipStarterKit", async ({ ctx, now }, p) => projectAdminFunnel(await funnelSvc.shipStarterKitToWeaver(ctx.db, { userId: asUserId(reqS(p, "userId")), trackingNo: reqS(p, "trackingNo", 64), carrier: optS(p, "carrier", 32), costFen: optI(p, "costFen"), nowUtcMs: now })), (r) => `寄发平台自备开工套装给 ${r.userId}，单号 ${r.starterKitTrackingNo}`, (r) => r._id),
  "admin.funnelPassPortfolio": auditedAdmin("funnelPassPortfolio", async ({ ctx, now }, p, adm) => {
    const userId = asUserId(reqS(p, "userId")), { approvedCount, funnelId } = await fulfillment.approveFunnelPortfolioReviews(ctx.db, { userId, adminSub: adm.sub, now });
    return { data: pickScalars({ approvedCount }, "approvedCount"), targetId: funnelId, summary: `通过申请织女 ${userId} 历史作品初筛（共审结 ${approvedCount} 单）` };
  }),
  "admin.funnelApproveContract": auditedAdmin("funnelApproveContract", async ({ ctx, now }, p) => {
    const res = await funnelSvc.signContractAndApproveWeaver(ctx.db, { userId: asUserId(reqS(p, "userId")), weaverNo: optS(p, "weaverNo", 32), contractVersion: optS(p, "contractVersion") ?? (await getConfigString(ctx.db, "legal", "contractVersion")), dailyCapacityMin: optPI(p, "dailyCapacityMin") ?? 240, nowUtcMs: now });
    return { data: projectAdminUser(res), targetId: res._id, summary: `确认实物考级终验与合作协议签署 (${res.contractVersion})，正式开通织女 ${res.weaverNo}` };
  }),
  "admin.funnelSampleInspect": auditedCall("funnelSampleInspect", async ({ ctx, now }, p) => projectAdminFunnel(await funnelSvc.recordPhysicalSampleInspection(ctx.db, { userId: asUserId(reqS(p, "userId")), trackingNo: reqS(p, "trackingNo", 64), passed: requireBoolean(p.passed, "passed"), nowUtcMs: now, shippingModeConfirmed: optE(p, "shippingModeConfirmed", ["auto_pickup", "self_dropoff"] as const) })), (r, p) => `登记实物寄样验收 ${r.userId}（单号 ${p.trackingNo}）-> ${p.passed ? "通过" : "不通过"} (${r.stage})`, (r) => r._id),
  "admin.funnelReleaseWaitCapacity": auditedCall("funnelReleaseWaitCapacity", async ({ ctx, now }, p) => projectAdminFunnel(await funnelSvc.releaseWaitCapacityToContract(ctx.db, { userId: asUserId(reqS(p, "userId")), nowUtcMs: now })), (r) => `放行供需等候池织女 ${r.userId} 进入待签约阶段`, (r) => r._id),
  "admin.funnelPassTrialPhotos": auditedCall("funnelPassTrialPhotos", async ({ ctx, now }, p) => projectAdminFunnel(await funnelSvc.passTrialPhotosToSampleInspect(ctx.db, asUserId(reqS(p, "userId")), now)), (r) => `通过申请织女 ${r.userId} 试钩拍照审核，进入实物寄样阶段`, (r) => r._id),
  "admin.arbitratePhotoReview": auditedCall("arbitratePhotoReview", async ({ ctx, now }, p, adm) => pickScalars(await fulfillment.adminArbitratePhotoReview(ctx.db, { reviewId: asPhotoReviewId(reqS(p, "reviewId")), adminUserId: adm.sub, approve: requireBoolean(p.approve, "approve"), notifyPort: ctx.ports.notify, nowUtcMs: now, rejectPartTags: p.rejectPartTags !== undefined ? optionalStringArray(p.rejectPartTags, "rejectPartTags", 10, 64) : undefined, rejectReason: optS(p, "rejectReason", 300) }), "reviewStatus"), (r, p) => `10秒仲裁审照单 ${p.reviewId} -> ${r.reviewStatus}`, (_r, p) => String(p.reviewId)),
  "admin.upsertReviewer": auditedCall("upsertReviewer", async ({ ctx, now }, p) => projectAdminReviewer(await fulfillment.upsertReviewerAccount(ctx.db, { username: reqS(p, "username", 64), displayName: reqS(p, "displayName", 64), password: optS(p, "password", 128), status: optE(p, "status", ["active", "disabled"] as const), boundUserId: p.boundUserId !== undefined ? allowEmptyString(p.boundUserId, "boundUserId", "", 80) : undefined, nowUtcMs: now })), (r) => `维护审核员账号 ${r.username} (${r.displayName}) [${r.status}]`, (r) => r._id),
  "admin.listReviewers": adminRead(async ({ ctx }, p) => mapObjects(await adminConsole.listReviewerAccounts(ctx.db, optBI(p, "limit", 1, 200) ?? 100), projectAdminReviewer)),
  "admin.reassignManualHold": auditedCall("reassignManualHold", async ({ ctx, now }, p) => {
    const targetWeaverId = optS(p, "targetWeaverId", 80);
    const res = await catalog.reassignManualHoldPackage(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), targetWeaverId: targetWeaverId ? asUserId(targetWeaverId) : undefined, logisticsPort: ctx.ports.logistics, nowUtcMs: now });
    return { package: projectAdminPackage(res.package), ...(res.offer ? { offer: pickScalars(res.offer, "_id packageId attemptNo weaverId matchTier status offeredAt smsReminderSentAt expireAt respondedAt yarnAvailabilityConfirmed version") } : {}) };
  }, (r, p) => (p.targetWeaverId ? `异常包裹 ${r.package._id} 定向改派给织女 ${p.targetWeaverId}` : `异常包裹 ${r.package._id} 重置回公共派单池`), (r) => r.package._id),
  "admin.releaseManualHold": auditedCall("releaseManualHold", async ({ ctx, now }, p, adm) => ({ package: projectAdminPackage((await catalog.releaseManualHoldPackage(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), adminUserId: adm.sub, reason: optS(p, "reason", 300), nowUtcMs: now })).package) }), (r) => `人工核实原位放行暂挂包裹 ${r.package._id} -> ${r.package.status}`, (r) => r.package._id),
  "admin.listTickets": adminRead(async ({ ctx }, p) => { const userId = optS(p, "userId", 80); return mapObjects(await governance.listTickets(ctx.db, { status: optE(p, "status", ["open", "processing", "resolved"] as const), userId: userId ? asUserId(userId) : undefined, role: optE(p, "role", ["buyer", "weaver"] as const), limit: optBI(p, "limit", 1, 200) ?? 100 }), projectAdminTicket); }),
  "admin.resolveTicket": auditedCall("resolveTicket", async ({ ctx, now }, p, adm) => projectAdminTicket(await governance.replyAndResolveTicket(ctx.db, { ticketId: asTicketId(reqS(p, "ticketId")), handlerId: adm.sub, reply: allowEmptyString(p.reply, "reply", "", 2000), nextStatus: optE(p, "nextStatus", ["processing", "resolved"] as const), nowUtcMs: now })), (r) => `处理工单 ${r._id} -> ${r.status}`, (r) => r._id),
  "admin.setConfig": auditedAdmin("setConfig", async ({ ctx, now }, p, adm) => {
    const prepared = adminSession.prepareSetConfigInput(p), res = await catalog.upsertSystemConfig(ctx.db, prepared.key, prepared.value, adm.sub, now);
    if (prepared.syncedRecruitRegions) await catalog.upsertSystemConfig(ctx.db, "recruit", { activeRecruitRegions: prepared.syncedRecruitRegions }, adm.sub, now);
    return { data: projectConfigDoc(res), targetId: res._id, summary: `更新系统动态配置项 ${res._id}` };
  }),
  "admin.getConfig": adminRead(async ({ ctx }, p) => { const doc = await catalog.getSystemConfig(ctx.db, reqS(p, "key")); return doc ? projectConfigDoc(doc) : null; }),
  "admin.generateBagStickers": auditedAdmin("generateBagStickers", async ({ ctx, now }, p) => {
    const args = adminConsole.parseGenerateBagStickersArgs(p, now), res = await catalog.generateBagStickerBatch(ctx.db, args);
    return { data: { ...pick(res, "batchId weaverId weaverNo createdCount skippedCount csvContent"), codes: pickStrArr(res.codes) }, targetId: res.batchId, summary: `为织女 ${args.weaverId} 生成封袋贴纸批次 ${res.batchId} (${res.createdCount} 张)` };
  }),
  "admin.listWeaverUnusedBagStickers": adminRead(async ({ ctx }, p) => {
    const res = await catalog.listWeaverUnusedBagStickers(ctx.db, { weaverId: asUserId(reqS(p, "weaverId", 80)), limit: optBI(p, "limit", 1, 100) });
    return { ...pickScalars(res, "weaverId weaverNo realName unusedCount"), items: pickList(res.items, "code batchId") };
  }),
  "admin.confirmPackageSigned": auditedAdmin("confirmPackageSigned", async ({ ctx, now }, p, adm) => {
    const res = await fulfillment.confirmPackageSigned(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), signedAtMs: optPI(p, "signedAtMs"), operatorId: adm.sub, now });
    return { data: pickScalars(res, "packageId packageStatus shipmentStatus signedAt settleEligibleAt fulfilledOrders"), targetId: res.packageId, summary: `运营确认包裹 ${res.packageId} 已签收（7天后自动进入待结款）` };
  }),
  "admin.upsertWeaverProfile": auditedAdmin("upsertWeaverProfile", async ({ ctx, now }, p) => {
    const res = await catalog.upsertWeaverProfileService(ctx.db, adminSession.parseUpsertWeaverProfilePayload(requirePlainObject(p, "payload")), { bankCryptoSecret: ctx.bankCryptoSecret ?? process.env.WXTZ_BANK_CRYPTO_KEY, now });
    invalidateBuyerCatalogCache(ctx.db);
    return { data: { user: projectAdminUser(res.user), address: pickScalars(res.address, SAFE_ADDRESS_SPEC), stockCount: res.stockCount }, targetId: res.user._id, summary: `维护织女档案 ${res.user.weaverNo ?? res.user._id}（${res.user.realName ?? res.user.nickname ?? ""} · ${res.user.pool ?? "mp"}）` };
  }),
  "admin.manageWeaverStatus": auditedAdmin("manageWeaverStatus", async ({ ctx, now }, p) => {
    const res = await governance.adminManageWeaverStatus(ctx.db, { userId: asUserId(reqS(p, "userId")), clearPenaltyPause: optB(p, "clearPenaltyPause"), penaltyPauseUntil: optI(p, "penaltyPauseUntil"), creditScore: optBI(p, "creditScore", 0, 130), acceptingOrders: optB(p, "acceptingOrders"), now });
    invalidateBuyerCatalogCache(ctx.db);
    return { data: projectAdminUser(res), targetId: res._id, summary: `调整织女 ${res.weaverNo ?? res._id} 治理状态（信用分 ${res.creditScore}，接单 ${res.acceptingOrders ? "开" : "关"}）` };
  }),
  "admin.liveSafeStockPlan": adminRead(async ({ ctx, now }, p) => {
    const plan = await adminConsole.computeLiveSafeStockPlanSnapshot(ctx.db, {
      horizonDays: optBI(p, "horizonDays", 1, 90), doudianShopId: optS(p, "doudianShopId", 32), shareWeights: p.shareWeights,
      fallbackLegalEntityId: ctx.legalEntityId, now, computeMonthSalesFen: (legalEntityId) => governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId),
    });
    return pickObjRecord(plan, (e: (typeof plan)[string]) => ({ ...pickScalars(e, "readyStock craftCapacity totalSafeQty"), taxBrake: pickScalars(e.taxBrake, "adjustedSafeQty craftCapQty readyStockQty brakeLevel reason") }));
  }),
  "admin.holdPackage": auditedAdmin("holdPackage", async ({ ctx, now }, p, adm) => {
    const packageId = asPackageId(reqS(p, "packageId")), reason = optS(p, "reason", 200), res = await catalog.holdPackageByAdmin(ctx.db, { packageId, reason, operatorId: adm.sub, nowUtcMs: now });
    return { data: { package: projectAdminPackage(res.package) }, targetId: packageId, summary: `手动暂挂包裹 ${packageId}（manual_hold）${reason ? `：${reason}` : ""}` };
  }),
  "admin.setAlertWebhook": auditedAdmin("setAlertWebhook", async ({ ctx, now }, p, adm) => {
    const { view, cleared } = await adminSession.updateAlertWebhookConfig(ctx.db, { rawUrl: p.url, rawEnabled: p.enabled, now, adminSub: adm.sub });
    return { data: pickScalars(view, "enabled hasUrl maskedUrl source"), targetId: "alertWebhook", summary: cleared ? "已清空云端手机告警 Webhook" : `已更新云端手机告警 Webhook（enabled=${view.enabled}, hasUrl=${view.hasUrl}）` };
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
    const safeTick = pickScalars(tick, "promotedConfirming dispatchedCount movedToManualHold outsideDispatchWindow lockContended");
    return { data: { packageId, dispatchedCount: safeTick.dispatchedCount, tick: safeTick }, targetId: packageId, summary: `放行包裹 ${packageId} 冷静期并立即派单 (${safeTick.dispatchedCount})` };
  }),
  "admin.promoteWeaverPool": auditedAdmin("promoteWeaverPool", async ({ ctx, now }, p) => {
    const pool = requireEnum(p.pool, "pool", ["live", "mp"] as const), doc = await catalog.promoteWeaverPoolService(ctx.db, { userId: asUserId(reqS(p, "userId")), pool, doudianShopId: optS(p, "doudianShopId", 32), markSynced: optB(p, "markSynced"), now });
    return { data: projectAdminUser(doc), targetId: doc._id, summary: `切换织女 ${doc.weaverNo ?? doc._id} 至 ${pool} 排产池` };
  }),
  "admin.syncWeaverDoudianAddress": auditedAdmin("syncWeaverDoudianAddress", async ({ ctx, now }, p) => {
    const state: DoudianAddrSyncState = requireEnum(p.state, "state", ["pending_sync", "synced", "dirty_addr_changed", "cold_evicted", "retired"] as const);
    const doc = await catalog.syncWeaverDoudianAddressService(ctx.db, { userId: asUserId(reqS(p, "userId")), state, doudianShopId: optS(p, "doudianShopId", 32), fallbackCarrierTag: optS(p, "fallbackCarrierTag", 16), markAddressDeleted: optB(p, "markAddressDeleted"), now });
    return { data: projectAdminUser(doc), targetId: doc._id, summary: `抖店地址态更新 ${doc.weaverNo ?? doc._id} (${doc.doudianAddressAlias ?? ""}) -> ${state}` };
  }),
  "admin.checkWeaverAddressDeletePreflight": adminRead(async ({ ctx }, p) => {
    const rawUserId = optS(p, "userId", 80);
    let userId = rawUserId ? asUserId(rawUserId) : undefined;
    const rawNo = optS(p, "weaverNo", 64), weaverNo = rawNo ? rawNo.toUpperCase() : undefined;
    if (!userId && weaverNo) { userId = await adminConsole.findWeaverUserIdByNo(ctx.db, weaverNo); if (!userId) return { userId: "", weaverNo, userExists: false, canDelete: false, reason: "weaver_not_found", inFlightPackageIds: [], inFlightByStatus: {}, blockingShopIds: [] }; }
    if (!userId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请提供 userId 或 weaverNo");
    const res = await catalog.checkWeaverAddressDeletePreflight(ctx.db, { userId, doudianShopId: optS(p, "doudianShopId", 32), allowDirtyAddressReplace: optB(p, "allowDirtyAddressReplace") });
    return { ...pickScalars(res, "userId userExists canDelete doudianAddrSyncState"), inFlightPackageIds: pickStrArr(res.inFlightPackageIds), inFlightByStatus: pickNumRecord(res.inFlightByStatus), blockingShopIds: pickStrArr(res.blockingShopIds) };
  }),
  "admin.exportSupplierYarnCsv": auditedCall("exportSupplierYarnCsv", async ({ ctx, now }, p) => {
    const res = await supply.exportSupplierCsvAndMarkDispatched(ctx.db, { weekKey: reqS(p, "weekKey", 32), nowUtcMs: now });
    return { ...pick(res, "exportBatchId exportedClaimCount csvContent"), skippedMissingAddressClaimIds: pickStrArr(res.skippedMissingAddressClaimIds) };
  }, (r) => `导出江浙沪主供应商线材单 ${r.exportedClaimCount} 笔并标为 dispatched`, (r) => r.exportBatchId),
  "admin.redownloadSupplierYarnCsv": auditedCall("redownloadSupplierYarnCsv", async ({ ctx }, p) => pick(await supply.redownloadSupplierYarnCsv(ctx.db, reqS(p, "exportBatchId")), "exportBatchId exportedClaimCount csvContent"), (r) => `重新下载线材供应商批次 ${r.exportBatchId} CSV（${r.exportedClaimCount} 笔）`, (r) => r.exportBatchId),
  "admin.exportBankPayoutCsv": auditedCall("exportBankPayoutCsv", async ({ ctx, now, bankCryptoSecret }, p) => {
    const es = optB(p, "excelSafeBankCard");
    const res = await supply.createSettlementBatchAndExportBankCsv(ctx.db, now, bankCryptoSecret, await getConfigString(ctx.db, "finance", "legalEntityId", ctx.legalEntityId), es !== undefined ? { excelSafeBankCard: es } : undefined);
    return { ...pick(res, "batchId payeeCount totalAmountFen csvContent excelSafeCsvContent"), decryptFailedWeavers: pickList(res.decryptFailedWeavers, "weaverId reason"), skippedUnboundWeavers: pickStrArr(res.skippedUnboundWeavers) };
  }, (r) => `生成14天网银批量结款单 ${r.payeeCount} 人，总额 ${r.totalAmountFen} 分`, (r) => r.batchId),
  "admin.redownloadBankPayoutCsv": auditedCall("redownloadBankPayoutCsv", async ({ ctx, bankCryptoSecret }, p) => {
    const res = await supply.redownloadBankPayoutCsv(ctx.db, { batchId: asSettlementBatchId(reqS(p, "batchId")), bankCryptoSecret, excelSafeBankCard: optB(p, "excelSafeBankCard") });
    return { ...pick(res, "batchId status payeeCount totalAmountFen csvContent excelSafeCsvContent"), decryptFailedWeavers: pickList(res.decryptFailedWeavers, "weaverId reason") };
  }, (r) => `重新下载网银结款批次 ${r.batchId} CSV（${r.payeeCount} 人，总额 ${r.totalAmountFen} 分）`, (r) => r.batchId),
  "admin.voidSettlementBatch": auditedCall("voidSettlementBatch", async ({ ctx, now }, p) => projectSettlementBatch(await supply.voidSettlementBatch(ctx.db, { batchId: asSettlementBatchId(reqS(p, "batchId")), reason: reqS(p, "reason", 500), now })), (r, p) => `作废未打款结款批次 ${r._id}：${p.reason}`, (r) => r._id),
  "admin.confirmBankPayoutPaid": auditedAdmin("confirmBankPayoutPaid", async ({ ctx, now }, p) => {
    const { batchId, failedWeaverIds, failReasons } = adminConsole.parseConfirmBankPayoutPaidArgs(p);
    const res = await supply.confirmSettlementBatchPaid(ctx.db, batchId, now, failedWeaverIds !== undefined || failReasons !== undefined ? { failedWeaverIds, failReasons } : undefined);
    return { data: pickScalars(res, "paidPayees failedPayees settledPackages"), targetId: batchId, summary: `确认结款批次汇出完成：成功 ${res.paidPayees} 人 / 失败 ${res.failedPayees} 人 / ${res.settledPackages} 包` };
  }),
  "admin.resolveRefund": auditedCall("resolveRefund", async ({ ctx, now }, p, adm) => projectAdminRefund(await mall.resolvePendingRefundByAdmin(ctx.db, { refundId: asRefundId(reqS(p, "refundId")), adminUserId: adm.sub, approve: requireBoolean(p.approve, "approve"), paymentPort: ctx.ports.payment, logisticsPort: ctx.ports.logistics, nowUtcMs: now })), (r, p) => `${p.approve ? "同意" : "驳回"}退款单 ${r._id} (${r.trigger}) -> ${r.status}`, (r) => r._id),
  "admin.recordDouyinReturnAtStation": auditedCall("recordDouyinReturnAtStation", async ({ ctx, now }, p, adm) => {
    const res = await mall.recordDouyinReturnAtStation(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), adminUserId: adm.sub, advanceRatioBp: optI(p, "advanceRatioBp"), advanceFen: optPI(p, "advanceFen"), reason: optS(p, "reason", 500), nowUtcMs: now });
    return { refund: projectAdminRefund(res.refund), ...pickScalars(res, "advanceFen remainingBalanceFen yarnAccrualFen") };
  }, (r) => `抖店7天退回平台站点 ${r.refund.packageId}，先付织女 ${r.advanceFen} 分，待重售尾款 ${r.remainingBalanceFen} 分`, (r) => r.refund._id),
  "admin.completeReturnStationResale": auditedCall("completeReturnStationResale", async ({ ctx, now }, p, adm) => {
    const res = await mall.completeReturnStationResale(ctx.db, { refundId: asRefundId(reqS(p, "refundId")), adminUserId: adm.sub, resaleOrderId: reqS(p, "resaleOrderId"), resalePriceFen: optI(p, "resalePriceFen"), nowUtcMs: now });
    return { refund: projectAdminRefund(res.refund), ...pickScalars(res, "paidBalanceFen") };
  }, (r) => `退货站点重售 (${r.refund.resaleOrderId})，补付织女尾款 ${r.paidBalanceFen} 分`, (r) => r.refund._id),
  "admin.recordPackageLogisticsLoss": auditedCall("recordPackageLogisticsLoss", async ({ ctx, now }, p, adm) => projectAdminRefund(await mall.recordPackageLogisticsLoss(ctx.db, { packageId: asPackageId(reqS(p, "packageId")), adminUserId: adm.sub, buyerRefundFen: optI(p, "buyerRefundFen"), reason: optS(p, "reason", 500), paymentPort: ctx.ports.payment, nowUtcMs: now })), (r) => `包裹 ${r.packageId} 快递丢件先结织女全额工价，立项快递理赔`, (r) => r._id),
  "admin.recordCourierClaimRecovery": auditedCall("recordCourierClaimRecovery", async ({ ctx, now }, p, adm) => projectAdminRefund(await mall.recordCourierClaimRecovery(ctx.db, { refundId: asRefundId(reqS(p, "refundId")), adminUserId: adm.sub, claimedFen: optPI(p, "claimedFen"), claimRefNo: optS(p, "claimRefNo", 80), writeOff: optB(p, "writeOff"), nowUtcMs: now })), (r) => `快递丢件理赔结案 ${r._id} -> ${r.courierClaimStatus} (${r.courierClaimedFen ?? 0} 分)`, (r) => r._id),
  "admin.upsertYarn": catalogUpsert("upsertYarn", adminSession.parseUpsertYarnPayload, (db, b) => catalog.upsertYarnCatalogItem(db, b), (r) => ({ ...projectYarnCatalog(r), impactedStyleIds: pickStrArr(r.impactedStyleIds) }), (r) => `维护线材/辅料目录 ${r._id} (${r.name})`),
  "admin.upsertPatternModule": catalogUpsert("upsertPatternModule", adminSession.parseUpsertPatternModulePayload, (db, b, now) => catalog.upsertPatternModule(db, b, now), projectPatternModule, (r) => `维护可拼装图解部件 ${r._id} (${r.name})`),
  "admin.upsertPattern": catalogUpsert("upsertPattern", adminSession.parseUpsertPatternPayload, (db, b, now) => catalog.upsertPattern(db, b, now), (r) => ({ ...projectPatternAdmin(r), ...(r.validationWarnings !== undefined ? { validationWarnings: pickList(r.validationWarnings, "partName rowNo code message expectedStitches actualStitches") } : {}) }), (r) => `维护歌词式图解 ${r._id} (款号 ${r.skuCode})`),
  "admin.upsertStyle": pubUpsert("upsertStyle", adminSession.parseUpsertStylePayload, (db, b, now) => catalog.upsertStyleWithBom(db, b, now), projectStyleAdmin, (r) => `维护款式与克重BOM ${r._id} (材料费 ${r.materialCostFen} 分 / 计提 ${r.yarnPoolAccrualFen} 分)`),
  "admin.bindStyleDoudianProduct": auditedAdmin("bindStyleDoudianProduct", async ({ ctx }, p) => {
    const doudianProductId = p.doudianProductId !== undefined ? allowEmptyString(p.doudianProductId, "doudianProductId", "") : undefined, autoSyncDoudianStock = optB(p, "autoSyncDoudianStock");
    const doc = await catalog.bindStyleDoudianProduct(ctx.db, { skuCode: asSkuCode(reqS(p, "skuCode", 64)), ...(doudianProductId !== undefined ? { doudianProductId } : {}), ...(autoSyncDoudianStock !== undefined ? { autoSyncDoudianStock } : {}) });
    invalidateBuyerCatalogCache(ctx.db);
    return { data: projectStyleAdmin(doc), targetId: doc._id, summary: `绑定款式 ${doc._id} 抖店商品 (${doc.doudianProductId ?? "未绑定"}) · 自动补库=${doc.autoSyncDoudianStock === true ? "开" : "关"}` };
  }),
  "admin.upsertProduct": pubUpsert("upsertProduct", adminSession.parseUpsertProductPayload, (db, b, now) => catalog.upsertProduct(db, b, now), projectProductAdmin, (r) => `维护上架商品 ${r._id} (${r.title})`),
  "admin.listCatalogStudioAssets": adminRead(async ({ ctx }) => {
    const res = await catalog.listCatalogStudioAssets(ctx.db);
    return {
      yarns: mapObjects(res.yarns, projectYarnCatalog), patternModules: mapObjects(res.patternModules, projectPatternModule),
      patterns: mapObjects(res.patterns, projectPatternAdmin), styles: mapObjects(res.styles, projectStyleAdmin),
      products: mapObjects(res.products, projectProductAdmin), goldenTemplate: pickScalars(res.goldenTemplate, "templateProductId leafCategoryId markerTag"),
    };
  }),
  "admin.publishUnifiedCatalogItem": auditedAdmin("publishUnifiedCatalogItem", async ({ ctx, now }, p) => {
    const parsed = adminSession.parsePublishUnifiedCatalogPayload(requirePlainObject(p, "payload")), published = await catalog.publishUnifiedCatalogItem(ctx.db, parsed.input, now);
    invalidateBuyerCatalogCache(ctx.db);
    const d = await adminConsole.computePublishedCatalogStockAllocation(ctx.db, { now, horizonDays: parsed.horizonDays, doudianShopId: parsed.doudianShopId, fallbackLegalEntityId: ctx.legalEntityId, published, computeMonthSalesFen: (legalEntityId) => governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId) });
    const data = {
      style: projectStyleAdmin(d.style), ...(d.customStyle ? { customStyle: projectStyleAdmin(d.customStyle) } : {}),
      product: projectProductAdmin(d.product), patternId: d.patternId, doudianDraftSpec: projectDoudianDraftSpec(d.doudianDraftSpec),
      warnings: pickStrArr(d.warnings), ...pickScalars(d, "initialSafeStock baseSafeStock readyStock craftCapacity currentMonthSalesFen"),
      taxBrake: pickScalars(d.taxBrake, "adjustedSafeQty craftCapQty readyStockQty brakeLevel reason"),
    };
    return { data, targetId: published.style._id, summary: `一次建品三端同源落库 ${published.style._id} (${published.product._id})，安全初始库存 ${data.initialSafeStock} 件` };
  }),
  "admin.listWeavers": adminRead(async ({ ctx }) => {
    const res = await adminConsole.listWeaversOverview(ctx.db);
    return {
      weavers: mapObjects(res.weavers, (w) => ({ ...pickScalars(w, "userId weaverNo name region pool shippingMode doudianShopId doudianAddrSyncState doudianAddressAlias creditScore acceptingOrders inHandCount completedCount smartAddr"), certifiedStyles: pickStrArr(w.certifiedStyles) })),
      ...pickScalars(res, "d1SlotsUsed d2SlotsUsed doudianSlotLimit"),
    };
  }),
  "admin.toggleStyleEnrollment": auditedAdmin("toggleStyleEnrollment", async ({ ctx, now }, p, adm) => {
    const weaverId = asUserId(reqS(p, "weaverId", 80)), skuCode = asSkuCode(reqS(p, "skuCode", 64)), certified = requireBoolean(p.certified, "certified");
    const nextDoc = await adminSession.toggleStyleEnrollmentRecord(ctx.db, { weaverId, skuCode, certified, adminSub: adm.sub, now });
    invalidateBuyerCatalogCache(ctx.db);
    return { data: pickScalars(nextDoc, "_id skuCode weaverId creatorUserId status certifiedBy certifiedAt createdAt"), targetId: nextDoc._id, summary: `${certified ? "开通" : "撤销"}织女 ${weaverId} 款式 ${skuCode} 认证` };
  }),
  "admin.getRecruitAdminState": adminRead(async ({ ctx }) => {
    const res = await adminConsole.getRecruitAdminStateSnapshot(ctx.db);
    return {
      ...pickScalars(res, "passPercentile"),
      regionGates: mapObjects(res.regionGates, (g) => pickScalars(g, "key name open")),
      quizBank: mapObjects(res.quizBank, projectQuizItem),
      waitingByRegion: { jzh: pickStrArr(res.waitingByRegion.jzh), south_central: pickStrArr(res.waitingByRegion.south_central), national: pickStrArr(res.waitingByRegion.national) },
    };
  }),
  "admin.getAnalyticsSummary": adminRead(async ({ ctx, now }, p) => {
    const res = await getAnalyticsSummaryFast(ctx.db, now, { forceRefresh: optB(p, "refresh") ?? false });
    return {
      styleMetrics: mapObjects(res.styleMetrics, (m) => pickScalars(m, "skuCode name riskClass soldQty reworkRatePct unitCostFen craftFeeFen")),
      excessStock: pickScalars(res.excessStock, "weaverExcessQty returnStationQty totalQty"),
      ...pickScalars(res, "computedAt windowDays"),
      auditLogs: mapObjects(res.auditLogs, (a) => pickScalars(a, "_id actorUserId action targetId summary createdAt", true)),
    };
  }),
  ...adminDispatchRoutes,
  ...adminHealthRoutes,
});
