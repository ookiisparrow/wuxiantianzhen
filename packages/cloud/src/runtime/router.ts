import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  PHOTO_REVIEW_STATUS_SPEC,
  ZERO_FEN,
  asFen,
  computeSafeLiveStockPlan,
  type AddressDoc,
  type Fen,
  type OrderPackageDoc,
  type PhotoReviewDoc,
  type ProductDoc,
  type RecruitFunnelDoc,
  type RefundDoc,
  type RegionCode,
  type StyleDoc,
  type StyleEnrollmentDoc,
  type SystemConfigDoc,
  type TicketDoc,
  type UserDoc,
  type VolunteerDoc,
  type VolunteerVoteDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
  type YarnCatalogDoc,
  type YarnClaimDoc,
} from "@wxtz/shared";
import { loginOrMergeUser, type MiniProgramApp } from "../kit/auth.ts";
import { sanitizeUserForClient } from "../kit/crypto.ts";
import type { DbAdapter } from "../kit/db.ts";
import { newUserId, recruitFunnelId, volunteerId, volunteerVoteId, weaverAccountId } from "../kit/ids.ts";
import { reconcileWeaverAccount } from "../kit/ledger.ts";
import { releaseExpiredReservations } from "../kit/stockLock.ts";
import { transitionStatus } from "../kit/transition.ts";
import {
  type ExternalPorts,
  normalizeKuaidi100WebhookPayload,
  verifyAndDecryptWxPayV3Notification,
  verifyKuaidi100Signature,
} from "../ports/index.ts";
import {
  checkProductSellability,
  completeReturnStationResale,
  createMpBuyerOrder,
  handleWxPaySuccessWebhook,
  recordCourierClaimRecovery,
  recordDouyinReturnAtStation,
  recordPackageLogisticsLoss,
  requestMpBuyerRefund,
  resolvePendingRefundByAdmin,
} from "../services/buyerMall.ts";
import {
  generateBagStickerBatch,
  getSystemConfig,
  reassignManualHoldPackage,
  upsertPattern,
  upsertPatternModule,
  upsertProduct,
  upsertStyleWithBom,
  upsertSystemConfig,
  upsertYarnCatalogItem,
} from "../services/catalogAdmin.ts";
import {
  dispatchPoolTick,
  getHeadPatternForWeaver,
  releaseMakingOrderVoluntarily,
  respondDispatchOffer,
  sweepOffersAndStalledPackages,
} from "../services/dispatch.ts";
import { commitDouyinImport, importDouyinLogisticsCsv, previewDouyinImport } from "../services/douyinCsv.ts";
import {
  activateFanVolunteerAfterExam,
  adminArbitratePhotoReview,
  castVolunteerVote,
  getBlindReviewCardForVolunteer,
  getVolunteerOnboardingExamQuestions,
  handleKuaidi100Webhook,
  sealAndSubmitShipment,
  submitFinishedWork,
  sweepPhotoReviewSla,
  sweepSettleEligiblePackages,
  sweepUnscheduledMpPickups,
} from "../services/fulfillment.ts";
import {
  confirmStarterKitReceived,
  passPortfolioAndUnlockExamSample,
  passTrialPhotosToSampleInspect,
  recordPhysicalSampleInspection,
  releaseWaitCapacityToContract,
  scheduleFunnelSampleShipment,
  shipStarterKitToWeaver,
  signContractAndApproveWeaver,
  submitFunnelEntryStep1,
  submitFunnelTrialPhotos,
} from "../services/funnel.ts";
import {
  computeCurrentMonthSalesFen,
  listTickets,
  replyAndResolveTicket,
  requestWeaverExit,
  runDailyDueAndStockAlerts,
  runWeeklyGovernance,
  setWeaverOrderAcceptance,
  submitTicket,
  subscribeProductRestockReminder,
  sweepOfferPreExpirySmsReminders,
} from "../services/governance.ts";
import {
  DEFAULT_SKEIN_REDEEM_UNIT_FEN,
  bindWeaverBankCard,
  cancelWeeklyYarnClaim,
  computeRedeemableSkeins,
  confirmSettlementBatchPaid,
  confirmYarnClaimReceived,
  createSettlementBatchAndExportBankCsv,
  exportSupplierCsvAndMarkDispatched,
  saveWeaverYarnDraft,
  submitWeeklyYarnClaim,
} from "../services/supplyAndPayout.ts";
import { recordAdminAudit, verifyAdminJwt } from "./adminJwt.ts";
import {
  allowEmptyString,
  optionalBoolean,
  optionalFiniteNumber,
  optionalInt,
  optionalPositiveInt,
  optionalString,
  optionalStringArray,
  requireBoolean,
  requireFiniteNumber,
  requireInt,
  requirePlainObject,
  requirePositiveInt,
  requireString,
} from "./parse.ts";

export interface WebhookSecretsConfig {
  wxpayPlatformPublicKeyPem?: string;
  wxpayApiV3Key?: string;
  kuaidi100Salt?: string;
}

export interface CloudRequestContext {
  db: DbAdapter;
  ports: ExternalPorts;
  app?: MiniProgramApp;
  openid?: string;
  unionid?: string;
  invocationSource?: "mp_client" | "timer" | "http_gateway" | "internal";
  allowPlaintextPhoneLogin?: boolean;
  adminJwtSecret: string;
  bankCryptoSecret?: string;
  adminToken?: string;
  webhookSecrets?: WebhookSecretsConfig;
  wxpayMchId?: string;
  nowUtcMs?: number;
}

export type ApiResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; code: string; message: string; details?: Record<string, unknown> };

const DEFAULT_SELF_SHIP_REIMB_FEN = asFen(500); // ¥5.00 standard township station first-weight subsidy
const DEFAULT_YARN_SHIP_FEE_FEN = asFen(250); // ¥2.50 weekly JZH yarn shipping fee
const DEFAULT_SAMPLE_WAREHOUSE_ADDRESS = {
  contactName: "无限天真收件处",
  contactPhone: "13805718899",
  province: "浙江省",
  city: "杭州市",
  district: "滨江区",
  detail: "江南大道 3 号楼 204",
} as const;

async function requireMiniProgramUser(ctx: CloudRequestContext, expectedApp?: MiniProgramApp): Promise<UserDoc> {
  if (!ctx.openid || !ctx.app) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "请在微信小程序内打开");
  }
  if (expectedApp && ctx.app !== expectedApp) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "当前小程序端无权调用该接口");
  }
  const field = ctx.app === "mp-buyer" ? "buyerOpenid" : "weaverOpenid";
  const found = await ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { [field]: ctx.openid });
  if (!found[0]) {
    throw new AppError(ERROR_CODES.PHONE_REQUIRED, "请先完成手机号绑定登录");
  }
  return found[0];
}

function assertNotMiniProgramClient(ctx: CloudRequestContext): void {
  if (ctx.invocationSource === "mp_client" || Boolean(ctx.openid)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "内部回调与定时任务禁止小程序客户端直接调用");
  }
}

function assertCronCaller(ctx: CloudRequestContext, nowUtcMs: number): void {
  assertNotMiniProgramClient(ctx);
  if (ctx.invocationSource === "http_gateway") {
    verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, nowUtcMs);
  }
}

async function getServerRecruitRegions(db: DbAdapter): Promise<readonly RegionCode[]> {
  const cfg = await db.get<SystemConfigDoc>(COLLECTIONS.SYSTEM_CONFIG, "recruit");
  const raw = cfg?.activeRecruitRegions ?? (cfg?.value as Record<string, unknown> | undefined)?.activeRecruitRegions;
  return Array.isArray(raw) && raw.length > 0 ? (raw as RegionCode[]) : ["jzh"];
}

