import { AppError, ERROR_CODES, asAddressId, asPackageId, asSkuCode, asYarnClaimId } from "@wxtz/shared";
import type {
  CloudActionInput, PackageId, PackageItemSnapshot, PatternDoc, RecruitFunnelDoc, TicketDoc, UserDoc,
  WeaverDashboardFunnelView, WeaverDashboardPackageView, WeaverDashboardSafeUserView, WeaverSafePackageItemView,
  WeaverSafePatternView, WeaverSafeTicketView, WeaverSafeYarnClaimView, WeaverSafeYarnView, YarnCatalogDoc, YarnClaimDoc,
} from "@wxtz/shared";
import { CLIENT_SAFE_USER_KEYS, sanitizeUserForClient } from "../../kit/crypto.ts";
import { optionalBoolean, optionalInt, optionalPositiveInt, optionalString, optionalStringArray, parseYarnQtyItems, requireBoolean, requireBoundedInt, requireEnum, requirePlainObject, requireString } from "../../kit/parse.ts";
import * as dispatch from "../../services/dispatch.ts";
import * as fulfillment from "../../services/fulfillment.ts";
import * as funnelSvc from "../../services/funnel.ts";
import * as governance from "../../services/governance.ts";
import * as supply from "../../services/supplyAndPayout.ts";
import * as weaverPortal from "../../services/weaverPortalService.ts";
import { recordAdminAudit } from "../adminJwt.ts";
import { isRawCloudMediaUri, mapObjects, omitFromAllowlist, pick, pickKeys, pickList, pickNumRecord, pickOrNull, pickStrArr, pickStrRecord } from "../projection.ts";
import { assertApprovedWeaver, requireApprovedWeaver, requireMiniProgramUser } from "./guards.ts";
import { MAX_UGC_IMAGES_PER_REQUEST, getConfigInt, handleTicketList, handleTicketSubmit, parseSaveAddressPayload, submitImageChecksBatch, validateTrackingNo } from "./helpers.ts";
import { defineRoutes } from "./types.ts";
import type { CloudRequestContext, RouteContext } from "./types.ts";

type RC = RouteContext;
type Ctx = CloudRequestContext;
type P = Record<string, unknown>;
const withWeaver = <R, Pay = P>(fn: (rc: RC, p: Pay, u: UserDoc) => Promise<R>) => async (rc: RC, p: Pay) => fn(rc, p, await requireMiniProgramUser(rc.ctx, "mp-weaver"));
const withApproved = <R, Pay = P>(fn: (rc: RC, p: Pay, u: UserDoc) => Promise<R>) => async (rc: RC, p: Pay) => fn(rc, p, await requireApprovedWeaver(rc.ctx));
const assertNotExiting = (u: UserDoc, label: string) => { if (u.exitStatus === "exiting" || u.exitStatus === "exited") throw new AppError(ERROR_CODES.FORBIDDEN, `当前账号处于退出中或已退出状态，无法${label}`); };
const reqPkgId = (p: Readonly<{ packageId?: unknown }>) => asPackageId(requireString(p.packageId, "packageId", 80));
const reqTrackNo = (p: Readonly<{ trackingNo?: unknown }>) => validateTrackingNo(requireString(p.trackingNo, "trackingNo", 64), "trackingNo");
const optCarrier = (p: Readonly<{ carrierCode?: unknown }>) => optionalString(p.carrierCode, "carrierCode", 32);

