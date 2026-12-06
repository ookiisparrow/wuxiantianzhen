import crypto from "node:crypto";
import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  HOUR_MS,
  PHOTO_REVIEW_STATUS_SPEC,
  ZERO_FEN,
  asFen,
  computeSafeLiveStockPlan,
  formatDoudianAddressAlias,
  isDoudianDispatchEligibleWeaver,
  type AddressDoc,
  type DoudianAddrSyncState,
  type Fen,
  type OrderPackageDoc,
  type PaymentDoc,
  type PhotoReviewDoc,
  type ProductDoc,
  type RecruitFunnelDoc,
  type RefundDoc,
  type RegionCode,
  type ReviewerAccountDoc,
  type ReviewVerdict,
  type ShipmentDoc,
  type StyleDoc,
  type StyleEnrollmentDoc,
  type SystemConfigDoc,
  type TicketDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
  type YarnCatalogDoc,
  type YarnClaimDoc,
} from "@wxtz/shared";
import { loginOrMergeUser, type MiniProgramApp } from "../kit/auth.ts";
import { sanitizeReviewerForClient, sanitizeUserForClient } from "../kit/crypto.ts";
import type { DbAdapter } from "../kit/db.ts";
import { newAddressId, paymentId, recruitFunnelId, shipmentId, weaverAccountId } from "../kit/ids.ts";
import { reconcileAllWeaverAccounts } from "../kit/ledger.ts";
import { releaseExpiredReservations } from "../kit/stockLock.ts";
import { transitionStatus } from "../kit/transition.ts";
import {
  type ExternalPorts,
  type WxPayWebhookVerifierKey,
  normalizeKuaidi100WebhookPayload,
  verifyAndDecryptWxPayV3NotificationWithKeys,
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
import {
  buildDoudianDispatchQueue,
  commitDouyinImport,
  importDouyinLogisticsCsv,
  lookupDoudianOrderFulfillmentCard,
  previewDouyinImport,
  reconcileDouyinShippingBills,
} from "../services/douyinCsv.ts";
import {
  adminArbitratePhotoReview,
  authenticateReviewerAccount,
  getBlindReviewCardForReviewer,
  handleKuaidi100Webhook,
  listPendingReviewsForReviewer,
  listReviewerHistory,
  sealAndSubmitShipment,
  submitFinishedWork,
  submitReviewerDecision,
  sweepPendingWeChatShippingUploads,
  sweepPhotoReviewSla,
  sweepSettleEligiblePackages,
  sweepUnscheduledMpPickups,
  upsertReviewerAccount,
  weaverReportTrackingNo,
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
import {
  recordAdminAudit,
  signAdminJwt,
  signReviewerJwt,
  verifyAdminJwt,
  verifyReviewerJwt,
  type ReviewerTokenPayload,
} from "./adminJwt.ts";
import {
  allowEmptyString,
  optionalBoolean,
  optionalEnum,
  optionalFiniteNumber,
  optionalInt,
  optionalPositiveInt,
  optionalString,
  optionalStringArray,
  requireBoolean,
  requireEnum,
  requireFiniteNumber,
  requireInt,
  requirePlainObject,
  requirePositiveInt,
  requireString,
} from "./parse.ts";

export interface WebhookSecretsConfig {
  wxpayPlatformPublicKeyPem?: string;
  wxpayApiV3Key?: string;
  wxpayLegacyKeys?: readonly WxPayWebhookVerifierKey[];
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
  adminPasscode?: string;
  bankCryptoSecret?: string;
  adminToken?: string;
  reviewerToken?: string;
  webhookSecrets?: WebhookSecretsConfig;
  wxpayMchId?: string;
  legalEntityId?: string;
  resolveMediaUrl?: (fileId: string) => Promise<string>;
  resolveMediaUrls?: (fileIds: readonly string[]) => Promise<Record<string, string>>;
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
  const found = await ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { [field]: ctx.openid }, undefined, { limit: 1 });
  if (!found[0]) {
    throw new AppError(ERROR_CODES.PHONE_REQUIRED, "请先完成手机号绑定登录");
  }
  return found[0];
}

async function requireReviewerSession(
  ctx: CloudRequestContext,
  payload: Record<string, unknown>,
  nowUtcMs: number,
): Promise<{ reviewerId: string; claims: ReviewerTokenPayload; callerWeaverUserId?: string }> {
  if (ctx.app !== "mp-weaver") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "审核工作台仅支持在织女端小程序进入");
  }
  const token = ctx.reviewerToken ?? optionalString(payload.reviewerToken, "reviewerToken");
  const claims = verifyReviewerJwt(token, ctx.adminJwtSecret, nowUtcMs);
  const callerWeaverUserId = ctx.openid
    ? (await ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { weaverOpenid: ctx.openid }, undefined, { limit: 1 }))[0]?._id
    : undefined;
  return { reviewerId: claims.sub, claims, callerWeaverUserId };
}

const MAX_UGC_IMAGES_PER_REQUEST = 9;

async function resolveMediaUrlBatch(
  ctx: CloudRequestContext,
  fileIds: readonly string[],
): Promise<Record<string, string>> {
  const uniqueIds = Array.from(new Set(fileIds.filter(Boolean)));
  if (uniqueIds.length === 0) return {};
  if (ctx.resolveMediaUrls) {
    return ctx.resolveMediaUrls(uniqueIds);
  }
  const out: Record<string, string> = {};
  if (ctx.resolveMediaUrl) {
    const resolved = await Promise.all(
      uniqueIds.map(async (fid) => [fid, fid.startsWith("cloud://") ? await ctx.resolveMediaUrl!(fid) : fid] as const),
    );
    for (const [fid, url] of resolved) out[fid] = url;
    return out;
  }
  for (const fid of uniqueIds) out[fid] = fid;
  return out;
}

