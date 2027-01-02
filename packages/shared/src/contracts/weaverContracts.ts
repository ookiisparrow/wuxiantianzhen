import type { Fen } from "../money.ts";
import type { YarnCode } from "../ids.ts";
import type {
  AddressDoc,
  OrderPackageDoc,
  PackageItemSnapshot,
  PatternDoc,
  PatternStep,
  PhotoReviewDoc,
  RecruitFunnelDoc,
  ReviewDecisionDoc,
  ReviewerAccountDoc,
  ReviewVerdict,
  ShipmentDoc,
  ShippingMode,
  SilentPoolTier,
  TicketDoc,
  VerifyLevel,
  YarnCatalogDoc,
  YarnClaimDoc,
} from "../schemas.ts";
import type {
  OrderPackageStatus,
  PhotoReviewStatus,
  RecruitFunnelStage,
  ShipmentStatus,
} from "../status.ts";
import type {
  ClientSafeUserView,
  CloudAddressInput,
  CloudEmptyPayload,
  CloudTicketSubmitInput,
} from "./sharedContractTypes.ts";

export type WeaverDashboardSafeUserView = Omit<
  ClientSafeUserView,
  "buyerOpenid" | "weaverOpenid" | "unionid" | "legacyBuyerOpenids" | "legacyWeaverOpenids" | "legacyUnionids" | "poolTier"
>;

export type WeaverSafeYarnView = Omit<YarnCatalogDoc, "supplierId" | "supplierSkuCode" | "unitCostFen">;
export type WeaverSafeAddressView = Pick<
  AddressDoc,
  "_id" | "ownerUserId" | "type" | "contactName" | "contactPhone" | "province" | "city" | "district" | "detail" | "isDefault" | "createdAt" | "updatedAt"
>;
export type WeaverSafeFunnelView = Pick<
  RecruitFunnelDoc,
  | "_id" | "userId" | "stage" | "examSampleCode" | "trialAttempts"
  | "sampleShippingMode" | "sampleTrackingNo" | "samplePickupWindow" | "samplePickupCode" | "sampleShippedAt"
  | "starterKitStatus" | "starterKitTrackingNo" | "starterKitCarrier" | "starterKitShippedAt" | "starterKitReceivedAt"
  | "updatedAt"
>;
export type WeaverSafePackageItemView = Pick<
  PackageItemSnapshot,
  "skuCode" | "skuName" | "qty" | "standardMin" | "craftFeeFen" | "saleType"
> & {
  yarnBomSnapshot: Array<{ yarnCode: YarnCode; consumedG: number }>;
  customSpec?: { text: string; yarnCode?: YarnCode; customCraftBonusFen?: Fen };
};
export type WeaverSafePackageBaseView = Pick<
  OrderPackageDoc,
  | "_id"
  | "channel"
  | "buyerProvince"
  | "buyerCity"
  | "totalMin"
  | "status"
  | "queueSeq"
  | "isReadyStockReuse"
  | "reviewMode"
  | "bagQrCode"
  | "earlyRefundPendingAt"
  | "pendingStockQcAt"
  | "aftersaleState"
  | "stallPromptedAt"
  | "acceptedAt"
  | "dueAt"
  | "shippedAt"
  | "signedAt"
  | "settleEligibleAt"
  | "updatedAt"
> & { itemsSnapshot: WeaverSafePackageItemView[] };
export type WeaverSafeTicketView = Pick<
  TicketDoc,
  "_id" | "type" | "relatedId" | "content" | "photoFileIds" | "voiceFileId" | "status" | "reply" | "createdAt" | "updatedAt"
>;
export type WeaverSafeYarnClaimItemView = Pick<YarnClaimDoc["items"][number], "yarnCode" | "qty" | "unitWeightG">;
export type WeaverSafeYarnClaimView = Pick<
  YarnClaimDoc,
  "_id" | "weaverId" | "weekKey" | "sendAddrId" | "totalQty" | "shippingFeeFen" | "status" | "receivedConfirmedAt" | "confirmPhotoFileId" | "createdAt"