const WEAVER_USER_KEYS = [
  ...omitFromAllowlist(CLIENT_SAFE_USER_KEYS, ["buyerOpenid", "weaverOpenid", "unionid", "legacyBuyerOpenids", "legacyWeaverOpenids", "legacyUnionids", "poolTier"] as const),
  "hasBankCard", "bankCardMasked",
] as const;
const ADDRESS_SPEC = "_id ownerUserId type contactName contactPhone province city district detail isDefault createdAt updatedAt";
const FUNNEL_SPEC = "_id userId stage examSampleCode trialAttempts sampleShippingMode sampleTrackingNo samplePickupWindow samplePickupCode sampleShippedAt starterKitStatus starterKitTrackingNo starterKitCarrier starterKitShippedAt starterKitReceivedAt updatedAt";
const DASH_FUNNEL_SPEC = "stage portfolioSubmitted portfolioApproved portfolioRejected portfolioRejectReason examSampleCode trialSubmitted trialAttempts trialReviewStatus trialRejected trialRejectReason sampleShippingMode sampleTrackingNo samplePickupWindow samplePickupCode sampleShippedAt cooldownUntil canReapply";
const PKG_BASE_SPEC = "_id channel buyerProvince buyerCity totalMin status queueSeq isReadyStockReuse reviewMode bagQrCode earlyRefundPendingAt pendingStockQcAt aftersaleState stallPromptedAt acceptedAt dueAt shippedAt signedAt settleEligibleAt updatedAt";
const SHIP_PREVIEW_SPEC = "status trackingNo carrierCode pickupCode courierName courierPhone stationPhone expectedPickupText dispatchEligibleAt reshipRequestedAt autoReshipCount labelVerifiedAt";
const SHIPMENT_SPEC = `${SHIP_PREVIEW_SPEC} _id packageId fulfillMode pickupWindow sealedPhotoFileId pickupScheduledAt pickedUpAt updatedAt` as const;

function sanitizeWeaverUserForDashboard(user: UserDoc): WeaverDashboardSafeUserView {
  const base = pickKeys(sanitizeUserForClient(user), WEAVER_USER_KEYS);
  return {
    ...base, roles: pickStrArr(base.roles), tags: pickStrArr(base.tags), restDays: pickStrArr(base.restDays), stockQuota: pickNumRecord(base.stockQuota),
    ...(base.blockedCarriers !== undefined ? { blockedCarriers: pickStrArr(base.blockedCarriers) } : {}),
    ...(base.carrierNoShowCounts !== undefined ? { carrierNoShowCounts: pickNumRecord(base.carrierNoShowCounts) } : {}),
  };
}
const projectFunnel = (f: RecruitFunnelDoc) => pick(f, FUNNEL_SPEC);
const projectDashFunnel = (f: WeaverDashboardFunnelView | null): WeaverDashboardFunnelView | null =>
  f ? { ...pick(f, DASH_FUNNEL_SPEC), sampleWarehouse: pickOrNull(f.sampleWarehouse, "contactName contactPhone province city district detail fullAddress") } : null;
const projectYarn = (y: YarnCatalogDoc): WeaverSafeYarnView => ({
  ...pick(y, "_id name brand itemType isBase12 isMaterialPack unitWeightG status"),
  ...(y.packItems !== undefined ? { packItems: pickList(y.packItems, "yarnCode qty") } : {}),
});
const projectPkgItem = (it: PackageItemSnapshot): WeaverSafePackageItemView => ({
  ...pick(it, "skuCode skuName qty standardMin craftFeeFen saleType"),
  yarnBomSnapshot: pickList(it.yarnBomSnapshot, "yarnCode consumedG"),
  ...(it.customSpec && typeof it.customSpec === "object" ? { customSpec: pick(it.customSpec, "text yarnCode customCraftBonusFen") } : {}),
});
const projectDashPkg = ({ pkg, shipment, offerExpireAt, latestRejectPartTags, latestRejectReason }: weaverPortal.WeaverDashboardRawPackage): WeaverDashboardPackageView => ({
  ...pick(pkg, PKG_BASE_SPEC),
  itemsSnapshot: mapObjects(pkg.itemsSnapshot, projectPkgItem),
  ...(shipment ? { shipmentPreview: pick(shipment, SHIP_PREVIEW_SPEC) } : {}),
  ...(offerExpireAt !== undefined ? { offerExpireAt } : {}),
  ...(latestRejectPartTags?.length ? { latestRejectPartTags: pickStrArr(latestRejectPartTags) } : {}),
  ...(latestRejectReason !== undefined ? { latestRejectReason } : {}),
});
const projectYarnClaim = (c: YarnClaimDoc): WeaverSafeYarnClaimView => ({ ...pick(c, "_id weaverId weekKey sendAddrId totalQty shippingFeeFen status receivedConfirmedAt confirmPhotoFileId createdAt"), items: pickList(c.items, "yarnCode qty unitWeightG") });
const projectPatternStep = (step: PatternDoc["parts"][number]["steps"][number]) => {
  const safe = pick(step, "rowNo text stitchCount note imageUrl videoId");
  if (isRawCloudMediaUri(safe.imageUrl)) delete safe.imageUrl;
  if (isRawCloudMediaUri(safe.videoId)) delete safe.videoId;
  return safe;
};
const projectPattern = (pat: PatternDoc): WeaverSafePatternView => ({
  ...pick(pat, "_id skuCode version status updatedAt"),
  parts: mapObjects(pat.parts, (pt) => ({ ...pick(pt, "partName moduleId"), steps: mapObjects(pt.steps, projectPatternStep) })),
});
const projectTicket = (t: TicketDoc): WeaverSafeTicketView => ({ ...pick(t, "_id type relatedId content voiceFileId status reply createdAt updatedAt"), photoFileIds: pickStrArr(t.photoFileIds) });