async function getServerSkeinRedeemUnitFen(db: DbAdapter): Promise<Fen> {
  const cfg = await db.get<SystemConfigDoc>(COLLECTIONS.SYSTEM_CONFIG, "yarn");
  const raw = cfg?.skeinRedeemUnitFen ?? (cfg?.value as Record<string, unknown> | undefined)?.skeinRedeemUnitFen;
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0
    ? asFen(raw)
    : DEFAULT_SKEIN_REDEEM_UNIT_FEN;
}

async function getServerWxPayMchId(db: DbAdapter, envMchId?: string): Promise<string> {
  const cfg = await db.get<SystemConfigDoc>(COLLECTIONS.SYSTEM_CONFIG, "payment");
  const raw = cfg?.mchId ?? (cfg?.value as Record<string, unknown> | undefined)?.mchId;
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  if (typeof envMchId === "string" && envMchId.trim().length > 0) return envMchId.trim();
  return "MCH_DEFAULT";
}

const FAKE_ADDRESS_LABELS = new Set(["默认收件人", "默认收货人", "默认详细地址", "默认收货地址"]);

async function upsertUserAddress(
  db: DbAdapter,
  params: {
    ownerUserId: string;
    type: AddressDoc["type"];
    payload: Record<string, any>;
    nowUtcMs: number;
  },
): Promise<AddressDoc> {
  const addrId = optionalString(params.payload.addressId, "addressId") ?? `addr_${newUserId().slice(4)}`;
  const existing = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, addrId);
  if (existing && existing.ownerUserId !== params.ownerUserId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "无权修改他人地址");
  }
  const contactName = requireString(params.payload.contactName, "contactName");
  const contactPhone = requireString(params.payload.contactPhone, "contactPhone");
  const province = requireString(params.payload.province, "province");
  const city = requireString(params.payload.city, "city");
  const district = requireString(params.payload.district, "district");
  const detail = requireString(params.payload.detail, "detail");
  if (FAKE_ADDRESS_LABELS.has(contactName) || FAKE_ADDRESS_LABELS.has(detail)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请填写真实收货人姓名与详细地址");
  }
  if (!/^1\d{10}$/.test(contactPhone)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请填写有效的 11 位收件手机号");
  }
  const doc: AddressDoc = {
    _id: addrId,
    ownerUserId: params.ownerUserId,
    type: params.type,
    contactName,
    contactPhone,
    province,
    city,
    district,
    detail,
    isDefault: optionalBoolean(params.payload.isDefault, "isDefault") ?? true,
    createdAt: existing?.createdAt ?? params.nowUtcMs,
    updatedAt: params.nowUtcMs,
  };
  await db.put(COLLECTIONS.ADDRESSES, doc);
  return doc;
}

/**
 * Unified CloudBase entrypoint router dispatching actions across all domains
 * (`auth.*`, `weaver.*`, `volunteer.*`, `buyer.*`, `admin.*`, `webhook.*`, `cron.*`).
 */