> & { items: WeaverSafeYarnClaimItemView[] };
export type WeaverSafePatternStepView = Pick<PatternStep, "rowNo" | "text" | "stitchCount" | "note" | "imageUrl" | "videoId">;
export interface WeaverSafePatternPartView {
  partName: string;
  moduleId?: PatternDoc["parts"][number]["moduleId"];
  steps: WeaverSafePatternStepView[];
}
export type WeaverSafePatternView = Pick<PatternDoc, "_id" | "skuCode" | "version" | "status" | "updatedAt"> & {
  parts: WeaverSafePatternPartView[];
};

export interface WeaverShipmentPreviewView {
  status: ShipmentStatus; trackingNo?: string; carrierCode?: string; pickupCode?: string;
  courierName?: string; courierPhone?: string; stationPhone?: string; expectedPickupText?: string;
  dispatchEligibleAt?: number; reshipRequestedAt?: number; autoReshipCount?: number; labelVerifiedAt?: number;
}
export interface WeaverSafeShipmentView extends WeaverShipmentPreviewView {
  _id: ShipmentDoc["_id"]; packageId: ShipmentDoc["packageId"]; fulfillMode: ShipmentDoc["fulfillMode"];
  pickupWindow?: string; sealedPhotoFileId?: string; pickupScheduledAt?: number; pickedUpAt?: number; updatedAt: number;
}

export type WeaverStockQcReviewStatus = "pending" | "needs_admin" | "rejected";

export interface WeaverCompletedStockQcView {
  packageId: OrderPackageDoc["_id"];
  title: string;
  qty: number;
  approvedAt: number;
}

export interface WeaverDashboardPackageView extends WeaverSafePackageBaseView {
  shipmentPreview?: WeaverShipmentPreviewView; offerExpireAt?: number;
  photoManualCheck?: boolean;
  latestRejectPartTags?: string[]; latestRejectReason?: string;
  stockQcReviewStatus?: WeaverStockQcReviewStatus;
  stockQcRejectPartTags?: string[]; stockQcRejectReason?: string;
}

export interface WeaverSampleWarehouseAddressView {
  contactName: string; contactPhone: string; province: string; city: string; district: string; detail: string; fullAddress?: string;
}

export interface WeaverDashboardFunnelView {
  stage: RecruitFunnelStage; portfolioSubmitted: boolean; portfolioApproved: boolean; portfolioRejected: boolean;
  portfolioRejectReason?: string; examSampleCode?: string; trialSubmitted: boolean; trialAttempts: number;
  trialReviewStatus: PhotoReviewStatus | null; trialRejected: boolean; trialRejectReason?: string;
  sampleShippingMode?: ShippingMode; sampleTrackingNo?: string; samplePickupWindow?: string;
  samplePickupCode?: string; sampleShippedAt?: number; sampleWarehouse: WeaverSampleWarehouseAddressView | null;
  cooldownUntil?: number; canReapply: boolean;
}

export type WeaverReturnPayoutStage = "advance_unpaid" | "resale_unpaid" | "partial_paid" | "settled";

export interface WeaverIncomeEntryView {
  packageId: string; title: string; qty: number; craftFeeFen: Fen; status: OrderPackageStatus;
  paidCraftFeeFen?: Fen; returnPayoutStage?: WeaverReturnPayoutStage;
  signedAt?: number; settleEligibleAt?: number; updatedAt: number;
}

export interface WeaverStarterKitView {
  status: NonNullable<RecruitFunnelDoc["starterKitStatus"]>; trackingNo?: string; carrier?: string; shippedAt?: number; receivedAt?: number;
}

export interface WeaverDashboardResponse {
  user: WeaverDashboardSafeUserView; defaultAddress: WeaverSafeAddressView | null; funnel: WeaverDashboardFunnelView | null;
  account: { payableBalanceFen: Fen; pendingConfirmFen: Fen; monthEarnedFen: Fen };
  incomeEntries: WeaverIncomeEntryView[]; starterKit: WeaverStarterKitView | null;
  yarnSummary: { redeemableSkeins: number; minShipSkeins: number; savedYarnDraft: Record<string, number> };
  baseYarns: WeaverSafeYarnView[]; packages: WeaverDashboardPackageView[]; yarnClaims: WeaverSafeYarnClaimView[];
  recentCompletedStockQc: WeaverCompletedStockQcView[];
}

