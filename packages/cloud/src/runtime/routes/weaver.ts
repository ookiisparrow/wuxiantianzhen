import {
  AppError, COLLECTIONS, ERROR_CODES, PACKAGE_STATUS_GROUPS, ZERO_FEN, addFen, asFen, cstMonthBounds, formatDoudianAddressAlias, normalizeProvinceBase, tryInferRegionFromProvince, type AddressDoc,
  type DispatchOfferDoc, type Fen, type OrderPackageDoc, type PhotoReviewDoc, type RecruitFunnelDoc, type RegionCode, type ShipmentDoc, type UserDoc,
  type WeaverAccountDoc, type YarnCatalogDoc, type YarnClaimDoc
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../../kit/address.ts";
import { getDefaultSampleWarehouseAddress, getTypedConfig } from "../../kit/config.ts";
import { sanitizeUserForClient } from "../../kit/crypto.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../../kit/db.ts";
import { revertPendingOffersAndAlertDirtyAddress } from "../../kit/doudian.ts";
import { dispatchOfferId, recruitFunnelId, shipmentId, weaverAccountId } from "../../kit/ids.ts";
import { hasActiveAftersaleFreeze, sumPackageCraftFen } from "../../kit/orderLifecycle.ts";
import { optionalBoolean, optionalInt, optionalPositiveInt, optionalString, optionalStringArray, requireArray, requireBoolean, requireBoundedInt, requireEnum, requirePlainObject, requireString } from "../../kit/parse.ts";
import { compactWeaverQueue } from "../../kit/queue.ts";
import * as dispatch from "../../services/dispatch.ts";
import * as fulfillment from "../../services/fulfillment.ts";
import * as funnelSvc from "../../services/funnel.ts";
import * as governance from "../../services/governance.ts";
import * as supply from "../../services/supplyAndPayout.ts";
import { recordAdminAudit } from "../adminJwt.ts";
import { assertApprovedWeaver, requireApprovedWeaver, requireMiniProgramUser } from "./guards.ts";
import {
  DEFAULT_SELF_SHIP_REIMB_FEN, DEFAULT_SKEIN_REDEEM_UNIT_FEN, DEFAULT_YARN_SHIP_FEE_FEN, MAX_UGC_IMAGES_PER_REQUEST, getConfigFen, getConfigInt,
  getConfigString, handleTicketList, handleTicketSubmit, resolveMediaUrlBatch, sanitizePackageForWeaverClient, sanitizeWeaverUserForDashboard,
  sanitizeYarnForWeaverClient, submitImageChecksBatch, upsertUserAddress, validateTrackingNo
} from "./helpers.ts";
import type { CloudRequestContext, RouteContext, RouteHandler, RouteMap } from "./types.ts";

const withWeaver = (fn: (rc: RouteContext, p: Record<string, unknown>, u: UserDoc) => Promise<unknown>): RouteHandler => async (rc, p) => fn(rc, p, await requireMiniProgramUser(rc.ctx, "mp-weaver"));
const withApproved = (fn: (rc: RouteContext, p: Record<string, unknown>, u: UserDoc) => Promise<unknown>): RouteHandler => async (rc, p) => fn(rc, p, await requireApprovedWeaver(rc.ctx));
const sumCraft = (list: readonly OrderPackageDoc[]): Fen => list.reduce<Fen>((s, p) => addFen(s, sumPackageCraftFen(p)), ZERO_FEN);
const getSkeinUnitFen = (db: DbAdapter) => getConfigFen(db, "yarn", "skeinRedeemUnitFen", DEFAULT_SKEIN_REDEEM_UNIT_FEN, 1);
const assertNotExiting = (u: UserDoc, label: string) => { if (u.exitStatus === "exiting" || u.exitStatus === "exited") throw new AppError(ERROR_CODES.FORBIDDEN, `当前账号处于退出中或已退出状态，无法${label}`); };
async function loadHeadPattern({ ctx, now }: RouteContext, p: Record<string, unknown>) {
  const u = await requireApprovedWeaver(ctx);
  return dispatch.getHeadPatternForWeaver(ctx.db, { packageId: requireString(p.packageId, "packageId", 80), weaverId: u._id, skuCode: optionalString(p.skuCode, "skuCode", 64), nowUtcMs: now });
}
async function prepareShipmentSubmit(
  ctx: CloudRequestContext, u: UserDoc, packageId: string, expectedStatus: "making" | "awaiting_seal", errMsg: string, mediaIds: readonly string[], rawTrackingNo?: string,
  sealingNow = expectedStatus === "awaiting_seal",
): Promise<{ trackingNo?: string; standardSelfShipReimbFen?: Fen }> {
  const trackingNo = rawTrackingNo ? validateTrackingNo(rawTrackingNo, "selfDropoffTrackingNo") : undefined;
  assertApprovedWeaver(u);
  const pkg = await ctx.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
  const isKeptStockQc = expectedStatus === "making" && Boolean(pkg && pkg.status === "cancelled_made" && pkg.pendingStockQcAt);
  if (!pkg || pkg.assignedWeaverId !== u._id || (!isKeptStockQc && pkg.status !== expectedStatus)) throw new AppError(ERROR_CODES.FORBIDDEN, errMsg);
  if (!isKeptStockQc && hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
  if (sealingNow && pkg.channel === "mp_wechat" && u.shippingMode === "self_dropoff" && !trackingNo) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "自寄模式封袋发货必须填写快递单号");
  }
  await submitImageChecksBatch(ctx, mediaIds, 2, mediaIds.length);
  const standardSelfShipReimbFen = u.shippingMode === "self_dropoff" && trackingNo ? await getConfigFen(ctx.db, "payment", "selfShipReimbFen", DEFAULT_SELF_SHIP_REIMB_FEN, 0) : undefined;
  return { trackingNo, standardSelfShipReimbFen };
}
export const routes = {
  "weaver.funnelStep1": withWeaver(async ({ ctx, now }, p, u) => {
    const province = requireString(p.province, "province", 64), city = requireString(p.city, "city", 64);
    const ageConfirmed = optionalBoolean(p.ageConfirmed, "ageConfirmed") ?? true;
    if (!ageConfirmed) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "报名接单须年满 18 周岁");
    const quizCorrectCount = requireBoundedInt(p.quizCorrectCount, "quizCorrectCount", 0, 8);
    const portfolioPhotoFileIds = optionalStringArray(p.portfolioPhotoFileIds, "portfolioPhotoFileIds", MAX_UGC_IMAGES_PER_REQUEST);
    if (portfolioPhotoFileIds.length < 3) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请至少上传 3 张历史钩织作品照");
    await submitImageChecksBatch(ctx, portfolioPhotoFileIds, 2);
    const { activeRecruitRegions: cfgRegions } = await getTypedConfig(ctx.db, "recruit");
    const activeRecruitRegions: readonly RegionCode[] = Array.isArray(cfgRegions) && cfgRegions.length > 0 ? cfgRegions : ["jzh"];
    return funnelSvc.submitFunnelEntryStep1(ctx.db, { userId: u._id, province, city, activeRecruitRegions, ageConfirmed, quizCorrectCount, portfolioPhotoFileIds, nowUtcMs: now });
  }),
  "weaver.unlockExamSample": withWeaver(({ ctx, now }, _p, u) => funnelSvc.passPortfolioAndUnlockExamSample(ctx.db, { userId: u._id, requireApprovedPortfolio: true, nowUtcMs: now })),
  "weaver.submitTrialPhotos": withWeaver(async ({ ctx, now }, p, u) => {
    const frontPhotoFileId = requireString(p.frontPhotoFileId, "frontPhotoFileId"), sidePhotoFileId = requireString(p.sidePhotoFileId, "sidePhotoFileId");
    const curFunnel = await ctx.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(u._id));
    if (!curFunnel || curFunnel.stage !== "trial_make") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前不在考级试钩拍照阶段");
    await submitImageChecksBatch(ctx, [frontPhotoFileId, sidePhotoFileId], 2, 2);
    return funnelSvc.submitFunnelTrialPhotos(ctx.db, { userId: u._id, frontPhotoFileId, sidePhotoFileId, nowUtcMs: now });
  }),
  "weaver.scheduleSampleShipment": withWeaver(async ({ ctx, now }, p, u) => {
    const mode = requireEnum(p.mode, "mode", ["auto_pickup", "self_dropoff"] as const), pickupWindow = optionalString(p.pickupWindow, "pickupWindow", 80);
    const rawTrackingNo = optionalString(p.trackingNo, "trackingNo", 64);
    const trackingNo = mode === "self_dropoff" && rawTrackingNo ? validateTrackingNo(rawTrackingNo, "trackingNo") : rawTrackingNo;
    const curFunnel = await ctx.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(u._id));
    if (!curFunnel || curFunnel.stage !== "sample_inspect") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前不在实物小样寄送阶段");
    let receiverAddress = await getDefaultSampleWarehouseAddress(ctx.db);
    if (process.env.NODE_ENV !== "production") {
      const whCfg = await getTypedConfig(ctx.db, "warehouse");
      const customDetail = typeof whCfg.detail === "string" && whCfg.detail.trim() ? whCfg.detail.trim() : undefined;
      const customFull = typeof whCfg.fullAddress === "string" && whCfg.fullAddress.trim() ? whCfg.fullAddress.trim() : undefined;
      if (customDetail || customFull) receiverAddress = { ...receiverAddress, ...(customDetail ? { detail: customDetail } : {}), ...(customFull ? { fullAddress: customFull } : {}) };
    }
    let senderAddress: AddressDoc | undefined;
    if (mode === "auto_pickup") {
      senderAddress = typeof p.detail === "string" && p.detail.trim().length > 0
        ? (await upsertUserAddress(ctx.db, { ownerUserId: u._id, type: "weaver_send", prevDefaultAddrId: u.defaultSendAddrId, nowUtcMs: now, payload: { ...p, contactPhone: optionalString(p.contactPhone, "contactPhone", 32) ?? u.phone, isDefault: true } })).address
        : (await resolveDefaultWeaverSendAddress(ctx.db, u)) ?? undefined;
      if (!senderAddress) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "预约上门取件须先填写取件家庭住址");
    }
    const res = await funnelSvc.scheduleFunnelSampleShipment(ctx.db, ctx.ports.logistics, { userId: u._id, mode, senderAddress, receiverAddress, pickupWindow, trackingNo, nowUtcMs: now });
    return { ...res, ...(senderAddress ? { addressId: senderAddress._id } : {}) };
  }),
  "weaver.signContract": withWeaver(async ({ ctx, now }, p, u) => {
    const contractVersion = optionalString(p.contractVersion, "contractVersion", 64) ?? await getConfigString(ctx.db, "legal", "contractVersion");
    const res = await funnelSvc.signContractAndApproveWeaver(ctx.db, { userId: u._id, contractVersion, dailyCapacityMin: optionalPositiveInt(p.dailyCapacityMin, "dailyCapacityMin"), nowUtcMs: now });
    await recordAdminAudit(ctx.db, { actorUserId: u._id, action: "weaverSignContract", targetId: res._id, nowUtcMs: now, summary: `织女在线签署合作协议 (${res.contractVersion}) 并正式开通接单 ${res.weaverNo}` });
    return sanitizeUserForClient(res);
  }),
  "weaver.confirmStarterKitReceived": withWeaver(({ ctx, now }, _p, u) => funnelSvc.confirmStarterKitReceived(ctx.db, { userId: u._id, nowUtcMs: now })),
  "weaver.dashboard": withWeaver(async ({ ctx, now }, _p, u) => {
    const { startUtcMs: monthStart, endUtcMs: nextMonthStart } = cstMonthBounds(now);
    const [account, funnel, rawPackages, keptStockPkgs, yarnClaims, baseYarns, skeinUnitFen, minShipSkeins, defaultAddress, allIncomePkgs] = await Promise.all([
      ctx.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(u._id)),
      ctx.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(u._id)),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: u._id, status: { $in: PACKAGE_STATUS_GROUPS.WEAVER_PRE_SHIP_ACTIVE } }),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: u._id, status: "cancelled_made" }, (p) => Boolean(p.pendingStockQcAt)),
      ctx.db.findWhere<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, { weaverId: u._id }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: 50 }),
      ctx.db.findWhere<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, { status: "active" }),
      getSkeinUnitFen(ctx.db), getConfigInt(ctx.db, "yarn", "minShipSkeins", 3, 1, 100), resolveDefaultWeaverSendAddress(ctx.db, u),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: u._id, status: { $in: PACKAGE_STATUS_GROUPS.WEAVER_INCOME_HISTORY } }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: 200 }),
    ]);
    let packages = [...rawPackages, ...keptStockPkgs];
    const makingPkgs = packages.filter((p) => p.status === "making");
    const activeMakingPkgs = makingPkgs.filter((p) => !hasActiveAftersaleFreeze(p));
    const headMaking = makingPkgs.find((p) => p.queueSeq === 1);
    const hasUnsealedHead = packages.some((p) => (p.status === "photo_review" || p.status === "awaiting_seal") && !hasActiveAftersaleFreeze(p));
    if ((headMaking && hasActiveAftersaleFreeze(headMaking)) || (!hasUnsealedHead && activeMakingPkgs.length > 0 && !activeMakingPkgs.some((p) => p.queueSeq === 1))) {
      await compactWeaverQueue(ctx.db, u._id, now);
      const refreshed = await ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: u._id, status: { $in: PACKAGE_STATUS_GROUPS.WEAVER_PRE_SHIP_ACTIVE } });
      packages = [...refreshed, ...keptStockPkgs];
    }
    packages.sort((a, b) => (a.queueSeq ?? 999) - (b.queueSeq ?? 999));
    const readyShipIds = packages.filter((p) => p.status === "ready_to_ship").map((p) => shipmentId(p._id));
    const offerIds = packages.filter((p) => p.status === "offered" && p.attemptCount > 0).map((p) => dispatchOfferId(p._id, p.attemptCount));
    const makingPkgIds = packages.filter((p) => p.status === "making").map((p) => p._id);
    const [shipMap, offerMap, rejectedReviews, portfolioRev, trialRev, sampleWarehouse] = await Promise.all([
      readyShipIds.length > 0 ? getManyByIds<ShipmentDoc>(ctx.db, COLLECTIONS.SHIPMENTS, readyShipIds) : Promise.resolve(new Map<string, ShipmentDoc>()),
      offerIds.length > 0 ? getManyByIds<DispatchOfferDoc>(ctx.db, COLLECTIONS.DISPATCH_OFFERS, offerIds) : Promise.resolve(new Map<string, DispatchOfferDoc>()),
      makingPkgIds.length > 0 ? findWhereChunked<PhotoReviewDoc>(ctx.db, COLLECTIONS.PHOTO_REVIEWS, "targetId", makingPkgIds, { scene: "shipment_qc", status: "rejected" }) : Promise.resolve([] as PhotoReviewDoc[]),
      funnel && (funnel.portfolioReviewId || (funnel.stage === "apply_entry" && funnel.portfolioAttempts > 0)) ? ctx.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, funnel.portfolioReviewId ?? `rev_portfolio_${u._id}_${funnel.portfolioAttempts}`) : Promise.resolve(null),
      funnel?.trialReviewId ? ctx.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, funnel.trialReviewId) : Promise.resolve(null),
      funnel ? getDefaultSampleWarehouseAddress(ctx.db).catch(() => null) : Promise.resolve(null),
    ]);
    const latestRejectByPkgId = new Map<string, PhotoReviewDoc>();
    for (const rev of rejectedReviews) {
      const prev = latestRejectByPkgId.get(rev.targetId);
      if (!prev || (rev.decidedAt ?? rev.createdAt) > (prev.decidedAt ?? prev.createdAt)) latestRejectByPkgId.set(rev.targetId, rev);
    }
    const packagesForClient = packages.map((p) => {
      const s = p.status === "ready_to_ship" ? shipMap.get(shipmentId(p._id)) : undefined;
      const off = p.status === "offered" && p.attemptCount > 0 ? offerMap.get(dispatchOfferId(p._id, p.attemptCount)) : undefined;
      const rej = p.status === "making" ? latestRejectByPkgId.get(p._id) : undefined;
      return {
        ...sanitizePackageForWeaverClient(p),
        ...(s ? { shipmentPreview: { status: s.status, ...(s.trackingNo ? { trackingNo: s.trackingNo } : {}), ...(s.carrierCode ? { carrierCode: s.carrierCode } : {}), ...(s.pickupCode ? { pickupCode: s.pickupCode } : {}), ...(s.courierName ? { courierName: s.courierName } : {}), ...(s.courierPhone ? { courierPhone: s.courierPhone } : {}), ...(s.stationPhone ? { stationPhone: s.stationPhone } : {}), ...(s.expectedPickupText ? { expectedPickupText: s.expectedPickupText } : {}), ...(s.dispatchEligibleAt !== undefined ? { dispatchEligibleAt: s.dispatchEligibleAt } : {}), ...(s.reshipRequestedAt !== undefined ? { reshipRequestedAt: s.reshipRequestedAt } : {}), ...(s.autoReshipCount !== undefined ? { autoReshipCount: s.autoReshipCount } : {}), ...(s.labelVerifiedAt ? { labelVerifiedAt: s.labelVerifiedAt } : {}) } } : {}),
        ...(off ? { offerExpireAt: off.expireAt } : {}),
        ...(rej?.rejectPartTags?.length ? { latestRejectPartTags: rej.rejectPartTags } : {}),
        ...(rej?.rejectReason ? { latestRejectReason: rej.rejectReason } : {}),
      };
    });
    const signedPkgs = allIncomePkgs.filter((p) => p.status === "signed");
    const monthPkgs = allIncomePkgs.filter((p) => { const ts = p.signedAt ?? p.updatedAt; return ts >= monthStart && ts < nextMonthStart; });
    const incomeEntries = [...allIncomePkgs].sort((a, b) => b.updatedAt - a.updatedAt).filter((p) => p.status === "signed" || p.status === "settled_ready" || p.status === "settled").slice(0, 12).map((p) => ({
      packageId: p._id, title: p.itemsSnapshot[0]?.skuName || p.itemsSnapshot[0]?.skuCode || "手工挂件",
      qty: p.itemsSnapshot.reduce((s, it) => s + it.qty, 0), craftFeeFen: sumPackageCraftFen(p), status: p.status, signedAt: p.signedAt, settleEligibleAt: p.settleEligibleAt, updatedAt: p.updatedAt,
    }));
    const portfolioRejected = Boolean(portfolioRev?.status === "rejected" || funnel?.portfolioRejected);
    const portfolioRejectReason = portfolioRev?.rejectReason ?? funnel?.portfolioRejectReason;
    const trialReviewStatus = trialRev?.status ?? null, trialRejected = trialReviewStatus === "rejected";
    return {
      user: sanitizeWeaverUserForDashboard(u), defaultAddress: defaultAddress ?? null,
      funnel: funnel ? {
        stage: funnel.stage, portfolioSubmitted: Boolean(funnel.portfolioReviewId || funnel.portfolioAttempts > 0), portfolioApproved: portfolioRev?.status === "approved",
        portfolioRejected, ...(portfolioRejected && portfolioRejectReason ? { portfolioRejectReason } : {}), examSampleCode: funnel.examSampleCode,
        trialSubmitted: Boolean(funnel.trialReviewId), trialAttempts: funnel.trialAttempts, trialReviewStatus, trialRejected,
        ...(trialRejected && trialRev?.rejectReason ? { trialRejectReason: trialRev.rejectReason } : {}),
        sampleShippingMode: funnel.sampleShippingMode, sampleTrackingNo: funnel.sampleTrackingNo, samplePickupWindow: funnel.samplePickupWindow,
        samplePickupCode: funnel.samplePickupCode, sampleShippedAt: funnel.sampleShippedAt, sampleWarehouse,
        ...(funnel.cooldownUntil !== undefined ? { cooldownUntil: funnel.cooldownUntil } : {}),
        canReapply: funnel.stage === "rejected" && (!funnel.cooldownUntil || now >= funnel.cooldownUntil),
      } : null,
      account: { payableBalanceFen: account?.payableBalanceFen ?? ZERO_FEN, pendingConfirmFen: sumCraft(signedPkgs), monthEarnedFen: sumCraft(monthPkgs) },
      incomeEntries,
      starterKit: funnel?.starterKitStatus ? { status: funnel.starterKitStatus, trackingNo: funnel.starterKitTrackingNo, carrier: funnel.starterKitCarrier, shippedAt: funnel.starterKitShippedAt, receivedAt: funnel.starterKitReceivedAt } : null,
      yarnSummary: { redeemableSkeins: supply.computeRedeemableSkeins(account?.yarnPoolBalanceFen ?? 0, skeinUnitFen), minShipSkeins, savedYarnDraft: u.savedYarnDraft ?? {} },
      baseYarns: baseYarns.map(sanitizeYarnForWeaverClient), packages: packagesForClient, yarnClaims,
    };
  }),
  "weaver.saveBankCard": withWeaver(({ ctx, now, bankCryptoSecret }, p, u) => supply.bindWeaverBankCard(ctx.db, {
    weaverId: u._id, realName: requireString(p.realName, "realName", 64), bankName: requireString(p.bankName, "bankName", 64),
    bankCardNo: requireString(p.bankCardNo, "bankCardNo", 32), bankCryptoSecret: bankCryptoSecret ?? "", nowUtcMs: now,
  })),
  "weaver.saveAddress": withWeaver(async ({ ctx, now }, p, u) => {
    const saved = await upsertUserAddress(ctx.db, { ownerUserId: u._id, type: "weaver_send", payload: p, prevDefaultAddrId: u.defaultSendAddrId, nowUtcMs: now });
    const addr = saved.address;
    let trippedDirty = false;
    if (addr.isDefault || addr._id === u.defaultSendAddrId || saved.wasDefault) {
      const nextCityQuotaKey = addr.province && addr.city ? `${addr.province}-${addr.city}` : undefined;
      const nextRegionCode = addr.province ? tryInferRegionFromProvince(addr.province) ?? undefined : undefined;
      const userUpd = await ctx.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, u._id, () => true, (cur) => {
        const isEffectiveDefault = addr.isDefault || addr._id === cur.defaultSendAddrId;
        const shouldTripDirty = isEffectiveDefault && saved.addrChanged && cur.pool === "live" && cur.doudianAddrSyncState === "synced";
        if (shouldTripDirty) trippedDirty = true;
        const refreshedAlias = cur.pool === "live" && cur.weaverNo ? formatDoudianAddressAlias({ shopId: cur.doudianShopId ?? "D1", weaverNo: cur.weaverNo, realName: cur.realName || addr.contactName, fallbackCarrierTag: cur.fallbackCarrierTag }) : cur.doudianAddressAlias;
        return {
          ...cur,
          ...(addr.isDefault ? { defaultSendAddrId: addr._id } : {}),
          ...(isEffectiveDefault && nextCityQuotaKey ? { cityQuotaKey: nextCityQuotaKey } : {}),
          ...(isEffectiveDefault && nextRegionCode ? { regionCode: nextRegionCode } : {}),
          ...(shouldTripDirty ? { doudianAddrSyncState: "dirty_addr_changed" as const } : {}),
          ...(refreshedAlias ? { doudianAddressAlias: refreshedAlias } : {}),
          updatedAt: now,
        };
      });
      if (!userUpd.updated) throw new AppError(ERROR_CODES.NOT_FOUND, `织女账号不存在：${u._id}`);
    }
    if (trippedDirty) {
      await revertPendingOffersAndAlertDirtyAddress(ctx.db, u._id, "修改了默认发件地址", now);
    }
    return addr;
  }),
  "weaver.reportTrackingNo": withApproved(({ ctx, now }, p, u) => fulfillment.weaverReportTrackingNo(ctx.db, { packageId: requireString(p.packageId, "packageId", 80), weaverId: u._id, trackingNo: validateTrackingNo(requireString(p.trackingNo, "trackingNo", 64), "trackingNo"), carrierCode: optionalString(p.carrierCode, "carrierCode", 32), nowUtcMs: now })),
  "weaver.verifyWaybillByTrackingNo": withApproved(({ ctx, now }, p, u) => fulfillment.weaverVerifyWaybillByTrackingNo(ctx.db, { weaverId: u._id, trackingNo: validateTrackingNo(requireString(p.trackingNo, "trackingNo", 64), "trackingNo"), carrierCode: optionalString(p.carrierCode, "carrierCode", 32), nowUtcMs: now })),
  "weaver.reportCourierNoShow": withApproved(({ ctx, now }, p, u) => fulfillment.weaverReportCourierNoShow(ctx.db, { packageId: requireString(p.packageId, "packageId", 80), weaverId: u._id, reason: optionalString(p.reason, "reason", 200), logisticsPort: ctx.ports.logistics, nowUtcMs: now })),
  "weaver.resolveEarlyRefundChoice": withApproved(({ ctx, now }, p, u) => fulfillment.weaverResolveEarlyRefundChoice(ctx.db, { packageId: requireString(p.packageId, "packageId", 80), weaverId: u._id, choice: requireEnum(p.choice, "choice", ["release_new", "keep_as_stock"] as const), nowUtcMs: now })),
  "weaver.respondOffer": withWeaver(({ ctx, now }, p, u) => {
    const packageId = requireString(p.packageId, "packageId", 80), action = requireEnum(p.decision, "decision", ["accept", "reject"] as const);
    assertApprovedWeaver(u);
    return dispatch.respondDispatchOffer(ctx.db, { packageId, weaverId: u._id, action, nowUtcMs: now });
  }),
  "weaver.getHeadPattern": loadHeadPattern,
  "weaver.getPatternSignedUrl": async (rc, p) => {
    const head = await loadHeadPattern(rc, p);
    const imageIds = head.patterns.flatMap((pat) => pat.parts.flatMap((part) => part.steps.flatMap((s) => (s.imageFileId ? [s.imageFileId] : []))));
    const resolved = rc.ctx.resolveMediaUrls || rc.ctx.resolveMediaUrl ? await resolveMediaUrlBatch(rc.ctx, imageIds) : null;
    return { ...head, signedUrls: Object.fromEntries(imageIds.map((fid) => [fid, resolved ? (resolved[fid] ?? fid) : `https://tcb-ephemeral.wxtz.local/${encodeURIComponent(fid)}?exp=${head.urlExpiresAt}&wm=${encodeURIComponent(head.watermarkText)}`])) };
  },
  "weaver.releaseOrder": withApproved(async ({ ctx, now }, p, u) => dispatch.releaseMakingOrderVoluntarily(ctx.db, { packageId: requireString(p.packageId, "packageId", 80), weaverId: u._id, cancelFreeHours: await getConfigInt(ctx.db, "dispatch", "cancelFreeHours", 12, 1, 48), nowUtcMs: now })),
  "weaver.submitFinishedWork": withWeaver(async ({ ctx, now }, p, u) => {
    const packageId = requireString(p.packageId, "packageId", 80), slotsObj = requirePlainObject(p.photoSlots, "photoSlots");
    const photoSlots = { frontOnScaleCard: requireString(slotsObj.frontOnScaleCard, "photoSlots.frontOnScaleCard"), sidePlumpness: requireString(slotsObj.sidePlumpness, "photoSlots.sidePlumpness") };
    const sealedPhotoFileId = optionalString(p.sealedPhotoFileId, "sealedPhotoFileId");
    const bagStickerCode = optionalString(p.bagStickerCode, "bagStickerCode", 64);
    const [{ trackingNo, standardSelfShipReimbFen }, reviewSlaHours] = await Promise.all([
      prepareShipmentSubmit(ctx, u, packageId, "making", "Package is not in making state for this weaver", [photoSlots.frontOnScaleCard, photoSlots.sidePlumpness, ...(sealedPhotoFileId ? [sealedPhotoFileId] : [])], optionalString(p.selfDropoffTrackingNo, "selfDropoffTrackingNo", 64), Boolean(bagStickerCode && sealedPhotoFileId)),
      getConfigInt(ctx.db, "dispatch", "reviewSlaHours", 2, 1, 12),
    ]);
    return fulfillment.submitFinishedWork(ctx.db, {
      packageId, weaverId: u._id, photoSlots, sealedPhotoFileId, imageHashes: optionalStringArray(p.imageHashes, "imageHashes", 8, 128),
      bagStickerCode, pickupWindow: optionalString(p.pickupWindow, "pickupWindow", 80),
      selfDropoffTrackingNo: trackingNo, selfDropoffCarrierCode: optionalString(p.selfDropoffCarrierCode, "selfDropoffCarrierCode", 32),
      standardSelfShipReimbFen, reviewSlaHours, logisticsPort: ctx.ports.logistics, shippingPort: ctx.ports.shipping, nowUtcMs: now,
    });
  }),
  "weaver.sealAndSubmit": withWeaver(async ({ ctx, now }, p, u) => {
    const packageId = requireString(p.packageId, "packageId", 80), bagStickerCode = requireString(p.bagStickerCode, "bagStickerCode", 64), sealedPhotoFileId = requireString(p.sealedPhotoFileId, "sealedPhotoFileId");
    const { trackingNo, standardSelfShipReimbFen } = await prepareShipmentSubmit(ctx, u, packageId, "awaiting_seal", "Package is not ready for sealing by this weaver", [sealedPhotoFileId], optionalString(p.selfDropoffTrackingNo, "selfDropoffTrackingNo", 64));
    return fulfillment.sealAndSubmitShipment(ctx.db, {
      packageId, weaverId: u._id, bagStickerCode, sealedPhotoFileId, pickupWindow: optionalString(p.pickupWindow, "pickupWindow", 80),
      selfDropoffTrackingNo: trackingNo, selfDropoffCarrierCode: optionalString(p.selfDropoffCarrierCode, "selfDropoffCarrierCode", 32),
      standardSelfShipReimbFen, logisticsPort: ctx.ports.logistics, shippingPort: ctx.ports.shipping, nowUtcMs: now,
    });
  }),
  "weaver.saveYarnDraft": withWeaver(async ({ ctx, now }, p, u) => {
    assertNotExiting(u, "预选毛线");
    return supply.saveWeaverYarnDraft(ctx.db, { weaverId: u._id, items: requireArray(p.items, "items", 100) as ReadonlyArray<{ yarnCode: string; qty: number }>, skeinRedeemUnitFen: await getSkeinUnitFen(ctx.db), nowUtcMs: now });
  }),
  "weaver.submitYarnClaim": withWeaver(async ({ ctx, now }, p, u) => {
    assertNotExiting(u, "提交毛线申领");
    const sendAddrId = requireString(p.sendAddrId, "sendAddrId", 80), items = requireArray(p.items, "items", 100) as ReadonlyArray<{ yarnCode: string; qty: number }>;
    const [skeinRedeemUnitFen, yarnCfg] = await Promise.all([getSkeinUnitFen(ctx.db), getTypedConfig(ctx.db, "yarn")]);
    const baseShipFen = typeof yarnCfg.shippingFeeFen === "number" && Number.isSafeInteger(yarnCfg.shippingFeeFen) && yarnCfg.shippingFeeFen >= 0 ? yarnCfg.shippingFeeFen : DEFAULT_YARN_SHIP_FEE_FEN;
    let shippingFeeFen: Fen = asFen(baseShipFen);
    if (yarnCfg.shippingFeeInProvFen !== undefined || yarnCfg.shippingFeeCrossProvFen !== undefined) {
      const [sendAddr, whCfg] = await Promise.all([ctx.db.get<AddressDoc>(COLLECTIONS.ADDRESSES, sendAddrId), getTypedConfig(ctx.db, "warehouse")]);
      const whProv = normalizeProvinceBase(typeof whCfg.province === "string" && whCfg.province.trim() ? whCfg.province : "浙江");
      const addrProv = normalizeProvinceBase(sendAddr?.province ?? "");
      shippingFeeFen = asFen(Boolean(addrProv && whProv && addrProv === whProv) ? (yarnCfg.shippingFeeInProvFen ?? baseShipFen) : (yarnCfg.shippingFeeCrossProvFen ?? baseShipFen));
    }
    const res = await supply.submitWeeklyYarnClaim(ctx.db, { weaverId: u._id, sendAddrId, items, shippingFeeFen, skeinRedeemUnitFen, nowUtcMs: now });
    const accAfter = await ctx.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(u._id));
    return { ...res, redeemableSkeins: supply.computeRedeemableSkeins(accAfter?.yarnPoolBalanceFen ?? 0, skeinRedeemUnitFen) };
  }),
  "weaver.cancelYarnClaim": withWeaver(({ ctx, now }, p, u) => supply.cancelWeeklyYarnClaim(ctx.db, { claimId: requireString(p.claimId, "claimId", 100), weaverId: u._id, nowUtcMs: now })),
  "weaver.confirmYarnReceived": withWeaver(async ({ ctx, now }, p, u) => {
    const claimId = requireString(p.claimId, "claimId", 100), confirmPhotoFileId = optionalString(p.confirmPhotoFileId, "confirmPhotoFileId");
    if (confirmPhotoFileId) {
      const claim = await ctx.db.get<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, claimId);
      if (!claim || claim.weaverId !== u._id || claim.status !== "dispatched") throw new AppError(ERROR_CODES.FORBIDDEN, "该申领单当前不可确认收货");
      await submitImageChecksBatch(ctx, [confirmPhotoFileId], 2, 1);
    }
    return supply.confirmYarnClaimReceived(ctx.db, { claimId, weaverId: u._id, confirmPhotoFileId, nowUtcMs: now });
  }),
  "weaver.setAcceptingOrders": withWeaver(async ({ ctx, now }, p, u) => sanitizeUserForClient(await governance.setWeaverOrderAcceptance(ctx.db, {
    weaverId: u._id, acceptingOrders: requireBoolean(p.acceptingOrders, "acceptingOrders"), pauseUntil: optionalInt(p.pauseUntil, "pauseUntil"),
    restDays: p.restDays !== undefined ? optionalStringArray(p.restDays, "restDays", 90, 32) : undefined, nowUtcMs: now,
  }))),
  "weaver.requestExit": withWeaver(({ ctx, now }, _p, u) => governance.requestWeaverExit(ctx.db, { weaverId: u._id, paymentPort: ctx.ports.payment, nowUtcMs: now })),
  "weaver.submitTicket": (rc, p) => handleTicketSubmit(rc, p, "weaver", "other"),
  "weaver.myTickets": (rc, p) => handleTicketList(rc, p, "weaver"),
} satisfies RouteMap;