async function submitImageChecksBatch(
  ctx: CloudRequestContext,
  fileIds: readonly string[],
  scene: 1 | 2 | 3 | 4 = 2,
  maxCount: number = MAX_UGC_IMAGES_PER_REQUEST,
): Promise<void> {
  if (fileIds.length === 0) return;
  if (fileIds.length > maxCount) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `单次最多上传 ${maxCount} 张图片`);
  }
  const urlMap = await resolveMediaUrlBatch(ctx, fileIds);
  await Promise.all(
    fileIds.map((fid) =>
      ctx.ports.contentSec.submitImageCheckAsync({
        app: ctx.app,
        openid: ctx.openid ?? "",
        mediaUrl: urlMap[fid] ?? fid,
        scene,
      }),
    ),
  );
}

function constantTimePasscodeMatch(input: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(input, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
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

async function getServerLegalEntityId(db: DbAdapter, envEntityId?: string): Promise<string | undefined> {
  const cfg = await db.get<SystemConfigDoc>(COLLECTIONS.SYSTEM_CONFIG, "finance");
  const raw = cfg?.legalEntityId ?? (cfg?.value as Record<string, unknown> | undefined)?.legalEntityId;
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  if (typeof envEntityId === "string" && envEntityId.trim().length > 0) return envEntityId.trim();
  return undefined;
}

async function getServerAuthMigrationFlags(db: DbAdapter): Promise<{
  allowOpenidRebind: boolean;
  allowUnionidRebind: boolean;
}> {
  const cfg = await db.get<SystemConfigDoc>(COLLECTIONS.SYSTEM_CONFIG, "authMigration");
  const val = (cfg?.value as Record<string, unknown> | undefined) ?? undefined;
  const allowOpenidRebind = (cfg?.allowOpenidRebind ?? val?.allowOpenidRebind) === true;
  const allowUnionidRebind = (cfg?.allowUnionidRebind ?? val?.allowUnionidRebind) === true;
  return { allowOpenidRebind, allowUnionidRebind };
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
  const addrId = optionalString(params.payload.addressId, "addressId", 80) ?? newAddressId();
  const existing = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, addrId);
  if (existing && existing.ownerUserId !== params.ownerUserId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "无权修改他人地址");
  }
  if (existing && existing.type !== params.type) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "无权跨类型覆盖地址");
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
 * (`auth.*`, `weaver.*`, `reviewer.*`, `buyer.*`, `admin.*`, `webhook.*`, `cron.*`).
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
        let phoneVerifiedByWeChat = false;
        if (phoneCode) {
          if (!ctx.ports.identity) {
            throw new AppError(ERROR_CODES.FORBIDDEN, "未配置微信手机号换取通道，无法完成登录");
          }
          try {
            const resolved = await ctx.ports.identity.resolvePhoneByCode({ app: ctx.app, code: phoneCode });
            verifiedPhone = resolved.phone;
            phoneVerifiedByWeChat = true;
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
        const migrationFlags = await getServerAuthMigrationFlags(ctx.db);
        const trustedForRebind = phoneVerifiedByWeChat || ctx.invocationSource !== "mp_client";
        const res = await loginOrMergeUser(ctx.db, {
          app: ctx.app,
          openid: ctx.openid,
          phone: verifiedPhone,
          // Never trust client-supplied unionid; only accept server-verified ctx.unionid
          unionid: ctx.unionid,
          nickname: optionalString(payload.nickname, "nickname"),
          allowOpenidRebind: trustedForRebind && migrationFlags.allowOpenidRebind,
          allowUnionidRebind: trustedForRebind && migrationFlags.allowUnionidRebind,
          nowUtcMs: now,
        });
        return {
          ok: true,
          data: {
            ...res,
            user: sanitizeUserForClient(res.user),
          },
        };
      }

      // ---------------- WEAVER (mp-weaver) ----------------
      case "weaver.dashboard": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const [account, funnel, packages, yarnClaims, baseYarns, skeinUnitFen, defaultAddress, signedPkgs, recentIncomePkgs] =
          await Promise.all([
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
              status: "signed",
            }),
            ctx.db.findWhere<OrderPackageDoc>(
              COLLECTIONS.ORDER_PACKAGES,
              {
                assignedWeaverId: u._id,
                status: { $in: ["signed", "settled_ready", "settled"] },
              },
              undefined,
              { orderBy: { field: "updatedAt", direction: "desc" }, limit: 12 },
            ),
          ]);
        packages.sort((a, b) => (a.queueSeq ?? 999) - (b.queueSeq ?? 999));
        const readyPkgs = packages.filter((p) => p.status === "ready_to_ship");
        const readyShipments =
          readyPkgs.length > 0
            ? await Promise.all(
                readyPkgs.map((p) => ctx.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(p._id))),
              )
            : [];
        const shipByPkgId = new Map<string, ShipmentDoc>();
        for (const s of readyShipments) {
          if (s) shipByPkgId.set(s.packageId, s);
        }
        const packagesForClient = packages.map((p) => {
          const s = shipByPkgId.get(p._id);
          if (!s) return p;
          return {
            ...p,
            shipmentPreview: {
              status: s.status,
              ...(s.trackingNo ? { trackingNo: s.trackingNo } : {}),
              ...(s.carrierCode ? { carrierCode: s.carrierCode } : {}),
              ...(s.labelVerifiedAt ? { labelVerifiedAt: s.labelVerifiedAt } : {}),
            },
          };
        });
        const payableBalanceFen = account?.payableBalanceFen ?? ZERO_FEN;
        let pendingConfirmFen = 0;
        for (const p of signedPkgs) {
          for (const it of p.itemsSnapshot) {
            pendingConfirmFen += Number(it.craftFeeFen) * it.qty;
          }
        }
        const recentEntries = recentIncomePkgs.map((p) => {
          const first = p.itemsSnapshot[0];
          const qty = p.itemsSnapshot.reduce((s, it) => s + it.qty, 0);
          const craftFen = p.itemsSnapshot.reduce((s, it) => s + Number(it.craftFeeFen) * it.qty, 0);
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
        const [portfolioRev, trialRev] = await Promise.all([
          funnel?.stage === "apply_entry" && funnel.portfolioAttempts > 0
            ? ctx.db.get<PhotoReviewDoc>(
                COLLECTIONS.PHOTO_REVIEWS,
                funnel.portfolioReviewId ?? `rev_portfolio_${u._id}_${funnel.portfolioAttempts}`,
              )
            : Promise.resolve(null),
          funnel?.trialReviewId
            ? ctx.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, funnel.trialReviewId)
            : Promise.resolve(null),
        ]);
        const portfolioApproved = portfolioRev?.status === "approved";
        const trialReviewStatus = trialRev?.status ?? null;
        const trialRejected = trialReviewStatus === "rejected";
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
                  trialReviewStatus,
                  trialRejected,
                  ...(trialRejected && trialRev?.rejectReason ? { trialRejectReason: trialRev.rejectReason } : {}),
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
            packages: packagesForClient,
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
        const prevDefaultAddr = u.defaultSendAddrId
          ? await ctx.db.get<AddressDoc>(COLLECTIONS.ADDRESSES, u.defaultSendAddrId)
          : null;
        const addr = await upsertUserAddress(ctx.db, {
          ownerUserId: u._id,
          type: "weaver_send",
          payload,
          nowUtcMs: now,
        });
        if (addr.isDefault) {
          const addressChanged =
            !prevDefaultAddr ||
            prevDefaultAddr.contactName !== addr.contactName ||
            prevDefaultAddr.contactPhone !== addr.contactPhone ||
            prevDefaultAddr.province !== addr.province ||
            prevDefaultAddr.city !== addr.city ||
            prevDefaultAddr.district !== addr.district ||
            prevDefaultAddr.detail !== addr.detail;
          await ctx.db.atomicUpdate<UserDoc>(
            COLLECTIONS.USERS,
            u._id,
            () => true,
            (cur) => {
              const shouldTripDirty =
                addressChanged && cur.pool === "live" && cur.doudianAddrSyncState === "synced";
              const refreshedAlias =
                cur.pool === "live" && cur.weaverNo
                  ? formatDoudianAddressAlias({
                      shopId: cur.doudianShopId ?? "D1",
                      weaverNo: cur.weaverNo,
                      realName: cur.realName || addr.contactName,
                    })
                  : cur.doudianAddressAlias;
              return {
                ...cur,
                defaultSendAddrId: addr._id,
                ...(shouldTripDirty ? { doudianAddrSyncState: "dirty_addr_changed" as const } : {}),
                ...(refreshedAlias ? { doudianAddressAlias: refreshedAlias } : {}),
                updatedAt: now,
              };
            },
          );
        }
        return { ok: true, data: addr };
      }
      case "weaver.reportTrackingNo": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await weaverReportTrackingNo(ctx.db, {
          packageId: requireString(payload.packageId, "packageId"),
          weaverId: u._id,
          trackingNo: requireString(payload.trackingNo, "trackingNo"),
          carrierCode: optionalString(payload.carrierCode, "carrierCode"),
          nowUtcMs: now,
        });
        return { ok: true, data: res };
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
        const imageIds: string[] = [];
        for (const pat of head.patterns) {
          for (const part of pat.parts) {
            for (const step of part.steps) {
              if (step.imageFileId) imageIds.push(step.imageFileId);
            }
          }
        }
        const signedUrls: Record<string, string> = {};
        if (ctx.resolveMediaUrls || ctx.resolveMediaUrl) {
          const resolvedMap = await resolveMediaUrlBatch(ctx, imageIds);
          for (const fid of imageIds) {
            signedUrls[fid] = resolvedMap[fid] ?? fid;
          }
        } else {
          for (const fid of imageIds) {
            signedUrls[fid] =
              `https://tcb-ephemeral.wxtz.local/${encodeURIComponent(fid)}?exp=${head.urlExpiresAt}&wm=${encodeURIComponent(head.watermarkText)}`;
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
        await submitImageChecksBatch(ctx, mediaIds, 2, 3);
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
        await submitImageChecksBatch(ctx, [sealedFileId], 2, 1);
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
        const photoIds = optionalStringArray(payload.portfolioPhotoFileIds, "portfolioPhotoFileIds", MAX_UGC_IMAGES_PER_REQUEST);
        await submitImageChecksBatch(ctx, photoIds, 2);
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
        await submitImageChecksBatch(ctx, [frontPhotoFileId, sidePhotoFileId], 2, 2);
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
        return { ok: true, data: sanitizeUserForClient(res) };
      }
      case "weaver.setAcceptingOrders": {
        const u = await requireMiniProgramUser(ctx, "mp-weaver");
        const res = await setWeaverOrderAcceptance(ctx.db, {
          weaverId: u._id,
          acceptingOrders: requireBoolean(payload.acceptingOrders, "acceptingOrders"),
          pauseUntil: optionalInt(payload.pauseUntil, "pauseUntil"),
          restDays: payload.restDays !== undefined ? optionalStringArray(payload.restDays, "restDays", 90) : undefined,
          nowUtcMs: now,
        });
        return { ok: true, data: sanitizeUserForClient(res) };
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
        const photoIds = optionalStringArray(payload.photoFileIds, "photoFileIds", MAX_UGC_IMAGES_PER_REQUEST);
        const content = requireString(payload.content, "content", 2000);
        const ticketType = (optionalString(payload.type, "type", 40) ?? "other") as TicketDoc["type"];
        await submitImageChecksBatch(ctx, photoIds, 2);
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
          type: ticketType,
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

      // ---------------- REVIEWER (mp-weaver hidden reviewer workbench) ----------------
      case "reviewer.login": {
        if (ctx.app !== "mp-weaver") {
          throw new AppError(ERROR_CODES.FORBIDDEN, "审核工作台仅支持在织女端小程序进入");
        }
        const username = requireString(payload.username, "username");
        const password = requireString(payload.password, "password");
        const acc = await authenticateReviewerAccount(ctx.db, { username, password });
        const expiresAt = now + 7 * 24 * HOUR_MS;
        const token = signReviewerJwt(
          {
            sub: acc._id,
            username: acc.username,
            displayName: acc.displayName,
            role: "reviewer",
            exp: expiresAt,
          },
          ctx.adminJwtSecret,
        );
        return {
          ok: true,
          data: {
            token,
            expiresAt,
            reviewer: sanitizeReviewerForClient(acc),
          },
        };
      }
      case "reviewer.listPending": {
        const sess = await requireReviewerSession(ctx, payload, now);
        const res = await listPendingReviewsForReviewer(ctx.db, {
          reviewerId: sess.reviewerId,
          callerWeaverUserId: sess.callerWeaverUserId,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "reviewer.getCard": {
        const sess = await requireReviewerSession(ctx, payload, now);
        const card = await getBlindReviewCardForReviewer(ctx.db, {
          reviewId: requireString(payload.reviewId, "reviewId"),
          reviewerId: sess.reviewerId,
          callerWeaverUserId: sess.callerWeaverUserId,
        });
        return { ok: true, data: card };
      }
      case "reviewer.decide": {
        const sess = await requireReviewerSession(ctx, payload, now);
        const verdictRaw = requireString(payload.verdict, "verdict");
        if (verdictRaw !== "exquisite" && verdictRaw !== "pass" && verdictRaw !== "reject") {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, "参数 verdict 必须为 exquisite、pass 或 reject");
        }
        const verdict: ReviewVerdict = verdictRaw;
        const res = await submitReviewerDecision(ctx.db, {
          reviewId: requireString(payload.reviewId, "reviewId"),
          reviewerId: sess.reviewerId,
          callerWeaverUserId: sess.callerWeaverUserId,
          verdict,
          partTags: payload.partTags !== undefined ? optionalStringArray(payload.partTags, "partTags") : undefined,
          dwellMs: requireFiniteNumber(payload.dwellMs, "dwellMs"),
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "reviewer.listHistory": {
        const sess = await requireReviewerSession(ctx, payload, now);
        const res = await listReviewerHistory(ctx.db, {
          reviewerId: sess.reviewerId,
          limit: optionalPositiveInt(payload.limit, "limit"),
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
        const [serverMchId, legalEntityId] = await Promise.all([
          getServerWxPayMchId(ctx.db, ctx.wxpayMchId),
          getServerLegalEntityId(ctx.db, ctx.legalEntityId),
        ]);
        const res = await createMpBuyerOrder(ctx.db, {
          buyerUserId: u._id,
          productId: requireString(payload.productId, "productId"),
          receiverAddrId: requireString(payload.receiverAddrId, "receiverAddrId"),
          qty: optionalPositiveInt(payload.qty, "qty") ?? 1,
          referrerCreatorId: optionalString(payload.referrerCreatorId, "referrerCreatorId"),
          legalEntityId,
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
        const trigger = optionalEnum(payload.trigger, "trigger", [
          "buyer_pre_dispatch",
          "buyer_in_making",
          "buyer_return_7d",
          "quality_defect",
          "logistics_loss",
        ] as const);
        const res = await requestMpBuyerRefund(ctx.db, {
          orderId: requireString(payload.orderId, "orderId"),
          buyerUserId: u._id,
          reason: allowEmptyString(payload.reason, "reason", "", 500),
          trigger,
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
        const photoIds = optionalStringArray(payload.photoFileIds, "photoFileIds", MAX_UGC_IMAGES_PER_REQUEST);
        const content = requireString(payload.content, "content", 2000);
        const ticketType = (optionalString(payload.type, "type", 40) ?? "after_sale") as TicketDoc["type"];
        await submitImageChecksBatch(ctx, photoIds, 2);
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
          type: ticketType,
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
      case "admin.login": {
        assertNotMiniProgramClient(ctx);
        const expectedPasscode = (ctx.adminPasscode ?? process.env.WXTZ_ADMIN_PASSCODE ?? "").trim();
        if (expectedPasscode.length < 8) {
          throw new AppError(
            ERROR_CODES.FORBIDDEN,
            "未配置运营登录口令（WXTZ_ADMIN_PASSCODE 需至少 8 位），禁止签发管理凭证",
          );
        }
        const supplied = requireString(payload.passcode, "passcode");
        if (!constantTimePasscodeMatch(supplied, expectedPasscode)) {
          throw new AppError(ERROR_CODES.FORBIDDEN, "运营口令错误");
        }
        const operatorSub = optionalString(payload.operatorId, "operatorId") ?? "usr_admin_01";
        const exp = now + 12 * HOUR_MS;
        const token = signAdminJwt({ sub: operatorSub, role: "admin", exp }, ctx.adminJwtSecret);
        await recordAdminAudit(ctx.db, {
          actorUserId: operatorSub,
          action: "admin.login",
          targetId: operatorSub,
          summary: `运营后台口令登录签发 12 小时短效凭证`,
          nowUtcMs: now,
        });
        return { ok: true, data: { token, expiresAt: exp, sub: operatorSub } };
      }
      case "admin.liveSafeStockPlan": {
        verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const rawWeightsObj =
          payload.shareWeights !== undefined && payload.shareWeights !== null
            ? requirePlainObject(payload.shareWeights, "shareWeights")
            : {};
        const weights: Record<string, number> = {};
        for (const [k, v] of Object.entries(rawWeightsObj)) {
          const num = requireFiniteNumber(v, `shareWeights.${k}`);
          if (num < 0) {
            throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 shareWeights.${k} 不能为负数`);
          }
          weights[k] = num;
        }
        const [styles, rawLiveWeavers, activePkgs, unassignedBacklogPkgs, stocks, enrollments] = await Promise.all([
          ctx.db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: "active" }),
          ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, {
            pool: "live",
            funnelStage: "approved",
            acceptingOrders: true,
          }),
          // Assigned in-flight statuses contribute to per-weaver backlog & stalled-head detection
          ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
            status: { $in: ["offered", "making", "photo_review"] },
          }),
          // Unassigned Doudian backlog (`confirming` / `waiting_dispatch`) must also be deducted from commodity card stock
          ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
            channel: "douyin_online",
            status: { $in: ["confirming", "waiting_dispatch"] },
          }),
          ctx.db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { availableQty: { $gt: 0 } }),
          ctx.db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { status: "certified" }),
        ]);

        const shopFilter = optionalString(payload.doudianShopId, "doudianShopId");
        const liveWeavers = rawLiveWeavers.filter((w) => isDoudianDispatchEligibleWeaver(w, shopFilter));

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

        // Deduct unassigned Doudian backlog minutes evenly across eligible synced live weavers
        const unassignedMinTotal = unassignedBacklogPkgs
          .filter((p) => !shopFilter || !p.doudianShopId || p.doudianShopId === shopFilter)
          .reduce((acc, p) => acc + p.totalMin, 0);
        if (unassignedMinTotal > 0 && liveWeavers.length > 0) {
          const perWeaverShare = Math.ceil(unassignedMinTotal / liveWeavers.length);
          for (const w of liveWeavers) {
            backlogMap.set(w._id, (backlogMap.get(w._id) ?? 0) + perWeaverShare);
          }
        }

        const stockBySku = new Map<string, number>();
        for (const s of stocks) {
          stockBySku.set(s.skuCode, (stockBySku.get(s.skuCode) ?? 0) + s.availableQty);
        }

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
        const legalEntityId = await getServerLegalEntityId(ctx.db, ctx.legalEntityId);
        const res = await commitDouyinImport(ctx.db, {
          orderRows: Array.isArray(payload.orderRows) ? payload.orderRows : [],
          refundRows: Array.isArray(payload.refundRows) ? payload.refundRows : undefined,
          confirmZeroRefundsToday: optionalBoolean(payload.confirmZeroRefundsToday, "confirmZeroRefundsToday") ?? false,
          legalEntityId,
          doudianShopId: optionalString(payload.doudianShopId, "doudianShopId"),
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
        const legalEntityId = await getServerLegalEntityId(ctx.db, ctx.legalEntityId);
        const res = await createSettlementBatchAndExportBankCsv(ctx.db, now, bankCryptoSecret, legalEntityId);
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
        const userId = requireString(payload.userId, "userId");
        const fId = recruitFunnelId(userId);
        const reviews = await ctx.db.findWhere<PhotoReviewDoc>(
          COLLECTIONS.PHOTO_REVIEWS,
          { scene: "funnel_portfolio", targetId: fId },
          (r) => r.status === "pending" || r.status === "needs_admin",
        );
        let approvedCount = 0;
        for (const rev of reviews) {
          if (rev.status === "pending" || rev.status === "needs_admin") {
            const tr = await transitionStatus(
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
            if (tr.moved) approvedCount++;
          }
        }
        return { ok: true, data: { approvedCount } };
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
        return { ok: true, data: sanitizeUserForClient(res) };
      }
      case "admin.promoteWeaverPool": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const userId = requireString(payload.userId, "userId");
        const pool = requireEnum(payload.pool, "pool", ["live", "mp"] as const);
        const shopId = optionalString(payload.doudianShopId, "doudianShopId") ?? "D1";
        const upd = await ctx.db.atomicUpdate<UserDoc>(
          COLLECTIONS.USERS,
          userId,
          (u) => u.funnelStage === "approved",
          (u) => ({
            ...u,
            pool,
            ...(pool === "live"
              ? {
                  doudianShopId: u.doudianShopId ?? shopId,
                  doudianAddrSyncState: "synced" as const,
                  doudianAddressAlias:
                    u.doudianAddressAlias ??
                    formatDoudianAddressAlias({
                      shopId: u.doudianShopId ?? shopId,
                      weaverNo: u.weaverNo ?? u._id,
                      realName: u.realName || u.nickname || "织女",
                    }),
                }
              : {}),
            updatedAt: now,
          }),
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
        return { ok: true, data: sanitizeUserForClient(upd.doc) };
      }
      case "admin.syncWeaverDoudianAddress": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const userId = requireString(payload.userId, "userId");
        const nextState = requireEnum(payload.state, "state", [
          "pending_sync",
          "synced",
          "dirty_addr_changed",
          "cold_evicted",
          "retired",
        ] as const) as DoudianAddrSyncState;
        const shopId = optionalString(payload.doudianShopId, "doudianShopId");
        const fallbackCarrierTag = optionalString(payload.fallbackCarrierTag, "fallbackCarrierTag");

        // Lock 1 (docs/05 R20 & docs/06 §1.6 P1-5): atomic zero-in-flight-order guard before cold_evicted/retired
        if (nextState === "cold_evicted" || nextState === "retired") {
          const inFlight = await ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
            assignedWeaverId: userId,
            channel: "douyin_online",
            status: { $in: ["offered", "making", "photo_review", "awaiting_seal", "ready_to_ship"] },
          });
          if (inFlight.length > 0) {
            throw new AppError(
              ERROR_CODES.INVALID_STATE_TRANSITION,
              `锁 1 拦截：该织女仍有 ${inFlight.length} 笔在途抖店包裹，严禁删除抖店地址或冷降级`,
              { inFlightPackageIds: inFlight.map((p) => p._id) },
            );
          }
        }

        const existingUser = await ctx.db.get<UserDoc>(COLLECTIONS.USERS, userId);
        if (!existingUser || existingUser.funnelStage !== "approved") {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, "织女尚未通过准入漏斗，无法同步抖店地址态");
        }
        const sendAddrs = await ctx.db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, {
          ownerUserId: userId,
          type: "weaver_send",
        });
        sendAddrs.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
        const realName = existingUser.realName || sendAddrs[0]?.contactName || existingUser.nickname || "织女";
        const resolvedShop = shopId ?? existingUser.doudianShopId ?? "D1";
        const alias = formatDoudianAddressAlias({
          shopId: resolvedShop,
          weaverNo: existingUser.weaverNo ?? userId,
          realName,
          fallbackCarrierTag,
        });

        const upd = await ctx.db.atomicUpdate<UserDoc>(
          COLLECTIONS.USERS,
          userId,
          (u) => u.funnelStage === "approved",
          (u) => ({
            ...u,
            pool: nextState === "synced" ? "live" : u.pool,
            doudianShopId: resolvedShop,
            doudianAddrSyncState: nextState,
            doudianAddressAlias: alias,
            updatedAt: now,
          }),
        );
        if (!upd.updated || !upd.doc) {
          throw new AppError(ERROR_CODES.CAS_CONFLICT, "抖店地址态更新冲突，请重试");
        }
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "syncWeaverDoudianAddress",
          targetId: upd.doc._id,
          summary: `抖店地址态更新 ${upd.doc.weaverNo ?? upd.doc._id} (${alias}) -> ${nextState}`,
          nowUtcMs: now,
        });
        return { ok: true, data: sanitizeUserForClient(upd.doc) };
      }
      case "admin.listDoudianDispatchQueue": {
        verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const shopId = optionalString(payload.doudianShopId, "doudianShopId");
        const [groups, liveWeavers] = await Promise.all([
          buildDoudianDispatchQueue(ctx.db, { shopId }),
          ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved" }),
        ]);
        const todoWeavers = liveWeavers.filter(
          (w) =>
            (!shopId || (w.doudianShopId ?? "D1") === shopId) &&
            (w.doudianAddrSyncState === "pending_sync" ||
              w.doudianAddrSyncState === "dirty_addr_changed" ||
              w.doudianAddrSyncState === "cold_evicted"),
        );
        const addressTodos = await Promise.all(
          todoWeavers.map(async (w) => {
            const addrs = await ctx.db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, {
              ownerUserId: w._id,
              type: "weaver_send",
            });
            addrs.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
            const a = addrs[0];
            const alias =
              w.doudianAddressAlias ??
              formatDoudianAddressAlias({
                shopId: w.doudianShopId ?? "D1",
                weaverNo: w.weaverNo ?? w._id,
                realName: w.realName || a?.contactName || "织女",
              });
            return {
              userId: w._id,
              weaverNo: w.weaverNo ?? w._id,
              doudianShopId: w.doudianShopId ?? "D1",
              doudianAddressAlias: alias,
              doudianAddrSyncState: w.doudianAddrSyncState ?? "pending_sync",
              smartFillLine: a
                ? `${alias} ${a.contactPhone} ${a.province}${a.city}${a.district}${a.detail}`
                : `${alias}（尚未登记家庭发件地址）`,
              ...(a
                ? {
                    address: {
                      contactName: a.contactName,
                      contactPhone: a.contactPhone,
                      province: a.province,
                      city: a.city,
                      district: a.district,
                      detail: a.detail,
                    },
                  }
                : {}),
            };
          }),
        );
        return { ok: true, data: { groups, addressTodos } };
      }
      case "admin.reconcileDouyinShippingBills": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await reconcileDouyinShippingBills(ctx.db, {
          bills: Array.isArray(payload.bills) ? payload.bills : [],
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "reconcileDouyinShippingBills",
          summary: `对账回填抖店在线寄件运费 ${res.updatedCount} 单（未命中 ${res.notFoundTrackingNos.length} 单）`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.lookupOrderFulfillmentCard": {
        verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const res = await lookupDoudianOrderFulfillmentCard(ctx.db, {
          externalOrderId: requireString(payload.externalOrderId, "externalOrderId"),
        });
        return { ok: true, data: res };
      }
      case "admin.reportDoudianAnomalies": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const rawItems = Array.isArray(payload.items) ? payload.items : [];
        if (rawItems.length === 0) {
          return { ok: true, data: { ticketsCreated: 0, ticketsSkippedExisting: 0, logisticsSynced: 0 } };
        }
        if (rawItems.length > 200) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, "单次异常上报不得超过 200 条");
        }
        const normalized = rawItems.map((it: any, idx: number) => {
          if (!it || typeof it !== "object") {
            throw new AppError(ERROR_CODES.VALIDATION_ERROR, `异常项第 ${idx + 1} 条格式非法`);
          }
          const externalOrderId = requireString(it.externalOrderId, "externalOrderId", 64);
          const trackingNo = optionalString(it.trackingNo, "trackingNo", 64);
          const carrierCode = optionalString(it.carrierCode, "carrierCode", 32);
          const anomalyTypes = optionalStringArray(it.anomalyTypes, "anomalyTypes", 10);
          const anomalyDesc = optionalString(it.anomalyDesc, "anomalyDesc", 300);
          if (anomalyTypes.length === 0) {
            throw new AppError(ERROR_CODES.VALIDATION_ERROR, `异常项第 ${idx + 1} 条缺少 anomalyTypes`);
          }
          return { externalOrderId, trackingNo, carrierCode, anomalyTypes, anomalyDesc };
        });

        const logisticsRes = await importDouyinLogisticsCsv(ctx.db, {
          rows: normalized.map((n) => ({
            externalOrderId: n.externalOrderId,
            trackingNo: n.trackingNo,
            carrierCode: n.carrierCode,
            anomalyTypes: n.anomalyTypes,
          })),
          nowUtcMs: now,
        });

        const existingOpen = await listTickets(ctx.db, { status: "open" });
        const openRelated = new Set(existingOpen.map((t) => t.relatedId).filter(Boolean));
        let ticketsCreated = 0;
        let ticketsSkippedExisting = 0;

        for (const item of normalized) {
          const relatedKey = item.trackingNo || item.externalOrderId;
          if (openRelated.has(relatedKey)) {
            ticketsSkippedExisting++;
            continue;
          }
          const summary = [
            `[抖店包裹异常] 订单 ${item.externalOrderId}`,
            item.trackingNo ? `运单 ${item.trackingNo}` : "",
            `异常：${item.anomalyTypes.join(" / ")}`,
            item.anomalyDesc ? `说明：${item.anomalyDesc}` : "",
          ]
            .filter(Boolean)
            .join(" | ");
          await submitTicket(ctx.db, {
            userId: adm.sub,
            role: "weaver",
            type: "order_issue",
            relatedId: relatedKey,
            content: summary,
            nowUtcMs: now,
          });
          openRelated.add(relatedKey);
          ticketsCreated++;
        }

        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "reportDoudianAnomalies",
          summary: `包裹中心异常推送：新建工单 ${ticketsCreated} 条，跳过已开 ${ticketsSkippedExisting} 条`,
          nowUtcMs: now,
        });
        return {
          ok: true,
          data: {
            ticketsCreated,
            ticketsSkippedExisting,
            logisticsSynced: logisticsRes.pickupScheduledUpdated + logisticsRes.shippedUpdated,
          },
        };
      }
      case "admin.funnelSampleInspect": {
        verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const shippingModeConfirmed = optionalEnum(payload.shippingModeConfirmed, "shippingModeConfirmed", [
          "auto_pickup",
          "self_dropoff",
        ] as const);
        const res = await recordPhysicalSampleInspection(ctx.db, {
          userId: requireString(payload.userId, "userId"),
          trackingNo: requireString(payload.trackingNo, "trackingNo"),
          passed: requireBoolean(payload.passed, "passed"),
          shippingModeConfirmed,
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
      case "admin.upsertReviewer": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const statusRaw = optionalString(payload.status, "status");
        if (statusRaw !== undefined && statusRaw !== "active" && statusRaw !== "disabled") {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, "参数 status 必须为 active 或 disabled");
        }
        const status: "active" | "disabled" | undefined = statusRaw;
        const boundUserId =
          payload.boundUserId !== undefined ? allowEmptyString(payload.boundUserId, "boundUserId", "") : undefined;
        const res = await upsertReviewerAccount(ctx.db, {
          username: requireString(payload.username, "username"),
          displayName: requireString(payload.displayName, "displayName"),
          password: optionalString(payload.password, "password"),
          status,
          boundUserId,
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "upsertReviewer",
          targetId: res._id,
          summary: `维护审核员账号 ${res.username} (${res.displayName}) [${res.status}]`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.listReviewers": {
        verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const reviewers = await ctx.db.find<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, () => true);
        reviewers.sort((a, b) => a.createdAt - b.createdAt);
        return { ok: true, data: reviewers.map(sanitizeReviewerForClient) };
      }
      case "admin.importDouyinLogistics": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        if (payload.rows !== undefined && !Array.isArray(payload.rows)) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, "参数 rows 必须为数组");
        }
        const res = await importDouyinLogisticsCsv(ctx.db, {
          rows: payload.rows ?? [],
          nowUtcMs: now,
        });
        await recordAdminAudit(ctx.db, {
          actorUserId: adm.sub,
          action: "importDouyinLogistics",
          summary: `回导抖店物流：待揽收单号 ${res.pickupScheduledUpdated} 单，实揽发货 ${res.shippedUpdated} 单，签收 ${res.signedUpdated} 单（去重 ${res.mergedDuplicatesCount} 行）`,
          nowUtcMs: now,
        });
        return { ok: true, data: res };
      }
      case "admin.upsertYarn": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const body = requirePlainObject(payload, "payload");
        const res = await upsertYarnCatalogItem(ctx.db, body as unknown as YarnCatalogDoc);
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
        const body = requirePlainObject(payload, "payload");
        const res = await upsertPatternModule(ctx.db, body as unknown as Parameters<typeof upsertPatternModule>[1], now);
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
        const body = requirePlainObject(payload, "payload");
        const res = await upsertPattern(ctx.db, body as unknown as Parameters<typeof upsertPattern>[1], now);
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
        const body = requirePlainObject(payload, "payload");
        const res = await upsertStyleWithBom(ctx.db, body as unknown as Parameters<typeof upsertStyleWithBom>[1]);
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
        const body = requirePlainObject(payload, "payload");
        const res = await upsertProduct(ctx.db, body as unknown as Parameters<typeof upsertProduct>[1], now);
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
        const status = optionalEnum(payload.status, "status", ["open", "processing", "resolved"] as const);
        const role = optionalEnum(payload.role, "role", ["buyer", "weaver"] as const);
        const res = await listTickets(ctx.db, {
          status,
          userId: optionalString(payload.userId, "userId"),
          role,
        });
        return { ok: true, data: res };
      }
      case "admin.resolveTicket": {
        const adm = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
        const nextStatus = optionalEnum(payload.nextStatus, "nextStatus", ["processing", "resolved"] as const);
        const res = await replyAndResolveTicket(ctx.db, {
          ticketId: requireString(payload.ticketId, "ticketId"),
          handlerId: adm.sub,
          reply: allowEmptyString(payload.reply, "reply", "", 2000),
          nextStatus,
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
          doudianDispatchGroups,
          liveWeaversForAddrTodo,
          holdPkgs,
          escalatedReviews,
          funnelCandidates,
          pendingStarterKits,
          pendingRefunds,
          returnStationItems,
          pendingCourierClaims,
          openTickets,
          currentMonthSalesFen,
        ] = await Promise.all([
          ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "ready_to_ship" }),
          buildDoudianDispatchQueue(ctx.db),
          ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved" }),
          ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "manual_hold" }),
          ctx.db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "needs_admin" }),
          ctx.db.findWhere<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, {
            stage: { $in: ["apply_entry", "trial_make", "sample_inspect", "wait_capacity", "pending_contract"] },
          }),
          ctx.db.findWhere<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, {
            stage: "approved",
            starterKitStatus: "pending_pack",
          }),
          ctx.db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { status: { $in: ["pending_review", "failed"] } }),
          ctx.db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, {
            status: "succeeded",
            returnStationStatus: "received_at_station",
          }),
          ctx.db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, {
            status: "succeeded",
            courierClaimStatus: "pending",
          }),
          ctx.db.findWhere<TicketDoc>(COLLECTIONS.TICKETS, { status: { $in: ["open", "processing"] } }),
          getServerLegalEntityId(ctx.db, ctx.legalEntityId).then((eid) =>
            computeCurrentMonthSalesFen(ctx.db, now, eid),
          ),
        ]);
        const doudianAddressTodos = liveWeaversForAddrTodo
          .filter(
            (w) =>
              w.doudianAddrSyncState === "pending_sync" ||
              w.doudianAddrSyncState === "dirty_addr_changed" ||
              w.doudianAddrSyncState === "cold_evicted",
          )
          .map((w) => ({
            userId: w._id,
            weaverNo: w.weaverNo ?? w._id,
            doudianShopId: w.doudianShopId ?? "D1",
            doudianAddressAlias:
              w.doudianAddressAlias ??
              formatDoudianAddressAlias({
                shopId: w.doudianShopId ?? "D1",
                weaverNo: w.weaverNo ?? w._id,
                realName: w.realName || w.nickname || "织女",
              }),
            doudianAddrSyncState: w.doudianAddrSyncState ?? "pending_sync",
          }));
        return {
          ok: true,
          data: {
            readyToShipCount: readyPkgs.length,
            readyPackages: readyPkgs,
            doudianDispatchGroups,
            doudianAddressTodos,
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
        const legacyKeys = ctx.webhookSecrets?.wxpayLegacyKeys ?? [];
        const mustVerify =
          !isTrustedInternal ||
          Boolean(ctx.webhookSecrets?.wxpayPlatformPublicKeyPem) ||
          Boolean(ctx.webhookSecrets?.wxpayApiV3Key) ||
          legacyKeys.length > 0 ||
          payload.rawBody !== undefined ||
          payload.headers !== undefined;

        let orderId: string;
        let wxTransactionId: string;
        if (mustVerify) {
          const pubPem = ctx.webhookSecrets?.wxpayPlatformPublicKeyPem ?? "";
          const apiV3Key = ctx.webhookSecrets?.wxpayApiV3Key ?? "";
          const verifierKeys: WxPayWebhookVerifierKey[] = [];
          if (pubPem && apiV3Key) {
            verifierKeys.push({
              ...(ctx.wxpayMchId ? { mchId: ctx.wxpayMchId } : {}),
              platformPublicKeyPem: pubPem,
              apiV3Key,
            });
          }
          for (const lk of legacyKeys) {
            if (lk.platformPublicKeyPem && lk.apiV3Key) {
              verifierKeys.push(lk);
            }
          }
          if (verifierKeys.length === 0) {
            throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调验签密钥未配置，拒绝未验签请求");
          }
          const decrypted = verifyAndDecryptWxPayV3NotificationWithKeys({
            headers: (payload.headers as Record<string, string | undefined>) ?? {},
            rawBody: typeof payload.rawBody === "string" ? payload.rawBody : "",
            keys: verifierKeys,
            nowUtcMs: now,
          });
          if (decrypted.event_type && decrypted.event_type !== "TRANSACTION.SUCCESS") {
            return { ok: true, data: { ignoredEventType: decrypted.event_type } };
          }
          if (decrypted.trade_state !== "SUCCESS") {
            return { ok: true, data: { ignoredTradeState: decrypted.trade_state ?? "UNKNOWN" } };
          }
          orderId = decrypted.out_trade_no.replace(/^WXTZ_/, "");
          wxTransactionId = decrypted.transaction_id;
          const payDoc = await ctx.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(orderId));
          if (payDoc) {
            if (decrypted.amount?.total !== undefined && decrypted.amount.total !== payDoc.amountFen) {
              throw new AppError(
                ERROR_CODES.FORBIDDEN,
                `微信支付回调实付金额不匹配 (回调 ${decrypted.amount.total} 分 != 订单 ${payDoc.amountFen} 分)`,
              );
            }
            if (
              decrypted.mchid &&
              payDoc.mchId &&
              payDoc.mchId !== "MCH_DEFAULT" &&
              decrypted.mchid !== payDoc.mchId
            ) {
              throw new AppError(
                ERROR_CODES.FORBIDDEN,
                `微信支付回调商户号与支付单不匹配 (${decrypted.mchid} != ${payDoc.mchId})`,
              );
            }
          }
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
          shippingPort: ctx.ports.shipping,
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
        const [offers, stock, sla, smsReminders, pickupRetries, wxShippingRetries] = await Promise.all([
          sweepOffersAndStalledPackages(ctx.db, now),
          releaseExpiredReservations(ctx.db, now),
          sweepPhotoReviewSla(ctx.db, now),
          sweepOfferPreExpirySmsReminders(ctx.db, ctx.ports.notify, now),
          sweepUnscheduledMpPickups(ctx.db, ctx.ports.logistics, now),
          sweepPendingWeChatShippingUploads(ctx.db, ctx.ports.shipping, now),
        ]);
        return { ok: true, data: { offers, stock, sla, smsReminders, pickupRetries, wxShippingRetries } };
      }
      case "cron.dailySettleAndReconcile": {
        assertCronCaller(ctx, now);
        const settle = await sweepSettleEligiblePackages(ctx.db, now);
        const weavers = await ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver" });
        const rec = await reconcileAllWeaverAccounts(
          ctx.db,
          weavers.map((w) => w._id),
        );
        return { ok: true, data: { ...settle, reconciledWeavers: rec.reconciledWeavers, mismatches: rec.mismatches } };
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