export type ReviewerSelfView = Pick<ReviewerAccountDoc, "_id" | "username" | "displayName" | "status" | "todayCount" | "todayDate" | "totalCount" | "exquisiteCount" | "passCount" | "rejectCount" | "createdAt" | "updatedAt">;
export interface ReviewerStatsView {
  todayDone: number; totalDone: number; exquisiteCount: number; passCount: number; rejectCount: number;
}
export interface ReviewerPendingReviewItemView {
  _id: string; scene: PhotoReviewDoc["scene"]; skuCode?: string; skuName?: string; itemsSummary?: string; customEmbroideryText?: string;
  photoSlots?: PhotoReviewDoc["photoSlots"]; photoFileIds: string[]; createdAt: number; slaDeadlineAt: number;
}
export type ReviewerBlindCardView = ReviewerPendingReviewItemView & { targetId: PhotoReviewDoc["targetId"] | "funnel_redacted"; status: PhotoReviewStatus };
export type ReviewerDecisionView = Pick<ReviewDecisionDoc, "_id" | "reviewId" | "reviewerId" | "reviewerName" | "skuCode" | "verdict" | "partTags" | "dwellMs" | "createdAt">;

export interface AuthContractMap {
  "auth.login": {
    req: { phoneCode?: string; phone?: string; nickname?: string };
    res: { user: ClientSafeUserView; created: boolean; mergedByPhone: boolean };
  };
}

