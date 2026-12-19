import { AppError, ERROR_CODES, asAddressId, asPackageId, asSkuCode, asYarnClaimId } from "@wxtz/shared";
import type { CloudActionInput, PackageId, UserDoc } from "@wxtz/shared";
import { sanitizeUserForClient } from "../../kit/crypto.ts";
import { optionalBoolean, optionalInt, optionalPositiveInt, optionalString, optionalStringArray, parseYarnQtyItems, requireBoolean, requireBoundedInt, requireEnum, requirePlainObject, requireString } from "../../kit/parse.ts";
import * as dispatch from "../../services/dispatch.ts";
import * as fulfillment from "../../services/fulfillment.ts";
import * as funnelSvc from "../../services/funnel.ts";
import * as governance from "../../services/governance.ts";
import * as supply from "../../services/supplyAndPayout.ts";
import * as weaverPortal from "../../services/weaverPortalService.ts";
import { recordAdminAudit } from "../adminJwt.ts";
import { assertApprovedWeaver, requireApprovedWeaver, requireMiniProgramUser } from "./guards.ts";
import { MAX_UGC_IMAGES_PER_REQUEST, getConfigInt, handleTicketList, handleTicketSubmit, parseSaveAddressPayload, resolveMediaUrlBatch, sanitizeWeaverUserForDashboard, submitImageChecksBatch, validateTrackingNo } from "./helpers.ts";
import { defineRoutes } from "./types.ts";
import type { CloudRequestContext, RouteContext } from "./types.ts";