async function loadHeadPattern({ ctx, now }: RC, p: Readonly<CloudActionInput<"weaver.getHeadPattern">>, includeSignedUrls = false) {
  const u = await requireApprovedWeaver(ctx), rawSku = optionalString(p.skuCode, "skuCode", 64);
  const args = { packageId: reqPkgId(p), weaverId: u._id, skuCode: rawSku ? asSkuCode(rawSku) : undefined, resolveMediaUrls: ctx.resolveMediaUrls, resolveMediaUrl: ctx.resolveMediaUrl, nowUtcMs: now };
  const res = includeSignedUrls ? await dispatch.getHeadPatternWithSignedUrlsForWeaver(ctx.db, args) : await dispatch.getHeadPatternForWeaver(ctx.db, args);
  return { pattern: projectPattern(res.pattern), patterns: res.patterns.map(projectPattern), watermarkText: res.watermarkText, urlExpiresAt: res.urlExpiresAt, ...("signedUrls" in res ? { signedUrls: pickStrRecord(res.signedUrls) } : {}) };
}
async function prepareShipmentSubmit(ctx: Ctx, u: UserDoc, packageId: PackageId, expectedStatus: "making" | "awaiting_seal", errMsg: string, mediaIds: readonly string[], rawTrackingNo?: string, sealingNow = expectedStatus === "awaiting_seal") {
  const trackingNo = rawTrackingNo ? validateTrackingNo(rawTrackingNo, "selfDropoffTrackingNo") : undefined;
  assertApprovedWeaver(u);
  const { standardSelfShipReimbFen } = await weaverPortal.assertWeaverPackageReadyForSubmit(ctx.db, u, packageId, expectedStatus, errMsg, Boolean(trackingNo), sealingNow);
  await submitImageChecksBatch(ctx, mediaIds, 2, mediaIds.length);
  return { trackingNo, standardSelfShipReimbFen };
}
export const routes = defineRoutes({
  "weaver.funnelStep1": withWeaver(async ({ ctx, now }, p, u) => {
    const province = requireString(p.province, "province", 64), city = requireString(p.city, "city", 64), ageConfirmed = optionalBoolean(p.ageConfirmed, "ageConfirmed") ?? true;
    if (!ageConfirmed) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "报名接单须年满 18 周岁");
    const quizCorrectCount = requireBoundedInt(p.quizCorrectCount, "quizCorrectCount", 0, 8), portfolioPhotoFileIds = optionalStringArray(p.portfolioPhotoFileIds, "portfolioPhotoFileIds", MAX_UGC_IMAGES_PER_REQUEST);
    if (portfolioPhotoFileIds.length < 3) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请至少上传 3 张历史钩织作品照");
    await submitImageChecksBatch(ctx, portfolioPhotoFileIds, 2);
    return pick(await funnelSvc.submitFunnelEntryStep1(ctx.db, { userId: u._id, province, city, ageConfirmed, quizCorrectCount, portfolioPhotoFileIds, activeRecruitRegions: await weaverPortal.resolveRecruitActiveRegions(ctx.db), nowUtcMs: now }), "passedQuizAndRegion stage silentPool reason");
  }),
  "weaver.unlockExamSample": withWeaver(async ({ ctx, now }, _p, u) => projectFunnel(await funnelSvc.passPortfolioAndUnlockExamSample(ctx.db, { userId: u._id, requireApprovedPortfolio: true, nowUtcMs: now }))),
  "weaver.submitTrialPhotos": withWeaver(async ({ ctx, now }, p, u) => {
    const frontPhotoFileId = requireString(p.frontPhotoFileId, "frontPhotoFileId"), sidePhotoFileId = requireString(p.sidePhotoFileId, "sidePhotoFileId");
    await weaverPortal.assertWeaverInTrialMakeStage(ctx.db, u._id);
    await submitImageChecksBatch(ctx, [frontPhotoFileId, sidePhotoFileId], 2, 2);
    const res = await funnelSvc.submitFunnelTrialPhotos(ctx.db, { userId: u._id, frontPhotoFileId, sidePhotoFileId, nowUtcMs: now });
    return { funnel: projectFunnel(res.funnel), reviewId: res.reviewId };
  }),
  "weaver.scheduleSampleShipment": withWeaver(async ({ ctx, now }, p, u) => {
    const mode = requireEnum(p.mode, "mode", ["auto_pickup", "self_dropoff"] as const), pickupWindow = optionalString(p.pickupWindow, "pickupWindow", 80), rawTrackingNo = optionalString(p.trackingNo, "trackingNo", 64);
    const trackingNo = mode === "self_dropoff" && rawTrackingNo ? validateTrackingNo(rawTrackingNo, "trackingNo") : rawTrackingNo;
    const senderAddressInput = mode === "auto_pickup" && typeof p.detail === "string" && p.detail.trim().length > 0 ? parseSaveAddressPayload(p, u.phone) : undefined;
    const res = await weaverPortal.scheduleWeaverSampleShipment(ctx.db, u, { mode, pickupWindow, trackingNo, senderAddressInput }, now, (args) => funnelSvc.scheduleFunnelSampleShipment(ctx.db, ctx.ports.logistics, args));
    return { ...pick(res, "trackingNo pickupCode taskId carrierCode addressId"), funnel: projectFunnel(res.funnel) };
  }),
  "weaver.signContract": withWeaver(async ({ ctx, now }, p, u) => {
    const contractVersion = optionalString(p.contractVersion, "contractVersion", 64) ?? await weaverPortal.resolveLegalContractVersion(ctx.db);
    const res = await funnelSvc.signContractAndApproveWeaver(ctx.db, { userId: u._id, contractVersion, dailyCapacityMin: optionalPositiveInt(p.dailyCapacityMin, "dailyCapacityMin"), nowUtcMs: now });
    await recordAdminAudit(ctx.db, { actorUserId: u._id, action: "weaverSignContract", targetId: res._id, nowUtcMs: now, summary: `织女在线签署合作协议 (${res.contractVersion}) 并正式开通接单 ${res.weaverNo}` });
    return sanitizeWeaverUserForDashboard(res);
  }),
  "weaver.confirmStarterKitReceived": withWeaver(async ({ ctx, now }, _p, u) => projectFunnel(await funnelSvc.confirmStarterKitReceived(ctx.db, { userId: u._id, nowUtcMs: now }))),
  "weaver.dashboard": withWeaver(async ({ ctx, now }, _p, u) => {
    const raw = await weaverPortal.loadWeaverDashboardData(ctx.db, u, now, supply.computeRedeemableSkeins, supply.DEFAULT_SKEIN_REDEEM_UNIT_FEN);
    const defaultAddress = pickOrNull(raw.defaultAddress, ADDRESS_SPEC);
    return {
      user: sanitizeWeaverUserForDashboard(u), defaultAddress: defaultAddress ?? null,
      funnel: projectDashFunnel(raw.funnel),
      account: pick(raw.account, "payableBalanceFen pendingConfirmFen monthEarnedFen"),
      incomeEntries: pickList(raw.incomeEntries, "packageId title qty craftFeeFen status signedAt settleEligibleAt updatedAt"),
      starterKit: pickOrNull(raw.starterKit, "status trackingNo carrier shippedAt receivedAt"),
      yarnSummary: { redeemableSkeins: raw.yarnSummary.redeemableSkeins, minShipSkeins: raw.yarnSummary.minShipSkeins, savedYarnDraft: pickNumRecord(raw.yarnSummary.savedYarnDraft) },
      baseYarns: raw.baseYarns.map(projectYarn), packages: raw.packages.map(projectDashPkg), yarnClaims: raw.yarnClaims.map(projectYarnClaim),
    };
  }),
  "weaver.saveBankCard": withWeaver(async ({ ctx, now, bankCryptoSecret }, p, u) => pick(await supply.bindWeaverBankCard(ctx.db, { weaverId: u._id, realName: requireString(p.realName, "realName", 64), bankName: requireString(p.bankName, "bankName", 64), bankCardNo: requireString(p.bankCardNo, "bankCardNo", 32), bankCryptoSecret: bankCryptoSecret ?? "", nowUtcMs: now }), "weaverId realName bankName bankCardLast4 bankCardMasked verifyLevel")),
  "weaver.saveAddress": withWeaver(async ({ ctx, now }, p, u) => pick(await weaverPortal.saveWeaverSendAddress(ctx.db, u, parseSaveAddressPayload(p), now), ADDRESS_SPEC)),
  "weaver.reportTrackingNo": withApproved(async ({ ctx, now }, p, u) => {
    const res = await fulfillment.weaverReportTrackingNo(ctx.db, { packageId: reqPkgId(p), weaverId: u._id, trackingNo: reqTrackNo(p), carrierCode: optCarrier(p), nowUtcMs: now });
    return { shipment: pick(res.shipment, SHIPMENT_SPEC), labelVerifiedAt: res.labelVerifiedAt };
  }),
  "weaver.verifyWaybillByTrackingNo": withApproved(async ({ ctx, now }, p, u) => {
    const res = await fulfillment.weaverVerifyWaybillByTrackingNo(ctx.db, { weaverId: u._id, trackingNo: reqTrackNo(p), carrierCode: optCarrier(p), nowUtcMs: now });
    return { ...pick(res, "packageId bagQrCode skuSummary labelVerifiedAt"), shipment: pick(res.shipment, SHIPMENT_SPEC) };
  }),
  "weaver.reportCourierNoShow": withApproved(async ({ ctx, now }, p, u) => pick(await fulfillment.weaverReportCourierNoShow(ctx.db, { packageId: reqPkgId(p), weaverId: u._id, reason: optionalString(p.reason, "reason", 200), logisticsPort: ctx.ports.logistics, nowUtcMs: now }), "mode expectedPickupText")),
  "weaver.resolveEarlyRefundChoice": withApproved(async ({ ctx, now }, p, u) => pick(await fulfillment.weaverResolveEarlyRefundChoice(ctx.db, { packageId: reqPkgId(p), weaverId: u._id, choice: requireEnum(p.choice, "choice", ["release_new", "keep_as_stock"] as const), nowUtcMs: now }), "status stockRegistered pendingQcForStock")),
  "weaver.respondOffer": withWeaver(async ({ ctx, now }, p, u) => { const packageId = reqPkgId(p), action = requireEnum(p.decision, "decision", ["accept", "reject"] as const); assertApprovedWeaver(u); return pick(await dispatch.respondDispatchOffer(ctx.db, { packageId, weaverId: u._id, action, nowUtcMs: now }), "status queueSeq"); }),
  "weaver.getHeadPattern": (rc, p) => loadHeadPattern(rc, p),
  "weaver.getPatternSignedUrl": async (rc, p) => { const res = await loadHeadPattern(rc, p, true); return { pattern: res.pattern, patterns: res.patterns, signedUrls: res.signedUrls ?? {}, watermarkText: res.watermarkText, urlExpiresAt: res.urlExpiresAt }; },
  "weaver.releaseOrder": withApproved(async ({ ctx, now }, p, u) => pick(await dispatch.releaseMakingOrderVoluntarily(ctx.db, { packageId: reqPkgId(p), weaverId: u._id, cancelFreeHours: await getConfigInt(ctx.db, "dispatch", "cancelFreeHours", 12, 1, 48), nowUtcMs: now }), "penaltyApplied")),
  "weaver.submitFinishedWork": withWeaver(async ({ ctx, now }, p, u) => {
    const packageId = reqPkgId(p), slotsObj = requirePlainObject(p.photoSlots, "photoSlots");
    const photoSlots = { frontOnScaleCard: requireString(slotsObj.frontOnScaleCard, "photoSlots.frontOnScaleCard"), sidePlumpness: requireString(slotsObj.sidePlumpness, "photoSlots.sidePlumpness") };
    const sealedPhotoFileId = optionalString(p.sealedPhotoFileId, "sealedPhotoFileId"), bagStickerCode = optionalString(p.bagStickerCode, "bagStickerCode", 64);
    const [{ trackingNo, standardSelfShipReimbFen }, reviewSlaHours] = await Promise.all([
      prepareShipmentSubmit(ctx, u, packageId, "making", "Package is not in making state for this weaver", [photoSlots.frontOnScaleCard, photoSlots.sidePlumpness, ...(sealedPhotoFileId ? [sealedPhotoFileId] : [])], optionalString(p.selfDropoffTrackingNo, "selfDropoffTrackingNo", 64), Boolean(bagStickerCode && sealedPhotoFileId)),
      getConfigInt(ctx.db, "dispatch", "reviewSlaHours", 2, 1, 12),
    ]);
    return pick(await fulfillment.submitFinishedWork(ctx.db, { packageId, weaverId: u._id, photoSlots, sealedPhotoFileId, imageHashes: optionalStringArray(p.imageHashes, "imageHashes", 8, 128), bagStickerCode, pickupWindow: optionalString(p.pickupWindow, "pickupWindow", 80), selfDropoffTrackingNo: trackingNo, selfDropoffCarrierCode: optionalString(p.selfDropoffCarrierCode, "selfDropoffCarrierCode", 32), standardSelfShipReimbFen, reviewSlaHours, logisticsPort: ctx.ports.logistics, shippingPort: ctx.ports.shipping, nowUtcMs: now }), "nextStatus reviewId duplicateFlagged bagQrCode expectedPickupText dispatchEligibleAt");
  }),
  "weaver.sealAndSubmit": withWeaver(async ({ ctx, now }, p, u) => {
    const packageId = reqPkgId(p), bagStickerCode = requireString(p.bagStickerCode, "bagStickerCode", 64), sealedPhotoFileId = requireString(p.sealedPhotoFileId, "sealedPhotoFileId");
    const { trackingNo, standardSelfShipReimbFen } = await prepareShipmentSubmit(ctx, u, packageId, "awaiting_seal", "Package is not ready for sealing by this weaver", [sealedPhotoFileId], optionalString(p.selfDropoffTrackingNo, "selfDropoffTrackingNo", 64));
    return pick(await fulfillment.sealAndSubmitShipment(ctx.db, { packageId, weaverId: u._id, bagStickerCode, sealedPhotoFileId, pickupWindow: optionalString(p.pickupWindow, "pickupWindow", 80), selfDropoffTrackingNo: trackingNo, selfDropoffCarrierCode: optionalString(p.selfDropoffCarrierCode, "selfDropoffCarrierCode", 32), standardSelfShipReimbFen, logisticsPort: ctx.ports.logistics, shippingPort: ctx.ports.shipping, nowUtcMs: now }), "status bagQrCode expectedPickupText dispatchEligibleAt");
  }),
  "weaver.saveYarnDraft": withWeaver(async ({ ctx, now }, p, u) => {
    assertNotExiting(u, "预选毛线");
    const items = parseYarnQtyItems(p.items, "items", 100);
    const res = await weaverPortal.saveWeaverYarnDraftPortal(ctx.db, supply.DEFAULT_SKEIN_REDEEM_UNIT_FEN, (skeinRedeemUnitFen) => supply.saveWeaverYarnDraft(ctx.db, { weaverId: u._id, items, skeinRedeemUnitFen, nowUtcMs: now }));
    return { redeemableSkeins: res.redeemableSkeins, savedYarnDraft: pickNumRecord(res.savedYarnDraft) };
  }),
  "weaver.submitYarnClaim": withWeaver(async ({ ctx, now }, p, u) => {
    assertNotExiting(u, "提交毛线申领");
    const sendAddrId = asAddressId(requireString(p.sendAddrId, "sendAddrId", 80)), items = parseYarnQtyItems(p.items, "items", 100);
    const res = await weaverPortal.submitWeaverYarnClaimPortal(ctx.db, u._id, sendAddrId, supply.DEFAULT_SKEIN_REDEEM_UNIT_FEN, supply.computeRedeemableSkeins, ({ shippingFeeFen, skeinRedeemUnitFen }) => supply.submitWeeklyYarnClaim(ctx.db, { weaverId: u._id, sendAddrId, items, shippingFeeFen, skeinRedeemUnitFen, nowUtcMs: now }));
    return { ...projectYarnClaim(res), redeemableSkeins: res.redeemableSkeins };
  }),
  "weaver.cancelYarnClaim": withWeaver(async ({ ctx, now }, p, u) => projectYarnClaim(await supply.cancelWeeklyYarnClaim(ctx.db, { claimId: asYarnClaimId(requireString(p.claimId, "claimId", 100)), weaverId: u._id, nowUtcMs: now }))),
  "weaver.confirmYarnReceived": withWeaver(async ({ ctx, now }, p, u) => {
    const claimId = asYarnClaimId(requireString(p.claimId, "claimId", 100)), confirmPhotoFileId = optionalString(p.confirmPhotoFileId, "confirmPhotoFileId");
    if (confirmPhotoFileId) { await weaverPortal.assertYarnClaimReadyForConfirm(ctx.db, u._id, claimId); await submitImageChecksBatch(ctx, [confirmPhotoFileId], 2, 1); }
    return projectYarnClaim(await supply.confirmYarnClaimReceived(ctx.db, { claimId, weaverId: u._id, confirmPhotoFileId, nowUtcMs: now }));
  }),
  "weaver.setAcceptingOrders": withWeaver(async ({ ctx, now }, p, u) => sanitizeWeaverUserForDashboard(await governance.setWeaverOrderAcceptance(ctx.db, { weaverId: u._id, acceptingOrders: requireBoolean(p.acceptingOrders, "acceptingOrders"), pauseUntil: optionalInt(p.pauseUntil, "pauseUntil"), restDays: p.restDays !== undefined ? optionalStringArray(p.restDays, "restDays", 90, 32) : undefined, nowUtcMs: now }))),
  "weaver.requestExit": withWeaver(async ({ ctx, now }, _p, u) => pick(await governance.requestWeaverExit(ctx.db, { weaverId: u._id, paymentPort: ctx.ports.payment, nowUtcMs: now }), "refundedFen wxRefundId")),
  "weaver.submitTicket": async (rc, p) => projectTicket(await handleTicketSubmit(rc, p, "weaver", "other")),
  "weaver.myTickets": async (rc, p) => (await handleTicketList(rc, p, "weaver")).map(projectTicket),
});