export async function dispatchCloudAction(
  ctx: CloudRequestContext,
  action: string,
  payload: Record<string, any> = {},
): Promise<ApiResponse> {
  const now = ctx.nowUtcMs ?? Date.now();
  const bankCryptoSecret = ctx.bankCryptoSecret ?? process.env.WXTZ_BANK_CRYPTO_KEY;
  try {
    switch (action) {
      // ---------------- AUTH ----------------
      case "auth.login": {
        if (!ctx.app || !ctx.openid) {
          throw new AppError(ERROR_CODES.FORBIDDEN, "Missing MiniProgram context");
        }
        const phoneCode = optionalString(payload.phoneCode, "phoneCode");
        const rawPhone = optionalString(payload.phone, "phone");
        let verifiedPhone: string | undefined;
        if (phoneCode) {
          if (!ctx.ports.identity) {
            throw new AppError(ERROR_CODES.FORBIDDEN, "未配置微信手机号换取通道，无法完成登录");
          }
          try {
            const resolved = await ctx.ports.identity.resolvePhoneByCode({ app: ctx.app, code: phoneCode });
            verifiedPhone = resolved.phone;
          } catch {
            throw new AppError(ERROR_CODES.FORBIDDEN, "微信手机号授权凭证无效或已过期，请重新授权");
          }
        } else if (rawPhone) {
          if (ctx.invocationSource === "mp_client" && ctx.allowPlaintextPhoneLogin !== true) {
            throw new AppError(
              ERROR_CODES.FORBIDDEN,
              "生产登录必须使用微信 getPhoneNumber 授权 code 换取手机号，禁止直接提交明文手机号",
            );
          }
          verifiedPhone = rawPhone;
        }
        const res = await loginOrMergeUser(ctx.db, {
          app: ctx.app,
          openid: ctx.openid,
          phone: verifiedPhone,
          // Never trust client-supplied unionid; only accept server-verified ctx.unionid
          unionid: ctx.unionid,
          nickname: optionalString(payload.nickname, "nickname"),
          allowOpenidRebind: false,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }

      // ---------------- WEAVER (mp-weaver) ----------------
      case "weaver.dashboard": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const [account, funnel, packages, yarnClaims, baseYarns, skeinUnitFen, defaultAddress, incomePkgs] = await Promise.all([
          ctx.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(u._id)),
          ctx.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(u._id)),
          ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
            assignedWeaverId: u._id,
            status: { $in: ["offered", "making", "photo_review", "awaiting_seal", "ready_to_ship"] },
          }),
          ctx.db.findWhere<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, { weaverId: u._id }),
          ctx.db.findWhere<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, { status: "active" }),
          getServerSkeinRedeemUnitFen(ctx.db),
          u.defaultSendAddrId
            ? ctx.db.get<AddressDoc>(COLLECTIONS.ADDRESSES, u.defaultSendAddrId)
            : Promise.resolve(null),
          ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
            assignedWeaverId: u._id,
            status: { $in: ["signed", "settled_ready", "settled_paid"] },
          }),
        ]);
        packages.sort((a, b) => (a.queueSeq ?? 999) - (b.queueSeq ?? 999));
        incomePkgs.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
        const payableBalanceFen = account?.payableBalanceFen ?? ZERO_FEN;
        let pendingConfirmFen = 0;
        const recentEntries = incomePkgs.slice(0, 12).map((p) => {
          const first = p.itemsSnapshot[0];
          const qty = p.itemsSnapshot.reduce((s, it) => s + it.qty, 0);
          const craftFen = p.itemsSnapshot.reduce((s, it) => s + Number(it.craftFeeFen) * it.qty, 0);
          if (p.status === "signed") pendingConfirmFen += craftFen;
          return {
            packageId: p._id,
            title: first?.skuName || first?.skuCode || "手工挂件",
            qty,
            craftFeeFen: craftFen,
            status: p.status,
            signedAt: p.signedAt,
            settleEligibleAt: p.settleEligibleAt,
            updatedAt: p.updatedAt,
          };
        });
        const portfolioApproved =
          funnel?.stage === "apply_entry" && funnel.portfolioAttempts > 0
            ? (
                await ctx.db.get<PhotoReviewDoc>(
                  COLLECTIONS.PHOTO_REVIEWS,
                  funnel.portfolioReviewId ?? `rev_portfolio_${u._id}_${funnel.portfolioAttempts}`,
                )
              )?.status === "approved"
            : false;
        const redeemableSkeins = computeRedeemableSkeins(account?.yarnPoolBalanceFen ?? 0, skeinUnitFen);
        return {
          ok: true,
          data: {
            // Strip server-only bankCardEncrypted / idCardHash before sending to client
            user: sanitizeUserForClient(u),
            defaultAddress: defaultAddress ?? null,
            funnel: funnel
              ? {
                  stage: funnel.stage,
                  portfolioSubmitted: Boolean(funnel.portfolioReviewId || funnel.portfolioAttempts > 0),
                  portfolioApproved,
                  examSampleCode: funnel.examSampleCode,
                  trialSubmitted: Boolean(funnel.trialReviewId),
                  trialAttempts: funnel.trialAttempts,
                  sampleShippingMode: funnel.sampleShippingMode,
                  sampleTrackingNo: funnel.sampleTrackingNo,
                  samplePickupWindow: funnel.samplePickupWindow,
                  samplePickupCode: funnel.samplePickupCode,
                  sampleShippedAt: funnel.sampleShippedAt,
                  sampleWarehouse: DEFAULT_SAMPLE_WAREHOUSE_ADDRESS,
                }
              : null,
            // Never expose internal yarnPoolBalanceFen or depositFen to mp-weaver
            account: {
              payableBalanceFen,
              pendingConfirmFen,
              monthEarnedFen: Number(payableBalanceFen) + pendingConfirmFen,
            },
            incomeEntries: recentEntries,
            starterKit: funnel?.starterKitStatus
              ? {
                  status: funnel.starterKitStatus,
                  trackingNo: funnel.starterKitTrackingNo,
                  carrier: funnel.starterKitCarrier,
                  shippedAt: funnel.starterKitShippedAt,
                  receivedAt: funnel.starterKitReceivedAt,
                }
              : null,
            yarnSummary: {
              redeemableSkeins,
              minShipSkeins: 3,
              savedYarnDraft: u.savedYarnDraft ?? {},
            },
            baseYarns,
            packages,
            yarnClaims,
          },
        };
      }
      case "weaver.saveBankCard": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await bindWeaverBankCard(ctx.db, {
          weaverId: u._id,
          realName: requireString(payload.realName, "realName"),
          bankName: requireString(payload.bankName, "bankName"),
          bankCardNo: requireString(payload.bankCardNo, "bankCardNo"),
          bankCryptoSecret: bankCryptoSecret ?? "",
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.confirmStarterKitReceived": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await confirmStarterKitReceived(ctx.db, {
          userId: u._id,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.saveAddress": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const addr = await upsertUserAddress(ctx.db, {
          ownerUserId: u._id,
          type: "weaver_send",
          payload,
          nowUtcMs: now,
        });
        if (addr.isDefault) {
          await ctx.db.atomicUpdate<UserDoc>(
            COLLECTIONS.USERS,
            u._id,
            () => true,
            (cur) => ({ ...cur, defaultSendAddrId: addr._id, updatedAt: now }),
          );
        }
        return { ok: true, data: addr };
      }
      case "weaver.respondOffer": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const decision = requireString(payload.decision, "decision");
        if (decision !== "accept" && decision !== "reject") {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, "参数 decision 必须为 accept 或 reject");
        }
        const res = await respondDispatchOffer(ctx.db, {
          packageId: requireString(payload.packageId, "packageId"),
          weaverId: u._id,
          action: decision,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.getHeadPattern": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await getHeadPatternForWeaver(ctx.db, {
          packageId: requireString(payload.packageId, "packageId"),
          weaverId: u._id,
          skuCode: optionalString(payload.skuCode, "skuCode"),
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.getPatternSignedUrl": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const head = await getHeadPatternForWeaver(ctx.db, {
          packageId: requireString(payload.packageId, "packageId"),
          weaverId: u._id,
          skuCode: optionalString(payload.skuCode, "skuCode"),
          nowUtcMs: now,
        });
        const signedUrls: Record<string, string> = {};
        for (const pat of head.patterns) {
          for (const part of pat.parts) {
            for (const step of part.steps) {
              if (step.imageFileId) {
                signedUrls[step.imageFileId] =
                  `https://tcb-ephemeral.wxtz.local/${encodeURIComponent(step.imageFileId)}?exp=${head.urlExpiresAt}&wm=${encodeURIComponent(head.watermarkText)}`;
              }
            }
          }
        }
        return {
          ok: true,
          data: {
            ...head,
            signedUrls,
          },
        };
      }
      case "weaver.releaseOrder": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await releaseMakingOrderVoluntarily(ctx.db, {
          packageId: requireString(payload.packageId, "packageId"),
          weaverId: u._id,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.submitFinishedWork": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const packageId = requireString(payload.packageId, "packageId");
        const slotsObj = requirePlainObject(payload.photoSlots, "photoSlots");
        const photoSlots = {
          frontOnScaleCard: requireString(slotsObj.frontOnScaleCard, "photoSlots.frontOnScaleCard"),
          sidePlumpness: requireString(slotsObj.sidePlumpness, "photoSlots.sidePlumpness"),
        };
        const bagStickerCode = optionalString(payload.bagStickerCode, "bagStickerCode");
        const sealedPhotoFileId = optionalString(payload.sealedPhotoFileId, "sealedPhotoFileId");
        const pickupWindow = optionalString(payload.pickupWindow, "pickupWindow");
        const trackingNo = optionalString(payload.selfDropoffTrackingNo, "selfDropoffTrackingNo");
        const imageHashes = optionalStringArray(payload.imageHashes, "imageHashes");
        const mediaIds = [
          photoSlots.frontOnScaleCard,
          photoSlots.sidePlumpness,
          ...(sealedPhotoFileId ? [sealedPhotoFileId] : []),
        ];
        for (const fid of mediaIds) {
          await ctx.ports.contentSec.submitImageCheckAsync({
            app: ctx.app,
            openid: ctx.openid ?? "",
            mediaUrl: fid,
            scene: 2,
          });
        }
        const res = await submitFinishedWork(ctx.db, {
          packageId,
          weaverId: u._id,
          photoSlots,
          imageHashes,
          bagStickerCode,
          sealedPhotoFileId,
          pickupWindow,
          selfDropoffTrackingNo: trackingNo,
          standardSelfShipReimbFen:
            u.shippingMode === "self_dropoff" && trackingNo ? DEFAULT_SELF_SHIP_REIMB_FEN : undefined,
          logisticsPort: ctx.ports.logistics,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.sealAndSubmit": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const packageId = requireString(payload.packageId, "packageId");
        const bagStickerCode = requireString(payload.bagStickerCode, "bagStickerCode");
        const sealedFileId = requireString(payload.sealedPhotoFileId, "sealedPhotoFileId");
        await ctx.ports.contentSec.submitImageCheckAsync({
          app: ctx.app,
          openid: ctx.openid ?? "",
          mediaUrl: sealedFileId,
          scene: 2,
        });
        const trackingNo = optionalString(payload.selfDropoffTrackingNo, "selfDropoffTrackingNo");
        const pickupWindow = optionalString(payload.pickupWindow, "pickupWindow");
        // Standard self-ship subsidy is strictly determined server-side — never trust client Fen!
        const serverReimbFen =
          u.shippingMode === "self_dropoff" && trackingNo ? DEFAULT_SELF_SHIP_REIMB_FEN : undefined;

        const res = await sealAndSubmitShipment(ctx.db, {
          packageId,
          weaverId: u._id,
          bagStickerCode,
          sealedPhotoFileId: sealedFileId,
          pickupWindow,
          selfDropoffTrackingNo: trackingNo,
          standardSelfShipReimbFen: serverReimbFen,
          logisticsPort: ctx.ports.logistics,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.saveYarnDraft": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const skeinRedeemUnitFen = await getServerSkeinRedeemUnitFen(ctx.db);
        const res = await saveWeaverYarnDraft(ctx.db, {
          weaverId: u._id,
          items: Array.isArray(payload.items) ? payload.items : [],
          skeinRedeemUnitFen,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.submitYarnClaim": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const skeinRedeemUnitFen = await getServerSkeinRedeemUnitFen(ctx.db);
        const res = await submitWeeklyYarnClaim(ctx.db, {
          weaverId: u._id,
          sendAddrId: requireString(payload.sendAddrId, "sendAddrId"),
          items: Array.isArray(payload.items) ? payload.items : [],
          shippingFeeFen: DEFAULT_YARN_SHIP_FEE_FEN,
          skeinRedeemUnitFen,
          nowUtcMs: now,
        });
        const accAfter = await ctx.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(u._id));
        const redeemableSkeins = computeRedeemableSkeins(accAfter?.yarnPoolBalanceFen ?? 0, skeinRedeemUnitFen);
        return { ok: true, data: { ...res, redeemableSkeins } };
      }
      case "weaver.cancelYarnClaim": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await cancelWeeklyYarnClaim(ctx.db, {
          claimId: requireString(payload.claimId, "claimId"),
          weaverId: u._id,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.confirmYarnReceived": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await confirmYarnClaimReceived(ctx.db, {
          claimId: requireString(payload.claimId, "claimId"),
          weaverId: u._id,
          confirmPhotoFileId: optionalString(payload.confirmPhotoFileId, "confirmPhotoFileId"),
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.funnelStep1": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const photoIds = optionalStringArray(payload.portfolioPhotoFileIds, "portfolioPhotoFileIds");
        for (const fid of photoIds) {
          await ctx.ports.contentSec.submitImageCheckAsync({
            app: ctx.app,
            openid: ctx.openid ?? "",
            mediaUrl: fid,
            scene: 2,
          });
        }
        const activeRegions = await getServerRecruitRegions(ctx.db);
        const res = await submitFunnelEntryStep1(ctx.db, {
          userId: u._id,
          province: requireString(payload.province, "province"),
          city: requireString(payload.city, "city"),
          activeRecruitRegions: activeRegions,
          ageConfirmed: optionalBoolean(payload.ageConfirmed, "ageConfirmed") ?? true,
          quizCorrectCount: requireInt(payload.quizCorrectCount, "quizCorrectCount"),
          portfolioPhotoFileIds: photoIds,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.unlockExamSample": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await passPortfolioAndUnlockExamSample(ctx.db, {
          userId: u._id,
          requireApprovedPortfolio: true,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.submitTrialPhotos": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const frontPhotoFileId = requireString(payload.frontPhotoFileId, "frontPhotoFileId");
        const sidePhotoFileId = requireString(payload.sidePhotoFileId, "sidePhotoFileId");
        for (const fid of [frontPhotoFileId, sidePhotoFileId]) {
          await ctx.ports.contentSec.submitImageCheckAsync({
            app: ctx.app,
            openid: ctx.openid ?? "",
            mediaUrl: fid,
            scene: 2,
          });
        }
        const res = await submitFunnelTrialPhotos(ctx.db, {
          userId: u._id,
          frontPhotoFileId,
          sidePhotoFileId,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.scheduleSampleShipment": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const modeRaw = requireString(payload.mode, "mode");
        if (modeRaw !== "auto_pickup" && modeRaw !== "self_dropoff") {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, `不支持的寄样方式：${modeRaw}`);
        }
        let senderAddress: AddressDoc | undefined;
        if (modeRaw === "auto_pickup") {
          const hasInlineAddr =
            typeof payload.detail === "string" && payload.detail.trim().length > 0;
          if (hasInlineAddr) {
            senderAddress = await upsertUserAddress(ctx.db, {
              ownerUserId: u._id,
              type: "weaver_send",
              payload: {
                ...payload,
                contactPhone: optionalString(payload.contactPhone, "contactPhone") ?? u.phone,
                isDefault: true,
              },
              nowUtcMs: now,
            });
          } else if (u.defaultSendAddrId) {
            senderAddress = (await ctx.db.get<AddressDoc>(COLLECTIONS.ADDRESSES, u.defaultSendAddrId)) ?? undefined;
          }
          if (!senderAddress) {
            throw new AppError(ERROR_CODES.VALIDATION_ERROR, "预约上门取件须先填写取件家庭住址");
          }
        }
        const res = await scheduleFunnelSampleShipment(ctx.db, ctx.ports.logistics, {
          userId: u._id,
          mode: modeRaw,
          senderAddress,
          receiverAddress: DEFAULT_SAMPLE_WAREHOUSE_ADDRESS,
          pickupWindow: optionalString(payload.pickupWindow, "pickupWindow"),
          trackingNo: optionalString(payload.trackingNo, "trackingNo"),
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.signContract": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await signContractAndApproveWeaver(ctx.db, {
          userId: u._id,
          contractVersion: optionalString(payload.contractVersion, "contractVersion"),
          dailyCapacityMin: optionalPositiveInt(payload.dailyCapacityMin, "dailyCapacityMin"),
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: u._id,
          action: "weaverSignContract",
          targetId: res._id,
          summary: `织女在线签署合作协议 (${res.contractVersion}) 并正式开通接单 ${res.weaverNo}`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.setAcceptingOrders": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await setWeaverOrderAcceptance(ctx.db, {
          weaverId: u._id,
          acceptingOrders: requireBoolean(payload.acceptingOrders, "acceptingOrders"),
          pauseUntil: optionalInt(payload.pauseUntil, "pauseUntil"),
          restDays: payload.restDays !== undefined ? optionalStringArray(payload.restDays, "restDays") : undefined,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.requestExit": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await requestWeaverExit(ctx.db, {
          weaverId: u._id,
          paymentPort: ctx.ports.payment,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.submitTicket": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const photoIds = optionalStringArray(payload.photoFileIds, "photoFileIds");
        const content = requireString(payload.content, "content");
        for (const fid of photoIds) {
          await ctx.ports.contentSec.submitImageCheckAsync({
            app: ctx.app,
            openid: ctx.openid ?? "",
            mediaUrl: fid,
            scene: 2,
          });
        }
        const safeText = await ctx.ports.contentSec.checkTextSafe({
          app: ctx.app,
          openid: ctx.openid ?? "",
          content,
        });
        if (!safeText.pass) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, "反馈内容包含违规敏感信息");
        }
        const res = await submitTicket(ctx.db, {
          userId: u._id,
          role: "weaver",
          type: payload.type ?? "other",
          relatedId: optionalString(payload.relatedId, "relatedId"),
          content,
          photoFileIds: photoIds,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "weaver.myTickets": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await listTickets(ctx.db, { userId: u._id, role: "weaver" });
        return { ok: true, data: res };
      }

      // ---------------- VOLUNTEER (mp-buyer role entry) ----------------
      case "volunteer.getExam": {
        await requireMiniProgramUser(ctx, "mp-buyer");
        return { ok: true, data: { questions: getVolunteerOnboardingExamQuestions() } };
      }
      case "volunteer.passExam": {
        const u = await requireMiniProgramUser(ctx, "mp-buyer");
        const res = await activateFanVolunteerAfterExam(ctx.db, {
          userId: u._id,
          answers: payload.answers,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "volunteer.listPending": {
        const u = await requireMiniProgramUser(ctx, "mp-buyer");
        if (u.roles.includes("weaver")) {
          throw new AppError(ERROR_CODES.FORBIDDEN, "织女角色严禁参与陪审团盲审，防止同行互评");
        }
        const vol = await ctx.db.get<VolunteerDoc>(COLLECTIONS.VOLUNTEERS, volunteerId(u._id));
        if (!vol || vol.status !== "active") {
          return {
            ok: true,
            data: { isActive: false, points: vol?.points ?? 0, pendingReviews: [] },
          };
        }
        const allPending = await ctx.db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "pending" });
        const recentSet = new Set(vol.recentWeaverIds ?? []);
        const eligible: Array<{
          _id: string;
          scene: PhotoReviewDoc["scene"];
          skuCode?: string;
          voteCount: number;
          requiredVotes: number;
          createdAt: number;
        }> = [];
        for (const rev of allPending) {
          if (rev.weaverId === u._id || recentSet.has(rev.weaverId)) continue;
          const voted = await ctx.db.get<VolunteerVoteDoc>(
            COLLECTIONS.VOLUNTEER_VOTES,
            volunteerVoteId(rev._id, u._id),
          );
          if (voted) continue;
          eligible.push({
            _id: rev._id,
            scene: rev.scene,
            skuCode: rev.skuCode,
            voteCount: rev.voteCount,
            requiredVotes: rev.requiredVotes,
            createdAt: rev.createdAt,
          });
        }
        eligible.sort((a, b) => a.createdAt - b.createdAt);
        return {
          ok: true,
          data: {
            isActive: true,
            points: vol.points ?? 0,
            pendingReviews: eligible.slice(0, 20),
          },
        };
      }
      case "volunteer.getCard": {
        const u = await requireMiniProgramUser(ctx, "mp-buyer");
        const card = await getBlindReviewCardForVolunteer(ctx.db, requireString(payload.reviewId, "reviewId"), u._id);
        return { ok: true, data: card };
      }
      case "volunteer.vote": {
        const u = await requireMiniProgramUser(ctx, "mp-buyer");
        const res = await castVolunteerVote(ctx.db, {
          reviewId: requireString(payload.reviewId, "reviewId"),
          volunteerUserId: u._id,
          score: requireInt(payload.score, "score"),
          tags: payload.tags !== undefined ? optionalStringArray(payload.tags, "tags") : undefined,
          dwellMs: requireFiniteNumber(payload.dwellMs, "dwellMs"),
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }

      // ---------------- BUYER (mp-buyer) ----------------
      case "buyer.listCatalog": {
        const [products, stocks] = await Promise.all([
          ctx.db.findWhere<ProductDoc>(COLLECTIONS.PRODUCTS, { isOnSale: true }),
          ctx.db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { availableQty: { $gt: 0 } }),
        ]);
        products.sort((a, b) => a.sortOrder - b.sortOrder);
        const readyStockBySku: Record<string, number> = {};
        for (const s of stocks) {
          readyStockBySku[s.skuCode] = (readyStockBySku[s.skuCode] ?? 0) + s.availableQty;
        }
        return { ok: true, data: { products, readyStockBySku } };
      }
      case "buyer.saveAddress": {
        const u = await requireMiniProgramUser(ctx, "mp-buyer");
        const addr = await upsertUserAddress(ctx.db, {
          ownerUserId: u._id,
          type: "buyer_recv",
          payload,
          nowUtcMs: now,
        });
        return { ok: true, data: addr };
      }
      case "buyer.checkSellability": {
        const u = ctx.openid && ctx.app ? await requireMiniProgramUser(ctx, "mp-buyer").catch(() => null) : null;
        const res = await checkProductSellability(ctx.db, {
          productId: requireString(payload.productId, "productId"),
          buyerUserId: u?._id,
          qty: optionalPositiveInt(payload.qty, "qty") ?? 1,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "buyer.createOrder": {
        const u = await requireMiniProgramUser(ctx, "mp-buyer");
        const serverMchId = await getServerWxPayMchId(ctx.db, ctx.wxpayMchId);
        const res = await createMpBuyerOrder(ctx.db, {
          buyerUserId: u._id,
          productId: requireString(payload.productId, "productId"),
          receiverAddrId: requireString(payload.receiverAddrId, "receiverAddrId"),
          qty: optionalPositiveInt(payload.qty, "qty") ?? 1,
          referrerCreatorId: optionalString(payload.referrerCreatorId, "referrerCreatorId"),
          mchId: serverMchId,
          nowUtcMs: now,
        });
        const prepay = await ctx.ports.payment.createJsapiPrepay({
          mchId: res.payment.mchId,
          outTradeNo: res.payment.outTradeNo,
          buyerOpenid: ctx.openid!,
          amountFen: res.payment.amountFen,
          description: `无限天真手作·${res.order.skuCode}`,
        });
        return { ok: true, data: { ...res, prepay } };
      }
      case "buyer.requestRefund": {
        const u = await requireMiniProgramUser(ctx, "mp-buyer");
        const res = await requestMpBuyerRefund(ctx.db, {
          orderId: requireString(payload.orderId, "orderId"),
          buyerUserId: u._id,
          reason: allowEmptyString(payload.reason, "reason", ""),
          trigger: payload.trigger,
          paymentPort: ctx.ports.payment,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "buyer.subscribeRestock": {
        const u = await requireMiniProgramUser(ctx, "mp-buyer");
        const res = await subscribeProductRestockReminder(ctx.db, {
          userId: u._id,
          productId: requireString(payload.productId, "productId"),
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "buyer.submitTicket": {
        const u = await requireMiniProgramUser(ctx, "mp-buyer");
        const photoIds = optionalStringArray(payload.photoFileIds, "photoFileIds");
        const content = requireString(payload.content, "content");
        for (const fid of photoIds) {
          await ctx.ports.contentSec.submitImageCheckAsync({
            app: ctx.app,
            openid: ctx.openid ?? "",
            mediaUrl: fid,
            scene: 2,
          });
        }
        const safeText = await ctx.ports.contentSec.checkTextSafe({
          app: ctx.app,
          openid: ctx.openid ?? "",
          content,
        });
        if (!safeText.pass) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, "反馈内容包含违规敏感信息");
        }
        const res = await submitTicket(ctx.db, {
          userId: u._id,
          role: "buyer",
          type: payload.type ?? "after_sale",
          relatedId: optionalString(payload.relatedId, "relatedId"),
          content,
          photoFileIds: photoIds,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "buyer.myTickets": {
        const u = await requireMiniProgramUser(ctx, "mp-buyer");
        const res = await listTickets(ctx.db, { userId: u._id, role: "buyer" });
        return { ok: true, data: res };
      }

      // ---------------- ADMIN (Web Console, JWT Protected) ----------------
      case "admin.liveSafeStockPlan": {
        verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const [styles, liveWeavers, activePkgs, stocks, enrollments] = await Promise.all([
          ctx.db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: "active" }),
          ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, {
            pool: "live",
            funnelStage: "approved",
            acceptingOrders: true,
          }),
          ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
            status: { $in: ["confirming", "waiting_dispatch", "offered", "making", "photo_review"] },
          }),
          ctx.db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { availableQty: { $gt: 0 } }),
          ctx.db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { status: "certified" }),
        ]);

        const certifiedByWeaver = new Map<string, string[]>();
        for (const e of enrollments) {
          const list = certifiedByWeaver.get(e.weaverId) ?? [];
          list.push(e.skuCode);
          certifiedByWeaver.set(e.weaverId, list);
        }

        const backlogMap = new Map<string, number>();
        const stalledWeavers = new Set<string>();
        for (const p of activePkgs) {
          if (p.assignedWeaverId) {
            if (!p.isReadyStockReuse) {
              backlogMap.set(p.assignedWeaverId, (backlogMap.get(p.assignedWeaverId) ?? 0) + p.totalMin);
            }
            if (p.status === "making" && p.queueSeq === 1 && p.stallPromptedAt) {
              stalledWeavers.add(p.assignedWeaverId);
            }
          }
        }

        const stockBySku = new Map<string, number>();
        for (const s of stocks) {
          stockBySku.set(s.skuCode, (stockBySku.get(s.skuCode) ?? 0) + s.availableQty);
        }

        const weights: Record<string, number> = payload.shareWeights ?? {};
        const plan = computeSafeLiveStockPlan(
          liveWeavers.map((w) => ({
            userId: w._id,
            acceptingOrders: w.acceptingOrders,
            pauseUntil: w.pauseUntil,
            restDays: w.restDays ?? [],
            dailyCapacityMin: w.dailyCapacityMin,
            speedFactor: w.speedFactor,
            backlogMin: backlogMap.get(w._id) ?? 0,
            isStalledHead: stalledWeavers.has(w._id),
            certifiedStyleCodes: certifiedByWeaver.get(w._id) ?? [],
          })),
          styles.map((st) => ({
            style: {
              skuCode: st._id,
              standardMin: st.standardMin,
              requiresEnrollment: st.requiresEnrollment,
            },
            shareWeight: weights[st._id] ?? Math.floor(100 / Math.max(1, styles.length)),
            availableReadyStock: stockBySku.get(st._id) ?? 0,
          })),
          { nowUtcMs: now, horizonDays: optionalPositiveInt(payload.horizonDays, "horizonDays") ?? 5 },
        );
        return { ok: true, data: plan };
      }
      case "admin.previewDouyinCsv": {
        verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await previewDouyinImport(ctx.db, {
          orderRows: Array.isArray(payload.orderRows) ? payload.orderRows : [],
          refundRows: Array.isArray(payload.refundRows) ? payload.refundRows : undefined,
          confirmZeroRefundsToday: optionalBoolean(payload.confirmZeroRefundsToday, "confirmZeroRefundsToday") ?? false,
        });
        return { ok: true, data: res };
      }
      case "admin.commitDouyinCsv": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await commitDouyinImport(ctx.db, {
          orderRows: Array.isArray(payload.orderRows) ? payload.orderRows : [],
          refundRows: Array.isArray(payload.refundRows) ? payload.refundRows : undefined,
          confirmZeroRefundsToday: optionalBoolean(payload.confirmZeroRefundsToday, "confirmZeroRefundsToday") ?? false,
          dispatchableAtMs: optionalInt(payload.dispatchableAtMs, "dispatchableAtMs") ?? now,
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "commitDouyinCsv",
          summary: `导入抖店新包裹 ${res.createdPackages}，合并 ${res.mergedOrders}，拦退单 ${res.cancelledPreMake}`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.exportSupplierYarnCsv": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await exportSupplierCsvAndMarkDispatched(ctx.db, {
          weekKey: requireString(payload.weekKey, "weekKey"),
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "exportSupplierYarnCsv",
          targetId: res.exportBatchId,
          summary: `导出江浙沪主供应商线材单 ${res.exportedClaimCount} 笔并标为 dispatched`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.exportBankPayoutCsv": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await createSettlementBatchAndExportBankCsv(ctx.db, now, bankCryptoSecret);
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "exportBankPayoutCsv",
          targetId: res.batchId,
          summary: `生成14天网银批量结款单 ${res.payeeCount} 人，总额 ${res.totalAmountFen} 分`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.confirmBankPayoutPaid": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const batchId = requireString(payload.batchId, "batchId");
        const res = await confirmSettlementBatchPaid(ctx.db, batchId, now);
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "confirmBankPayoutPaid",
          targetId: batchId,
          summary: `确认结款批次汇出完成：${res.paidPayees} 人 / ${res.settledPackages} 包`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.resolveRefund": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const refundIdArg = requireString(payload.refundId, "refundId");
        const approve = requireBoolean(payload.approve, "approve");
        const res = await resolvePendingRefundByAdmin(ctx.db, {
          refundId: refundIdArg,
          adminUserId: adm.sub,
          approve,
          paymentPort: ctx.ports.payment,
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "resolveRefund",
          targetId: res._id,
          summary: `${approve ? "同意" : "驳回"}退款单 ${res._id} (${res.trigger}) -> ${res.status}`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.recordDouyinReturnAtStation": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await recordDouyinReturnAtStation(ctx.db, {
          packageId: requireString(payload.packageId, "packageId"),
          adminUserId: adm.sub,
          advanceRatioBp: optionalInt(payload.advanceRatioBp, "advanceRatioBp"),
          advanceFen: optionalPositiveInt(payload.advanceFen, "advanceFen"),
          reason: optionalString(payload.reason, "reason"),
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "recordDouyinReturnAtStation",
          targetId: res.refund._id,
          summary: `抖店7天退回平台站点 ${res.refund.packageId}，先付织女 ${res.advanceFen} 分，待重售尾款 ${res.remainingBalanceFen} 分`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.completeReturnStationResale": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await completeReturnStationResale(ctx.db, {
          refundId: requireString(payload.refundId, "refundId"),
          adminUserId: adm.sub,
          resaleOrderId: requireString(payload.resaleOrderId, "resaleOrderId"),
          resalePriceFen: optionalInt(payload.resalePriceFen, "resalePriceFen"),
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "completeReturnStationResale",
          targetId: res.refund._id,
          summary: `退货站点重售 (${res.refund.resaleOrderId})，补付织女尾款 ${res.paidBalanceFen} 分`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.recordPackageLogisticsLoss": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await recordPackageLogisticsLoss(ctx.db, {
          packageId: requireString(payload.packageId, "packageId"),
          adminUserId: adm.sub,
          buyerRefundFen: optionalInt(payload.buyerRefundFen, "buyerRefundFen"),
          reason: optionalString(payload.reason, "reason"),
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "recordPackageLogisticsLoss",
          targetId: res._id,
          summary: `包裹 ${res.packageId} 快递丢件先结织女全额工价，立项快递理赔`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.recordCourierClaimRecovery": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await recordCourierClaimRecovery(ctx.db, {
          refundId: requireString(payload.refundId, "refundId"),
          adminUserId: adm.sub,
          claimedFen: optionalPositiveInt(payload.claimedFen, "claimedFen"),
          claimRefNo: optionalString(payload.claimRefNo, "claimRefNo"),
          writeOff: optionalBoolean(payload.writeOff, "writeOff"),
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "recordCourierClaimRecovery",
          targetId: res._id,
          summary: `快递丢件理赔结案 ${res._id} -> ${res.courierClaimStatus} (${res.courierClaimedFen ?? 0} 分)`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.shipStarterKit": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await shipStarterKitToWeaver(ctx.db, {
          userId: requireString(payload.userId, "userId"),
          trackingNo: requireString(payload.trackingNo, "trackingNo"),
          carrier: optionalString(payload.carrier, "carrier"),
          costFen: optionalInt(payload.costFen, "costFen"),
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "shipStarterKit",
          targetId: res._id,
          summary: `寄发平台自备开工套装给 ${res.userId}，单号 ${res.starterKitTrackingNo}`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.funnelPassPortfolio": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const fId = recruitFunnelId(requireString(payload.userId, "userId"));
        const reviews = await ctx.db.findWhere<PhotoReviewDoc>(
          COLLECTIONS.PHOTO_REVIEWS,
          { scene: "funnel_portfolio", targetId: fId },
          (r) => r.status !== "approved",
        );
        for (const rev of reviews) {
          if (rev.status === "pending" || rev.status === "needs_admin") {
            await transitionStatus(
              ctx.db,
              COLLECTIONS.PHOTO_REVIEWS,
              rev._id,
              PHOTO_REVIEW_STATUS_SPEC,
              rev.status,
              "approved",
              rev.version,
              () => ({ finalDecisionBy: adm.sub, decidedAt: now }),
              now,
            );
          }
        }
        return { ok: true, data: { approvedCount: reviews.length } };
      }
      case "admin.funnelApproveContract": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await signContractAndApproveWeaver(ctx.db, {
          userId: requireString(payload.userId, "userId"),
          weaverNo: optionalString(payload.weaverNo, "weaverNo"),
          contractVersion: optionalString(payload.contractVersion, "contractVersion"),
          dailyCapacityMin: optionalPositiveInt(payload.dailyCapacityMin, "dailyCapacityMin") ?? 240,
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "funnelApproveContract",
          targetId: res._id,
          summary: `确认实物考级终验与合作协议签署 (${res.contractVersion})，正式开通织女 ${res.weaverNo}`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.promoteWeaverPool": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const userId = requireString(payload.userId, "userId");
        const poolRaw = requireString(payload.pool, "pool");
        if (poolRaw !== "live" && poolRaw !== "mp") {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, "参数 pool 必须为 live 或 mp");
        }
        const pool = poolRaw;
        const upd = await ctx.db.atomicUpdate<UserDoc>(
          COLLECTIONS.USERS,
          userId,
          (u) => u.funnelStage === "approved",
          (u) => ({ ...u, pool, updatedAt: now }),
        );
        if (!upd.updated || !upd.doc) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, "织女尚未通过准入漏斗，不可切换排产池");
        }
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "promoteWeaverPool",
          targetId: upd.doc._id,
          summary: `切换织女 ${upd.doc.weaverNo ?? upd.doc._id} 至 ${pool} 排产池`,
          nowUtcMs: now,
        });
        return { ok: true, data: upd.doc };
      }
      case "admin.funnelSampleInspect": {
        verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await recordPhysicalSampleInspection(ctx.db, {
          userId: requireString(payload.userId, "userId"),
          trackingNo: requireString(payload.trackingNo, "trackingNo"),
          passed: requireBoolean(payload.passed, "passed"),
          shippingModeConfirmed: payload.shippingModeConfirmed,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.funnelReleaseWaitCapacity": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await releaseWaitCapacityToContract(ctx.db, {
          userId: requireString(payload.userId, "userId"),
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "funnelReleaseWaitCapacity",
          targetId: res._id,
          summary: `放行供需等候池织女 ${res.userId} 进入待签约阶段`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.funnelPassTrialPhotos": {
        verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await passTrialPhotosToSampleInspect(ctx.db, requireString(payload.userId, "userId"), now);
        return { ok: true, data: res };
      }
      case "admin.arbitratePhotoReview": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const reviewId = requireString(payload.reviewId, "reviewId");
        const res = await adminArbitratePhotoReview(ctx.db, {
          reviewId,
          adminUserId: adm.sub,
          approve: requireBoolean(payload.approve, "approve"),
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "arbitratePhotoReview",
          targetId: reviewId,
          summary: `10秒仲裁审照单 ${reviewId} -> ${res.reviewStatus}`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.importDouyinLogistics": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await importDouyinLogisticsCsv(ctx.db, {
          rows: payload.rows ?? [],
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "importDouyinLogistics",
          summary: `回导抖店ERP物流运单：发货更新 ${res.shippedUpdated} 单，签收更新 ${res.signedUpdated} 单`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.upsertYarn": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await upsertYarnCatalogItem(ctx.db, payload as YarnCatalogDoc);
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "upsertYarn",
          targetId: res._id,
          summary: `维护线材/辅料目录 ${res._id} (${res.name})`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.upsertPatternModule": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await upsertPatternModule(ctx.db, payload as any, now);
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "upsertPatternModule",
          targetId: res._id,
          summary: `维护可拼装图解部件 ${res._id} (${res.name})`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.upsertPattern": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await upsertPattern(ctx.db, payload as any, now);
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "upsertPattern",
          targetId: res._id,
          summary: `维护歌词式图解 ${res._id} (款号 ${res.skuCode})`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.upsertStyle": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await upsertStyleWithBom(ctx.db, payload as any);
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "upsertStyle",
          targetId: res._id,
          summary: `维护款式与克重BOM ${res._id} (材料费 ${res.materialCostFen} 分 / 计提 ${res.yarnPoolAccrualFen} 分)`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.upsertProduct": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await upsertProduct(ctx.db, payload as any, now);
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "upsertProduct",
          targetId: res._id,
          summary: `维护上架商品 ${res._id} (${res.title})`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.generateBagStickers": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const weaverId = requireString(payload.weaverId, "weaverId");
        const batchId = requireString(payload.batchId, "batchId");
        const codes = optionalStringArray(payload.codes, "codes");
        const res = await generateBagStickerBatch(ctx.db, {
          weaverId,
          batchId,
          codes,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "generateBagStickers",
          targetId: batchId,
          summary: `为织女 ${weaverId} 生成封袋贴纸批次 ${batchId} (${res.createdCount} 张)`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.setConfig": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const key = requireString(payload.key, "key");
        const value = requirePlainObject(payload.value, "value");
        const res = await upsertSystemConfig(ctx.db, key, value, adm.sub, now);
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "setConfig",
          targetId: res._id,
          summary: `更新系统动态配置项 ${res._id}`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.getConfig": {
        verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await getSystemConfig(ctx.db, requireString(payload.key, "key"));
        return { ok: true, data: res };
      }
      case "admin.reassignManualHold": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const targetWeaverId = optionalString(payload.targetWeaverId, "targetWeaverId");
        const res = await reassignManualHoldPackage(ctx.db, {
          packageId: requireString(payload.packageId, "packageId"),
          targetWeaverId,
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "reassignManualHold",
          targetId: res.package._id,
          summary: targetWeaverId
            ? `异常包裹 ${res.package._id} 定向改派给织女 ${targetWeaverId}`
            : `异常包裹 ${res.package._id} 重置回公共派单池`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.listTickets": {
        verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await listTickets(ctx.db, {
          status: payload.status,
          userId: optionalString(payload.userId, "userId"),
          role: payload.role,
        });
        return { ok: true, data: res };
      }
      case "admin.resolveTicket": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await replyAndResolveTicket(ctx.db, {
          ticketId: requireString(payload.ticketId, "ticketId"),
          handlerId: adm.sub,
          reply: allowEmptyString(payload.reply, "reply", ""),
          nextStatus: payload.nextStatus,
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "resolveTicket",
          targetId: res._id,
          summary: `处理工单 ${res._id} -> ${res.status}`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.overview": {
        verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const [
          readyPkgs,
          holdPkgs,
          escalatedReviews,
          funnelCandidates,
          approvedFunnels,
          pendingRefunds,
          returnStationItems,
          pendingCourierClaims,
          openTickets,
          currentMonthSalesFen,
        ] = await Promise.all([
          ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "ready_to_ship" }),
          ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "manual_hold" }),
          ctx.db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "needs_admin" }),
          ctx.db.findWhere<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, {
            stage: { $in: ["apply_entry", "trial_make", "sample_inspect", "wait_capacity", "pending_contract"] },
          }),
          ctx.db.findWhere<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, { stage: "approved" }),
          ctx.db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { status: { $in: ["pending_review", "failed"] } }),
          ctx.db.findWhere<RefundDoc>(
            COLLECTIONS.REFUNDS,
            { status: "succeeded" },
            (r) => r.returnStationStatus === "received_at_station",
          ),
          ctx.db.findWhere<RefundDoc>(
            COLLECTIONS.REFUNDS,
            { status: "succeeded" },
            (r) => r.courierClaimStatus === "pending",
          ),
          ctx.db.findWhere<TicketDoc>(COLLECTIONS.TICKETS, { status: { $in: ["open", "processing"] } }),
          computeCurrentMonthSalesFen(ctx.db, now),
        ]);
        const pendingStarterKits = approvedFunnels.filter((f) => f.starterKitStatus === "pending_pack");
        return {
          ok: true,
          data: {
            readyToShipCount: readyPkgs.length,
            readyPackages: readyPkgs,
            manualHoldPackages: holdPkgs,
            escalatedReviews,
            funnelCandidates,
            pendingStarterKits,
            pendingRefunds,
            returnStationItems,
            pendingCourierClaims,
            openTicketsCount: openTickets.length,
            currentMonthSalesFen,
          },
        };
      }

      // ---------------- WEBHOOKS ----------------
      case "webhook.wxpay": {
        assertNotMiniProgramClient(ctx);
        const isTrustedInternal = ctx.invocationSource === "internal";
        const mustVerify =
          !isTrustedInternal ||
          Boolean(ctx.webhookSecrets?.wxpayPlatformPublicKeyPem) ||
          Boolean(ctx.webhookSecrets?.wxpayApiV3Key) ||
          payload.rawBody !== undefined ||
          payload.headers !== undefined;

        let orderId: string;
        let wxTransactionId: string;
        if (mustVerify) {
          const pubPem = ctx.webhookSecrets?.wxpayPlatformPublicKeyPem ?? "";
          const apiV3Key = ctx.webhookSecrets?.wxpayApiV3Key ?? "";
          if (!pubPem || !apiV3Key) {
            throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调验签密钥未配置，拒绝未验签请求");
          }
          const decrypted = verifyAndDecryptWxPayV3Notification({
            headers: (payload.headers as Record<string, string | undefined>) ?? {},
            rawBody: typeof payload.rawBody === "string" ? payload.rawBody : "",
            platformPublicKeyPem: pubPem,
            apiV3Key,
            nowUtcMs: now,
          });
          if (decrypted.trade_state && decrypted.trade_state !== "SUCCESS") {
            return { ok: true, data: { ignoredTradeState: decrypted.trade_state } };
          }
          orderId = decrypted.out_trade_no.replace(/^WXTZ_/, "");
          wxTransactionId = decrypted.transaction_id;
        } else {
          orderId = requireString(payload.orderId, "orderId");
          wxTransactionId = requireString(payload.wxTransactionId, "wxTransactionId");
        }

        const res = await handleWxPaySuccessWebhook(ctx.db, {
          orderId,
          wxTransactionId,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "webhook.kuaidi100": {
        assertNotMiniProgramClient(ctx);
        const isTrustedInternal = ctx.invocationSource === "internal";
        const mustVerify =
          !isTrustedInternal ||
          Boolean(ctx.webhookSecrets?.kuaidi100Salt) ||
          payload.sign !== undefined ||
          payload.paramRaw !== undefined;

        let effectivePayload: Record<string, unknown>;
        if (mustVerify) {
          const salt = ctx.webhookSecrets?.kuaidi100Salt ?? "";
          if (!salt) {
            throw new AppError(ERROR_CODES.FORBIDDEN, "快递100回调验签盐值未配置，拒绝未验签请求");
          }
          const paramRaw =
            typeof payload.paramRaw === "string"
              ? payload.paramRaw
              : typeof payload.param === "string"
                ? payload.param
                : "";
          verifyKuaidi100Signature({
            paramRaw,
            sign: typeof payload.sign === "string" ? payload.sign : "",
            salt,
          });
          try {
            const parsed = JSON.parse(paramRaw) as unknown;
            // STRICT: NEVER merge unverified top-level payload fields into the signed body!
            effectivePayload = requirePlainObject(parsed, "param");
          } catch (err) {
            if (err instanceof AppError) throw err;
            throw new AppError(ERROR_CODES.FORBIDDEN, "快递100回调报文 param 非法 JSON");
          }
        } else {
          effectivePayload = payload;
        }

        const normalized = normalizeKuaidi100WebhookPayload(effectivePayload);
        const res = await handleKuaidi100Webhook(ctx.db, {
          packageId: normalized.packageId,
          taskId: normalized.taskId,
          orderId: normalized.orderId,
          state: normalized.state,
          trackingNo: normalized.trackingNo,
          carrierCode: normalized.carrierCode,
          shippingCostFen: normalized.shippingCostFen,
          logisticsPort: ctx.ports.logistics,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }

      // ---------------- CRON ----------------
      case "cron.dispatchTick": {
        assertCronCaller(ctx, now);
        const res = await dispatchPoolTick(ctx.db, { nowUtcMs: now });
        return { ok: true, data: res };
      }
      case "cron.fiveMinuteWatchdog": {
        assertCronCaller(ctx, now);
        const [offers, stock, sla, smsReminders, pickupRetries] = await Promise.all([
          sweepOffersAndStalledPackages(ctx.db, now),
          releaseExpiredReservations(ctx.db, now),
          sweepPhotoReviewSla(ctx.db, now),
          sweepOfferPreExpirySmsReminders(ctx.db, ctx.ports.notify, now),
          sweepUnscheduledMpPickups(ctx.db, ctx.ports.logistics, now),
        ]);
        return { ok: true, data: { offers, stock, sla, smsReminders, pickupRetries } };
      }
      case "cron.dailySettleAndReconcile": {
        assertCronCaller(ctx, now);
        const settle = await sweepSettleEligiblePackages(ctx.db, now);
        const weavers = await ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver" });
        const mismatches: string[] = [];
        for (const w of weavers) {
          const r = await reconcileWeaverAccount(ctx.db, w._id);
          if (!r.ok) mismatches.push(w._id);
        }
        return { ok: true, data: { ...settle, reconciledWeavers: weavers.length, mismatches } };
      }
      case "cron.dailyDueAndStockAlert": {
        assertCronCaller(ctx, now);
        const res = await runDailyDueAndStockAlerts(ctx.db, now);
        return { ok: true, data: res };
      }
      case "cron.weeklyGovernance": {
        assertCronCaller(ctx, now);
        const res = await runWeeklyGovernance(ctx.db, now);
        return { ok: true, data: res };
      }

      default:
        throw new AppError(ERROR_CODES.NOT_FOUND, `Unknown cloud action: ${action}`);
    }
  } catch (err: unknown) {
    if (err instanceof AppError) {
      return { ok: false, code: err.code, message: err.message, details: err.details };
    }
    const msg = err instanceof Error ? err.message : "Internal server error";
    return { ok: false, code: "INTERNAL_ERROR", message: msg };
  }
}

export type { ProductDoc };