type RC = RouteContext;
type Ctx = CloudRequestContext;
type P = Record<string, unknown>;
const withWeaver = <R, Pay = P>(fn: (rc: RC, p: Pay, u: UserDoc) => Promise<R>) => async (rc: RC, p: Pay) => fn(rc, p, await requireMiniProgramUser(rc.ctx, "mp-weaver"));
const withApproved = <R, Pay = P>(fn: (rc: RC, p: Pay, u: UserDoc) => Promise<R>) => async (rc: RC, p: Pay) => fn(rc, p, await requireApprovedWeaver(rc.ctx));
const assertNotExiting = (u: UserDoc, label: string) => { if (u.exitStatus === "exiting" || u.exitStatus === "exited") throw new AppError(ERROR_CODES.FORBIDDEN, `当前账号处于退出中或已退出状态，无法${label}`); };
async function loadHeadPattern({ ctx, now }: RC, p: Readonly<CloudActionInput<"weaver.getHeadPattern">>) {
  const u = await requireApprovedWeaver(ctx), rawSku = optionalString(p.skuCode, "skuCode", 64);
  return dispatch.getHeadPatternForWeaver(ctx.db, { packageId: asPackageId(requireString(p.packageId, "packageId", 80)), weaverId: u._id, skuCode: rawSku ? asSkuCode(rawSku) : undefined, nowUtcMs: now });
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
    return funnelSvc.submitFunnelEntryStep1(ctx.db, { userId: u._id, province, city, ageConfirmed, quizCorrectCount, portfolioPhotoFileIds, activeRecruitRegions: await weaverPortal.resolveRecruitActiveRegions(ctx.db), nowUtcMs: now });
  }),
  "weaver.unlockExamSample": withWeaver(({ ctx, now }, _p, u) => funnelSvc.passPortfolioAndUnlockExamSample(ctx.db, { userId: u._id, requireApprovedPortfolio: true, nowUtcMs: now })),
  "weaver.submitTrialPhotos": withWeaver(async ({ ctx, now }, p, u) => {
    const frontPhotoFileId = requireString(p.frontPhotoFileId, "frontPhotoFileId"), sidePhotoFileId = requireString(p.sidePhotoFileId, "sidePhotoFileId");
    await weaverPortal.assertWeaverInTrialMakeStage(ctx.db, u._id);
    await submitImageChecksBatch(ctx, [frontPhotoFileId, sidePhotoFileId], 2, 2);
    return funnelSvc.submitFunnelTrialPhotos(ctx.db, { userId: u._id, frontPhotoFileId, sidePhotoFileId, nowUtcMs: now });
  }),
  "weaver.scheduleSampleShipment": withWeaver(({ ctx, now }, p, u) => {
    const mode = requireEnum(p.mode, "mode", ["auto_pickup", "self_dropoff"] as const), pickupWindow = optionalString(p.pickupWindow, "pickupWindow", 80), rawTrackingNo = optionalString(p.trackingNo, "trackingNo", 64);
    const trackingNo = mode === "self_dropoff" && rawTrackingNo ? validateTrackingNo(rawTrackingNo, "trackingNo") : rawTrackingNo;
    const senderAddressInput = mode === "auto_pickup" && typeof p.detail === "string" && p.detail.trim().length > 0 ? parseSaveAddressPayload(p, u.phone) : undefined;
    return weaverPortal.scheduleWeaverSampleShipment(ctx.db, u, { mode, pickupWindow, trackingNo, senderAddressInput }, now, (args) => funnelSvc.scheduleFunnelSampleShipment(ctx.db, ctx.ports.logistics, args));
  }),
  "weaver.signContract": withWeaver(async ({ ctx, now }, p, u) => {
    const contractVersion = optionalString(p.contractVersion, "contractVersion", 64) ?? await weaverPortal.resolveLegalContractVersion(ctx.db);
    const res = await funnelSvc.signContractAndApproveWeaver(ctx.db, { userId: u._id, contractVersion, dailyCapacityMin: optionalPositiveInt(p.dailyCapacityMin, "dailyCapacityMin"), nowUtcMs: now });
    await recordAdminAudit(ctx.db, { actorUserId: u._id, action: "weaverSignContract", targetId: res._id, nowUtcMs: now, summary: `织女在线签署合作协议 (${res.contractVersion}) 并正式开通接单 ${res.weaverNo}` });
    return sanitizeUserForClient(res);
  }),
  "weaver.confirmStarterKitReceived": withWeaver(({ ctx, now }, _p, u) => funnelSvc.confirmStarterKitReceived(ctx.db, { userId: u._id, nowUtcMs: now })),
  "weaver.dashboard": withWeaver(async ({ ctx, now }, _p, u) => {
    const { defaultAddress, ...rest } = await weaverPortal.loadWeaverDashboardData(ctx.db, u, now, supply.computeRedeemableSkeins, supply.DEFAULT_SKEIN_REDEEM_UNIT_FEN);
    return {
      user: sanitizeWeaverUserForDashboard(u), defaultAddress: defaultAddress ?? null,
      ...rest,
    };
  }),
  "weaver.saveBankCard": withWeaver(({ ctx, now, bankCryptoSecret }, p, u) => supply.bindWeaverBankCard(ctx.db, { weaverId: u._id, realName: requireString(p.realName, "realName", 64), bankName: requireString(p.bankName, "bankName", 64), bankCardNo: requireString(p.bankCardNo, "bankCardNo", 32), bankCryptoSecret: bankCryptoSecret ?? "", nowUtcMs: now })),
  "weaver.saveAddress": withWeaver(({ ctx, now }, p, u) => weaverPortal.saveWeaverSendAddress(ctx.db, u, parseSaveAddressPayload(p), now)),
  "weaver.reportTrackingNo": withApproved(({ ctx, now }, p, u) => fulfillment.weaverReportTrackingNo(ctx.db, { packageId: asPackageId(requireString(p.packageId, "packageId", 80)), weaverId: u._id, trackingNo: validateTrackingNo(requireString(p.trackingNo, "trackingNo", 64), "trackingNo"), carrierCode: optionalString(p.carrierCode, "carrierCode", 32), nowUtcMs: now })),
  "weaver.verifyWaybillByTrackingNo": withApproved(({ ctx, now }, p, u) => fulfillment.weaverVerifyWaybillByTrackingNo(ctx.db, { weaverId: u._id, trackingNo: validateTrackingNo(requireString(p.trackingNo, "trackingNo", 64), "trackingNo"), carrierCode: optionalString(p.carrierCode, "carrierCode", 32), nowUtcMs: now })),
  "weaver.reportCourierNoShow": withApproved(({ ctx, now }, p, u) => fulfillment.weaverReportCourierNoShow(ctx.db, { packageId: asPackageId(requireString(p.packageId, "packageId", 80)), weaverId: u._id, reason: optionalString(p.reason, "reason", 200), logisticsPort: ctx.ports.logistics, nowUtcMs: now })),
  "weaver.resolveEarlyRefundChoice": withApproved(({ ctx, now }, p, u) => fulfillment.weaverResolveEarlyRefundChoice(ctx.db, { packageId: asPackageId(requireString(p.packageId, "packageId", 80)), weaverId: u._id, choice: requireEnum(p.choice, "choice", ["release_new", "keep_as_stock"] as const), nowUtcMs: now })),
  "weaver.respondOffer": withWeaver(({ ctx, now }, p, u) => { const packageId = asPackageId(requireString(p.packageId, "packageId", 80)), action = requireEnum(p.decision, "decision", ["accept", "reject"] as const); assertApprovedWeaver(u); return dispatch.respondDispatchOffer(ctx.db, { packageId, weaverId: u._id, action, nowUtcMs: now }); }),
  "weaver.getHeadPattern": loadHeadPattern,
  "weaver.getPatternSignedUrl": async (rc, p) => {
    const head = await loadHeadPattern(rc, p), imageIds = head.patterns.flatMap((pat) => pat.parts.flatMap((part) => part.steps.flatMap((s) => (s.imageFileId ? [s.imageFileId] : []))));
    const resolved = rc.ctx.resolveMediaUrls || rc.ctx.resolveMediaUrl ? await resolveMediaUrlBatch(rc.ctx, imageIds) : null;
    return { ...head, signedUrls: Object.fromEntries(imageIds.map((fid) => [fid, resolved ? (resolved[fid] ?? fid) : `https://tcb-ephemeral.wxtz.local/${encodeURIComponent(fid)}?exp=${head.urlExpiresAt}&wm=${encodeURIComponent(head.watermarkText)}`])) };
  },
  "weaver.releaseOrder": withApproved(async ({ ctx, now }, p, u) => dispatch.releaseMakingOrderVoluntarily(ctx.db, { packageId: asPackageId(requireString(p.packageId, "packageId", 80)), weaverId: u._id, cancelFreeHours: await getConfigInt(ctx.db, "dispatch", "cancelFreeHours", 12, 1, 48), nowUtcMs: now })),
  "weaver.submitFinishedWork": withWeaver(async ({ ctx, now }, p, u) => {
    const packageId = asPackageId(requireString(p.packageId, "packageId", 80)), slotsObj = requirePlainObject(p.photoSlots, "photoSlots");
    const photoSlots = { frontOnScaleCard: requireString(slotsObj.frontOnScaleCard, "photoSlots.frontOnScaleCard"), sidePlumpness: requireString(slotsObj.sidePlumpness, "photoSlots.sidePlumpness") };
    const sealedPhotoFileId = optionalString(p.sealedPhotoFileId, "sealedPhotoFileId"), bagStickerCode = optionalString(p.bagStickerCode, "bagStickerCode", 64);
    const [{ trackingNo, standardSelfShipReimbFen }, reviewSlaHours] = await Promise.all([
      prepareShipmentSubmit(ctx, u, packageId, "making", "Package is not in making state for this weaver", [photoSlots.frontOnScaleCard, photoSlots.sidePlumpness, ...(sealedPhotoFileId ? [sealedPhotoFileId] : [])], optionalString(p.selfDropoffTrackingNo, "selfDropoffTrackingNo", 64), Boolean(bagStickerCode && sealedPhotoFileId)),
      getConfigInt(ctx.db, "dispatch", "reviewSlaHours", 2, 1, 12),
    ]);
    return fulfillment.submitFinishedWork(ctx.db, { packageId, weaverId: u._id, photoSlots, sealedPhotoFileId, imageHashes: optionalStringArray(p.imageHashes, "imageHashes", 8, 128), bagStickerCode, pickupWindow: optionalString(p.pickupWindow, "pickupWindow", 80), selfDropoffTrackingNo: trackingNo, selfDropoffCarrierCode: optionalString(p.selfDropoffCarrierCode, "selfDropoffCarrierCode", 32), standardSelfShipReimbFen, reviewSlaHours, logisticsPort: ctx.ports.logistics, shippingPort: ctx.ports.shipping, nowUtcMs: now });
  }),
  "weaver.sealAndSubmit": withWeaver(async ({ ctx, now }, p, u) => {
    const packageId = asPackageId(requireString(p.packageId, "packageId", 80)), bagStickerCode = requireString(p.bagStickerCode, "bagStickerCode", 64), sealedPhotoFileId = requireString(p.sealedPhotoFileId, "sealedPhotoFileId");
    const { trackingNo, standardSelfShipReimbFen } = await prepareShipmentSubmit(ctx, u, packageId, "awaiting_seal", "Package is not ready for sealing by this weaver", [sealedPhotoFileId], optionalString(p.selfDropoffTrackingNo, "selfDropoffTrackingNo", 64));
    return fulfillment.sealAndSubmitShipment(ctx.db, { packageId, weaverId: u._id, bagStickerCode, sealedPhotoFileId, pickupWindow: optionalString(p.pickupWindow, "pickupWindow", 80), selfDropoffTrackingNo: trackingNo, selfDropoffCarrierCode: optionalString(p.selfDropoffCarrierCode, "selfDropoffCarrierCode", 32), standardSelfShipReimbFen, logisticsPort: ctx.ports.logistics, shippingPort: ctx.ports.shipping, nowUtcMs: now });
  }),
  "weaver.saveYarnDraft": withWeaver(({ ctx, now }, p, u) => { assertNotExiting(u, "预选毛线"); const items = parseYarnQtyItems(p.items, "items", 100); return weaverPortal.saveWeaverYarnDraftPortal(ctx.db, supply.DEFAULT_SKEIN_REDEEM_UNIT_FEN, (skeinRedeemUnitFen) => supply.saveWeaverYarnDraft(ctx.db, { weaverId: u._id, items, skeinRedeemUnitFen, nowUtcMs: now })); }),
  "weaver.submitYarnClaim": withWeaver(({ ctx, now }, p, u) => { assertNotExiting(u, "提交毛线申领"); const sendAddrId = asAddressId(requireString(p.sendAddrId, "sendAddrId", 80)), items = parseYarnQtyItems(p.items, "items", 100); return weaverPortal.submitWeaverYarnClaimPortal(ctx.db, u._id, sendAddrId, supply.DEFAULT_SKEIN_REDEEM_UNIT_FEN, supply.computeRedeemableSkeins, ({ shippingFeeFen, skeinRedeemUnitFen }) => supply.submitWeeklyYarnClaim(ctx.db, { weaverId: u._id, sendAddrId, items, shippingFeeFen, skeinRedeemUnitFen, nowUtcMs: now })); }),
  "weaver.cancelYarnClaim": withWeaver(({ ctx, now }, p, u) => supply.cancelWeeklyYarnClaim(ctx.db, { claimId: asYarnClaimId(requireString(p.claimId, "claimId", 100)), weaverId: u._id, nowUtcMs: now })),
  "weaver.confirmYarnReceived": withWeaver(async ({ ctx, now }, p, u) => {
    const claimId = asYarnClaimId(requireString(p.claimId, "claimId", 100)), confirmPhotoFileId = optionalString(p.confirmPhotoFileId, "confirmPhotoFileId");
    if (confirmPhotoFileId) { await weaverPortal.assertYarnClaimReadyForConfirm(ctx.db, u._id, claimId); await submitImageChecksBatch(ctx, [confirmPhotoFileId], 2, 1); }
    return supply.confirmYarnClaimReceived(ctx.db, { claimId, weaverId: u._id, confirmPhotoFileId, nowUtcMs: now });
  }),
  "weaver.setAcceptingOrders": withWeaver(async ({ ctx, now }, p, u) => sanitizeUserForClient(await governance.setWeaverOrderAcceptance(ctx.db, { weaverId: u._id, acceptingOrders: requireBoolean(p.acceptingOrders, "acceptingOrders"), pauseUntil: optionalInt(p.pauseUntil, "pauseUntil"), restDays: p.restDays !== undefined ? optionalStringArray(p.restDays, "restDays", 90, 32) : undefined, nowUtcMs: now }))),
  "weaver.requestExit": withWeaver(({ ctx, now }, _p, u) => governance.requestWeaverExit(ctx.db, { weaverId: u._id, paymentPort: ctx.ports.payment, nowUtcMs: now })),
  "weaver.submitTicket": (rc, p) => handleTicketSubmit(rc, p, "weaver", "other"),
  "weaver.myTickets": (rc, p) => handleTicketList(rc, p, "weaver"),
});