export interface WeaverContractMap {
  "weaver.funnelStep1": {
    req: { province: string; city: string; ageConfirmed?: boolean; quizCorrectCount: number; portfolioPhotoFileIds: string[] };
    res: { passedQuizAndRegion: boolean; stage: RecruitFunnelStage; silentPool?: SilentPoolTier; reason?: string };
  };
  "weaver.unlockExamSample": { req: CloudEmptyPayload; res: WeaverSafeFunnelView };
  "weaver.submitTrialPhotos": {
    req: { frontPhotoFileId: string; sidePhotoFileId: string };
    res: { funnel: WeaverSafeFunnelView; reviewId: string };
  };
  "weaver.scheduleSampleShipment": {
    req: {
      mode: ShippingMode; pickupWindow?: string; trackingNo?: string; addressId?: string;
      contactName?: string; contactPhone?: string; province?: string; city?: string; district?: string; detail?: string;
    };
    res: { funnel: WeaverSafeFunnelView; trackingNo?: string; pickupCode?: string; taskId?: string; carrierCode?: string; addressId?: string };
  };
  "weaver.signContract": { req: { contractVersion?: string; dailyCapacityMin?: number }; res: WeaverDashboardSafeUserView };
  "weaver.confirmStarterKitReceived": { req: CloudEmptyPayload; res: WeaverSafeFunnelView };
  "weaver.dashboard": { req: CloudEmptyPayload; res: WeaverDashboardResponse };
  "weaver.saveBankCard": {
    req: { realName: string; bankName: string; bankCardNo: string };
    res: { weaverId: string; realName: string; bankName: string; bankCardLast4: string; bankCardMasked: string; verifyLevel: VerifyLevel };
  };
  "weaver.saveAddress": { req: CloudAddressInput; res: WeaverSafeAddressView };
  "weaver.reportTrackingNo": {
    req: { packageId: string; trackingNo: string; carrierCode?: string };
    res: { shipment: WeaverSafeShipmentView; labelVerifiedAt: number };
  };
  "weaver.verifyWaybillByTrackingNo": {
    req: { trackingNo: string; carrierCode?: string };
    res: { packageId: string; bagQrCode?: string; skuSummary: string; shipment: WeaverSafeShipmentView; labelVerifiedAt: number };
  };
  "weaver.reportCourierNoShow": {
    req: { packageId: string; reason?: string };
    res: { mode: "auto_reship_queued" | "escalated_to_admin"; expectedPickupText: string };
  };
  "weaver.resolveEarlyRefundChoice": {
    req: { packageId: string; choice: "release_new" | "keep_as_stock" };
    res: { status: "cancelled_full" | "cancelled_made"; stockRegistered: boolean; pendingQcForStock?: boolean };
  };
  "weaver.respondOffer": {
    req: { packageId: string; decision: "accept" | "reject" };
    res: { status: OrderPackageStatus; queueSeq?: number };
  };
  "weaver.getHeadPattern": {
    req: { packageId: string; skuCode?: string };
    res: { pattern: WeaverSafePatternView; patterns: WeaverSafePatternView[]; watermarkText: string; urlExpiresAt: number };
  };
  "weaver.getPatternSignedUrl": {
    req: { packageId: string; skuCode?: string };
    res: { pattern: WeaverSafePatternView; patterns: WeaverSafePatternView[]; signedUrls: Record<string, string>; watermarkText: string; urlExpiresAt: number };
  };
  "weaver.releaseOrder": { req: { packageId: string; reason?: string }; res: { penaltyApplied: number } };
  "weaver.submitFinishedWork": {
    req: {
      packageId: string; photoSlots: { frontOnScaleCard: string; sidePlumpness: string }; sealedPhotoFileId?: string;
      imageHashes?: string[]; bagStickerCode?: string; pickupWindow?: string;
      selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string;
    };
    res: { nextStatus: OrderPackageStatus; reviewId?: string; duplicateFlagged?: boolean; bagQrCode?: string; expectedPickupText?: string; dispatchEligibleAt?: number };
  };
  "weaver.sealAndSubmit": {
    req: {
      packageId: string; bagStickerCode: string; sealedPhotoFileId: string; pickupWindow?: string;
      selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string;
    };
    res: { status: OrderPackageStatus; bagQrCode?: string; expectedPickupText?: string; dispatchEligibleAt?: number };
  };
  "weaver.saveYarnDraft": {
    req: { items: Array<{ yarnCode: string; qty: number }> };
    res: { redeemableSkeins: number; savedYarnDraft: Record<string, number> };
  };
  "weaver.submitYarnClaim": {
    req: { sendAddrId: string; items: Array<{ yarnCode: string; qty: number }> };
    res: WeaverSafeYarnClaimView & { redeemableSkeins: number };
  };
  "weaver.cancelYarnClaim": { req: { claimId: string }; res: WeaverSafeYarnClaimView };
  "weaver.confirmYarnReceived": { req: { claimId: string; confirmPhotoFileId?: string }; res: WeaverSafeYarnClaimView };
  "weaver.setAcceptingOrders": {
    req: { acceptingOrders: boolean; pauseUntil?: number; restDays?: string[] };
    res: WeaverDashboardSafeUserView;
  };
  "weaver.requestExit": { req: CloudEmptyPayload; res: { refundedFen: Fen; wxRefundId?: string } };
  "weaver.submitTicket": { req: CloudTicketSubmitInput; res: WeaverSafeTicketView };
  "weaver.myTickets": { req: { limit?: number }; res: WeaverSafeTicketView[] };
}

export interface ReviewerContractMap {
  "reviewer.login": {
    req: { username: string; password: string };
    res: { token: string; expiresAt: number; reviewer: ReviewerSelfView };
  };
  "reviewer.listPending": {
    req: { limit?: number; reviewerToken?: string };
    res: { reviewer: ReviewerSelfView; stats: ReviewerStatsView & { pendingCount: number }; pendingReviews: ReviewerPendingReviewItemView[] };
  };
  "reviewer.getCard": {
    req: { reviewId: string; reviewerToken?: string };
    res: ReviewerBlindCardView;
  };
  "reviewer.decide": {
    req: { reviewId: string; verdict: ReviewVerdict; partTags?: string[]; dwellMs: number; reviewerToken?: string };
    res: { reviewStatus: PhotoReviewStatus; verdict: ReviewVerdict; decisionId: string };
  };
  "reviewer.listHistory": {
    req: { limit?: number; reviewerToken?: string };
    res: { reviewer: ReviewerSelfView; stats: ReviewerStatsView; decisions: ReviewerDecisionView[] };
  };
}
