import type { EnvStage } from "../envStage.ts";
import type {
  DoudianAddressTodoItem,
  DoudianDispatchGroupItem,
  DouyinLogisticsCsvRow,
  DouyinOrderCsvRow,
  DouyinRefundCsvRow,
  DouyinShippingBillInputRow,
  OrderFulfillmentCard,
} from "../doudian/types.ts";
import type {
  AddressDoc,
  DoudianAddrSyncState,
  ProductDoc,
  RegionCode,
  ReviewVerdict,
  ShippingMode,
  TicketDoc,
  WeaverPool,
} from "../schemas.ts";

export type CloudActionDomain =
  | "auth"
  | "weaver"
  | "reviewer"
  | "buyer"
  | "admin"
  | "system"
  | "webhook"
  | "cron";

export interface CloudActionMeta {
  readonly domain: CloudActionDomain;
  readonly readOnly: boolean;
}

export const CLOUD_ACTION_META = {
  "auth.login": { domain: "auth", readOnly: false },

  "weaver.funnelStep1": { domain: "weaver", readOnly: false },
  "weaver.unlockExamSample": { domain: "weaver", readOnly: false },
  "weaver.submitTrialPhotos": { domain: "weaver", readOnly: false },
  "weaver.scheduleSampleShipment": { domain: "weaver", readOnly: false },
  "weaver.signContract": { domain: "weaver", readOnly: false },
  "weaver.confirmStarterKitReceived": { domain: "weaver", readOnly: false },
  "weaver.dashboard": { domain: "weaver", readOnly: true },
  "weaver.saveBankCard": { domain: "weaver", readOnly: false },
  "weaver.saveAddress": { domain: "weaver", readOnly: false },
  "weaver.reportTrackingNo": { domain: "weaver", readOnly: false },
  "weaver.verifyWaybillByTrackingNo": { domain: "weaver", readOnly: false },
  "weaver.reportCourierNoShow": { domain: "weaver", readOnly: false },
  "weaver.resolveEarlyRefundChoice": { domain: "weaver", readOnly: false },
  "weaver.respondOffer": { domain: "weaver", readOnly: false },
  "weaver.getHeadPattern": { domain: "weaver", readOnly: true },
  "weaver.getPatternSignedUrl": { domain: "weaver", readOnly: true },
  "weaver.releaseOrder": { domain: "weaver", readOnly: false },
  "weaver.submitFinishedWork": { domain: "weaver", readOnly: false },
  "weaver.sealAndSubmit": { domain: "weaver", readOnly: false },
  "weaver.saveYarnDraft": { domain: "weaver", readOnly: false },
  "weaver.submitYarnClaim": { domain: "weaver", readOnly: false },
  "weaver.cancelYarnClaim": { domain: "weaver", readOnly: false },
  "weaver.confirmYarnReceived": { domain: "weaver", readOnly: false },
  "weaver.setAcceptingOrders": { domain: "weaver", readOnly: false },
  "weaver.requestExit": { domain: "weaver", readOnly: false },
  "weaver.submitTicket": { domain: "weaver", readOnly: false },
  "weaver.myTickets": { domain: "weaver", readOnly: true },

  "reviewer.login": { domain: "reviewer", readOnly: false },
  "reviewer.listPending": { domain: "reviewer", readOnly: true },
  "reviewer.getCard": { domain: "reviewer", readOnly: true },
  "reviewer.decide": { domain: "reviewer", readOnly: false },
  "reviewer.listHistory": { domain: "reviewer", readOnly: true },

  "buyer.listCatalog": { domain: "buyer", readOnly: true },
  "buyer.saveAddress": { domain: "buyer", readOnly: false },
  "buyer.checkSellability": { domain: "buyer", readOnly: true },
  "buyer.createOrder": { domain: "buyer", readOnly: false },
  "buyer.listOrders": { domain: "buyer", readOnly: true },
  "buyer.confirmReceipt": { domain: "buyer", readOnly: false },
  "buyer.requestRefund": { domain: "buyer", readOnly: false },
  "buyer.subscribeRestock": { domain: "buyer", readOnly: false },
  "buyer.submitTicket": { domain: "buyer", readOnly: false },
  "buyer.myTickets": { domain: "buyer", readOnly: true },

  "admin.login": { domain: "admin", readOnly: false },
  "admin.refreshSession": { domain: "admin", readOnly: false },
  "admin.issueDeviceSession": { domain: "admin", readOnly: false },
  "admin.listDeviceSessions": { domain: "admin", readOnly: true },
  "admin.revokeDeviceSession": { domain: "admin", readOnly: false },
  "admin.overview": { domain: "admin", readOnly: true },
  "admin.shipStarterKit": { domain: "admin", readOnly: false },
  "admin.funnelPassPortfolio": { domain: "admin", readOnly: false },
  "admin.funnelApproveContract": { domain: "admin", readOnly: false },
  "admin.funnelSampleInspect": { domain: "admin", readOnly: false },
  "admin.funnelReleaseWaitCapacity": { domain: "admin", readOnly: false },
  "admin.funnelPassTrialPhotos": { domain: "admin", readOnly: false },
  "admin.arbitratePhotoReview": { domain: "admin", readOnly: false },
  "admin.upsertReviewer": { domain: "admin", readOnly: false },
  "admin.listReviewers": { domain: "admin", readOnly: true },
  "admin.reassignManualHold": { domain: "admin", readOnly: false },
  "admin.releaseManualHold": { domain: "admin", readOnly: false },
  "admin.listTickets": { domain: "admin", readOnly: true },
  "admin.resolveTicket": { domain: "admin", readOnly: false },
  "admin.setConfig": { domain: "admin", readOnly: false },
  "admin.getConfig": { domain: "admin", readOnly: true },
  "admin.getSettingsSnapshot": { domain: "admin", readOnly: true },
  "admin.updateSettings": { domain: "admin", readOnly: false },
  "admin.generateBagStickers": { domain: "admin", readOnly: false },
  "admin.listWeaverUnusedBagStickers": { domain: "admin", readOnly: true },
  "admin.recordBagStickerReplenish": { domain: "admin", readOnly: false },
  "admin.confirmPackageSigned": { domain: "admin", readOnly: false },
  "admin.upsertWeaverProfile": { domain: "admin", readOnly: false },
  "admin.manageWeaverStatus": { domain: "admin", readOnly: false },
  "admin.liveSafeStockPlan": { domain: "admin", readOnly: true },
  "admin.previewDouyinCsv": { domain: "admin", readOnly: true },
  "admin.commitDouyinCsv": { domain: "admin", readOnly: false },
  "admin.holdPackage": { domain: "admin", readOnly: false },
  "admin.setAlertWebhook": { domain: "admin", readOnly: false },
  "admin.releaseCoolingPackage": { domain: "admin", readOnly: false },
  "admin.promoteWeaverPool": { domain: "admin", readOnly: false },
  "admin.syncWeaverDoudianAddress": { domain: "admin", readOnly: false },
  "admin.listDoudianDispatchQueue": { domain: "admin", readOnly: true },
  "admin.getCopilotStateSnapshot": { domain: "admin", readOnly: true },
  "admin.recordAutoReship": { domain: "admin", readOnly: false },
  "admin.recordAutoReshipCancelOnly": { domain: "admin", readOnly: false },
  "admin.recordSyncedDoudianFlags": { domain: "admin", readOnly: false },
  "admin.reconcileDouyinShippingBills": { domain: "admin", readOnly: false },
  "admin.lookupOrderFulfillmentCard": { domain: "admin", readOnly: true },
  "admin.batchLookupOrderFulfillmentCards": { domain: "admin", readOnly: true },
  "admin.reportDoudianAnomalies": { domain: "admin", readOnly: false },
  "admin.importDouyinLogistics": { domain: "admin", readOnly: false },
  "admin.resetCancelledDouyinPickup": { domain: "admin", readOnly: false },
  "admin.checkWeaverAddressDeletePreflight": { domain: "admin", readOnly: true },
  "admin.exportSupplierYarnCsv": { domain: "admin", readOnly: false },
  "admin.redownloadSupplierYarnCsv": { domain: "admin", readOnly: false },
  "admin.exportBankPayoutCsv": { domain: "admin", readOnly: false },
  "admin.redownloadBankPayoutCsv": { domain: "admin", readOnly: false },
  "admin.voidSettlementBatch": { domain: "admin", readOnly: false },
  "admin.confirmBankPayoutPaid": { domain: "admin", readOnly: false },
  "admin.resolveRefund": { domain: "admin", readOnly: false },
  "admin.recordDouyinReturnAtStation": { domain: "admin", readOnly: false },
  "admin.completeReturnStationResale": { domain: "admin", readOnly: false },
  "admin.recordPackageLogisticsLoss": { domain: "admin", readOnly: false },
  "admin.recordCourierClaimRecovery": { domain: "admin", readOnly: false },
  "admin.releaseAftersaleHold": { domain: "admin", readOnly: false },
  "admin.confirmDouyinPickupCancelled": { domain: "admin", readOnly: false },
  "admin.resolveInTransitReturn": { domain: "admin", readOnly: false },
  "admin.confirmPendingAftersaleRefund": { domain: "admin", readOnly: false },
  "admin.updateAftersaleReturnTracking": { domain: "admin", readOnly: false },
  "admin.upsertYarn": { domain: "admin", readOnly: false },
  "admin.upsertPatternModule": { domain: "admin", readOnly: false },
  "admin.upsertPattern": { domain: "admin", readOnly: false },
  "admin.upsertStyle": { domain: "admin", readOnly: false },
  "admin.bindStyleDoudianProduct": { domain: "admin", readOnly: false },
  "admin.upsertProduct": { domain: "admin", readOnly: false },
  "admin.listCatalogStudioAssets": { domain: "admin", readOnly: true },
  "admin.publishUnifiedCatalogItem": { domain: "admin", readOnly: false },
  "admin.listWeavers": { domain: "admin", readOnly: true },
  "admin.toggleStyleEnrollment": { domain: "admin", readOnly: false },
  "admin.getRecruitAdminState": { domain: "admin", readOnly: true },
  "admin.getAnalyticsSummary": { domain: "admin", readOnly: true },
  "admin.systemHealthCheck": { domain: "admin", readOnly: true },
  "admin.workstationHeartbeat": { domain: "admin", readOnly: false },
  "admin.listDeadLetters": { domain: "admin", readOnly: true },
  "admin.resolveDeadLetter": { domain: "admin", readOnly: false },

  "system.health": { domain: "system", readOnly: true },
  "webhook.wxpay": { domain: "webhook", readOnly: false },
  "webhook.kuaidi100": { domain: "webhook", readOnly: false },
  "cron.dispatchTick": { domain: "cron", readOnly: false },
  "cron.fiveMinuteWatchdog": { domain: "cron", readOnly: false },
  "cron.dailySettleAndReconcile": { domain: "cron", readOnly: false },
  "cron.dailyDueAndStockAlert": { domain: "cron", readOnly: false },
  "cron.weeklyGovernance": { domain: "cron", readOnly: false },
} as const satisfies Readonly<Record<string, CloudActionMeta>>;

export type SharedCloudActionName = keyof typeof CLOUD_ACTION_META;
export type WeaverCloudAction = "auth.login" | Extract<SharedCloudActionName, `weaver.${string}`>;
export type ReviewerCloudAction = Extract<SharedCloudActionName, `reviewer.${string}`>;
export type BuyerCloudAction = "auth.login" | Extract<SharedCloudActionName, `buyer.${string}`>;
export type AdminCloudAction = Extract<SharedCloudActionName, `admin.${string}`>;

export type ReadOnlyWeaverAction = {
  [K in SharedCloudActionName]: (typeof CLOUD_ACTION_META)[K] extends { readonly domain: "weaver"; readonly readOnly: true }
    ? K
    : never;
}[SharedCloudActionName];

export const READ_ONLY_WEAVER_ACTIONS: readonly ReadOnlyWeaverAction[] = Object.freeze(
  (Object.keys(CLOUD_ACTION_META) as SharedCloudActionName[]).filter(
    (action): action is ReadOnlyWeaverAction =>
      CLOUD_ACTION_META[action].domain === "weaver" && CLOUD_ACTION_META[action].readOnly,
  ),
);

export interface CloudAddressInput {
  addressId?: string;
  contactName: string;
  contactPhone?: string;
  province: string;
  city: string;
  district?: string;
  detail: string;
  isDefault?: boolean;
}

export interface CloudTicketSubmitInput {
  type?: string;
  relatedId?: string;
  content: string;
  photoFileIds?: string[];
}

export interface CloudEmptyPayload {
  [key: string]: never;
}

export interface CloudUnknownContract {
  req: Record<string, unknown>;
  res: unknown;
}

export interface CloudContractMap extends Record<SharedCloudActionName, { req: Record<string, unknown>; res: unknown }> {
  "auth.login": {
    req: { phoneCode?: string; phone?: string; nickname?: string };
    res: { user: Record<string, unknown>; created?: boolean; merged?: boolean };
  };

  "weaver.funnelStep1": {
    req: { province: string; city: string; ageConfirmed?: boolean; quizCorrectCount: number; portfolioPhotoFileIds: string[] };
    res: { passedQuizAndRegion?: boolean; reason?: string; [key: string]: unknown };
  };
  "weaver.unlockExamSample": {
    req: Record<string, unknown>;
    res: { stage: string; examSampleCode?: string; [key: string]: unknown };
  };
  "weaver.submitTrialPhotos": {
    req: { frontPhotoFileId: string; sidePhotoFileId: string };
    res: Record<string, unknown>;
  };
  "weaver.scheduleSampleShipment": {
    req: {
      mode: ShippingMode;
      pickupWindow?: string;
      trackingNo?: string;
      contactName?: string;
      contactPhone?: string;
      province?: string;
      city?: string;
      district?: string;
      detail?: string;
    };
    res: { addressId?: string; trackingNo?: string; pickupCode?: string; funnel?: Record<string, unknown>; [key: string]: unknown };
  };
  "weaver.signContract": {
    req: { contractVersion?: string; dailyCapacityMin?: number };
    res: Record<string, unknown>;
  };
  "weaver.confirmStarterKitReceived": {
    req: Record<string, unknown>;
    res: Record<string, unknown>;
  };
  "weaver.dashboard": {
    req: Record<string, unknown>;
    res: {
      user: Record<string, unknown>;
      defaultAddress: AddressDoc | null;
      funnel: Record<string, unknown> | null;
      account: { payableBalanceFen: number; pendingConfirmFen: number; monthEarnedFen: number };
      incomeEntries: Array<{ packageId: string; title: string; qty: number; craftFeeFen: number; status: string; signedAt?: number; settleEligibleAt?: number; updatedAt: number }>;
      starterKit: Record<string, unknown> | null;
      yarnSummary: { redeemableSkeins: number; minShipSkeins: number; savedYarnDraft: Record<string, number> };
      baseYarns: Array<Record<string, unknown>>;
      packages: Array<Record<string, unknown>>;
      yarnClaims: Array<Record<string, unknown>>;
    };
  };
  "weaver.saveBankCard": {
    req: { realName: string; bankName: string; bankCardNo: string };
    res: Record<string, unknown>;
  };
  "weaver.saveAddress": {
    req: CloudAddressInput & Record<string, unknown>;
    res: AddressDoc;
  };
  "weaver.reportTrackingNo": {
    req: { packageId: string; trackingNo: string; carrierCode?: string };
    res: Record<string, unknown>;
  };
  "weaver.verifyWaybillByTrackingNo": {
    req: { trackingNo: string; carrierCode?: string };
    res: { packageId: string; bagQrCode?: string; skuSummary?: string; aftersaleState?: string; [key: string]: unknown };
  };
  "weaver.reportCourierNoShow": {
    req: { packageId: string; reason?: string };
    res: { mode?: string; expectedPickupText?: string; [key: string]: unknown };
  };
  "weaver.resolveEarlyRefundChoice": {
    req: { packageId: string; choice: "release_new" | "keep_as_stock" };
    res: { stockRegistered?: boolean; [key: string]: unknown };
  };
  "weaver.respondOffer": {
    req: { packageId: string; decision: "accept" | "reject" };
    res: { status?: string; [key: string]: unknown };
  };
  "weaver.getHeadPattern": {
    req: { packageId: string; skuCode?: string };
    res: { pattern?: Record<string, unknown>; patterns: Array<Record<string, unknown>>; watermarkText: string; urlExpiresAt: number; [key: string]: unknown };
  };
  "weaver.getPatternSignedUrl": {
    req: { packageId: string; skuCode?: string };
    res: { patterns: Array<Record<string, unknown>>; signedUrls: Record<string, string>; watermarkText: string; urlExpiresAt: number; [key: string]: unknown };
  };
  "weaver.releaseOrder": {
    req: { packageId: string; reason?: string };
    res: Record<string, unknown>;
  };
  "weaver.submitFinishedWork": {
    req: {
      packageId: string;
      photoSlots: { frontOnScaleCard: string; sidePlumpness: string };
      sealedPhotoFileId?: string;
      imageHashes?: string[];
      bagStickerCode?: string;
      pickupWindow?: string;
      selfDropoffTrackingNo?: string;
      selfDropoffCarrierCode?: string;
    };
    res: { nextStatus?: string; status?: string; reviewId?: string; stockRegistered?: boolean; expectedPickupText?: string; [key: string]: unknown };
  };
  "weaver.sealAndSubmit": {
    req: {
      packageId: string;
      bagStickerCode: string;
      sealedPhotoFileId: string;
      pickupWindow?: string;
      selfDropoffTrackingNo?: string;
      selfDropoffCarrierCode?: string;
    };
    res: { nextStatus?: string; status?: string; expectedPickupText?: string; [key: string]: unknown };
  };
  "weaver.saveYarnDraft": {
    req: { items: Array<{ yarnCode: string; qty: number }> };
    res: Record<string, unknown>;
  };
  "weaver.submitYarnClaim": {
    req: { sendAddrId: string; items: Array<{ yarnCode: string; qty: number }> };
    res: { redeemableSkeins: number; [key: string]: unknown };
  };
  "weaver.cancelYarnClaim": {
    req: { claimId: string };
    res: Record<string, unknown>;
  };
  "weaver.confirmYarnReceived": {
    req: { claimId: string; confirmPhotoFileId?: string };
    res: Record<string, unknown>;
  };
  "weaver.setAcceptingOrders": {
    req: { acceptingOrders: boolean; pauseUntil?: number; restDays?: string[] };
    res: Record<string, unknown>;
  };
  "weaver.requestExit": {
    req: Record<string, unknown>;
    res: Record<string, unknown>;
  };
  "weaver.submitTicket": {
    req: CloudTicketSubmitInput & Record<string, unknown>;
    res: TicketDoc;
  };
  "weaver.myTickets": {
    req: { limit?: number };
    res: TicketDoc[];
  };

  "reviewer.login": {
    req: { username: string; password: string };
    res: { token: string; expiresAt: number; reviewer: Record<string, unknown> };
  };
  "reviewer.listPending": {
    req: { limit?: number; reviewerToken?: string };
    res: { pendingReviews: Array<Record<string, unknown>>; stats?: Record<string, unknown>; [key: string]: unknown };
  };
  "reviewer.getCard": {
    req: { reviewId: string; reviewerToken?: string };
    res: Record<string, unknown>;
  };
  "reviewer.decide": {
    req: { reviewId: string; verdict: ReviewVerdict; partTags?: string[]; dwellMs: number; reviewerToken?: string };
    res: Record<string, unknown>;
  };
  "reviewer.listHistory": {
    req: { limit?: number; reviewerToken?: string };
    res: Record<string, unknown>;
  };

  "buyer.listCatalog": {
    req: { includeSellability?: boolean };
    res: {
      products: ProductDoc[];
      readyStockBySku: Record<string, number>;
      sellabilityByProductId?: Record<string, { sellable: boolean; availableReadyUnits: number; reason?: string }>;
    };
  };
  "buyer.saveAddress": {
    req: CloudAddressInput & Record<string, unknown>;
    res: AddressDoc;
  };
  "buyer.checkSellability": {
    req: { productId: string; qty?: number };
    res: { sellable: boolean; availableReadyUnits?: number; reason?: string; [key: string]: unknown };
  };
  "buyer.createOrder": {
    req: { productId: string; receiverAddrId: string; qty?: number; referrerCreatorId?: string; idempotencyKey?: string };
    res: { order: Record<string, unknown>; payment: Record<string, unknown>; prepay: { prepayId: string; payParams: Record<string, unknown> }; [key: string]: unknown };
  };
  "buyer.listOrders": {
    req: { limit?: number };
    res: { orders: Array<Record<string, unknown>>; defaultAddress: AddressDoc | null };
  };
  "buyer.confirmReceipt": {
    req: { packageId: string; orderId?: string };
    res: Record<string, unknown>;
  };
  "buyer.requestRefund": {
    req: { orderId: string; reason?: string; trigger?: "buyer_pre_dispatch" | "buyer_in_making" | "buyer_return_7d" | "quality_defect" | "logistics_loss" };
    res: Record<string, unknown>;
  };
  "buyer.subscribeRestock": {
    req: { productId: string };
    res: Record<string, unknown>;
  };
  "buyer.submitTicket": {
    req: CloudTicketSubmitInput & Record<string, unknown>;
    res: TicketDoc;
  };
  "buyer.myTickets": {
    req: { limit?: number };
    res: TicketDoc[];
  };

  "admin.login": {
    req: { passcode: string; operatorSub?: string; rememberDevice?: boolean; deviceLabel?: string; deviceType?: "win11_helper" | "chrome_ext" };
    res: { token: string; expiresAt: number; deviceId?: string; refreshToken?: string; refreshExpiresAt?: number; [key: string]: unknown };
  };
  "admin.refreshSession": {
    req: { deviceId: string; refreshToken: string };
    res: { token: string; expiresAt: number; refreshToken: string; refreshExpiresAt: number; deviceId: string };
  };
  "admin.issueDeviceSession": {
    req: { deviceLabel?: string; deviceType?: "win11_helper" | "chrome_ext" };
    res: { deviceId: string; deviceLabel: string; deviceType: "win11_helper" | "chrome_ext"; refreshToken: string; refreshExpiresAt: number; [key: string]: unknown };
  };
  "admin.listDeviceSessions": {
    req: Record<string, unknown>;
    res: Array<{ deviceId: string; name: string; deviceType: "win11_helper" | "chrome_ext"; active: boolean; revoked: boolean; issuedAt: number; expiresAt: number; lastSeenAt: number }>;
  };
  "admin.revokeDeviceSession": {
    req: { deviceId?: string; revokeAllActive?: boolean; keepDeviceId?: string };
    res: { revoked: boolean; deviceId?: string; revokedCount?: number; revokedDeviceIds?: string[]; keptDeviceId?: string };
  };
  "admin.overview": {
    req: Record<string, unknown>;
    res: {
      envStage?: EnvStage;
      currentMonthSalesFen?: number;
      doudianDispatchGroups?: DoudianDispatchGroupItem[];
      [key: string]: unknown;
    };
  };
  "admin.shipStarterKit": CloudUnknownContract;
  "admin.funnelPassPortfolio": CloudUnknownContract;
  "admin.funnelApproveContract": CloudUnknownContract;
  "admin.funnelSampleInspect": CloudUnknownContract;
  "admin.funnelReleaseWaitCapacity": CloudUnknownContract;
  "admin.funnelPassTrialPhotos": CloudUnknownContract;
  "admin.arbitratePhotoReview": CloudUnknownContract;
  "admin.upsertReviewer": CloudUnknownContract;
  "admin.listReviewers": CloudUnknownContract;
  "admin.reassignManualHold": CloudUnknownContract;
  "admin.releaseManualHold": CloudUnknownContract;
  "admin.listTickets": CloudUnknownContract;
  "admin.resolveTicket": CloudUnknownContract;
  "admin.setConfig": {
    req: { key: string; value: Record<string, unknown> };
    res: Record<string, unknown>;
  };
  "admin.getConfig": {
    req: { key: string };
    res: Record<string, unknown> | null;
  };
  "admin.getSettingsSnapshot": {
    req: Record<string, unknown>;
    res: {
      doudian?: Record<string, unknown>;
      dispatch?: Record<string, unknown>;
      yarn?: Record<string, unknown>;
      settlementPolicy?: Record<string, unknown>;
      finance?: Record<string, unknown>;
      payment?: Record<string, unknown>;
      authMigration?: Record<string, unknown>;
      warehouse?: Record<string, unknown>;
      legal?: Record<string, unknown>;
      alertWebhook?: { hasUrl?: boolean; enabled?: boolean; [key: string]: unknown };
      [key: string]: unknown;
    };
  };
  "admin.updateSettings": {
    req: Record<string, unknown>;
    res: Record<string, unknown>;
  };
  "admin.generateBagStickers": CloudUnknownContract;
  "admin.listWeaverUnusedBagStickers": CloudUnknownContract;
  "admin.recordBagStickerReplenish": CloudUnknownContract;
  "admin.confirmPackageSigned": CloudUnknownContract;
  "admin.upsertWeaverProfile": CloudUnknownContract;
  "admin.manageWeaverStatus": CloudUnknownContract;
  "admin.liveSafeStockPlan": {
    req: { horizonDays?: number; doudianShopId?: string; shareWeights?: Record<string, number> };
    res: Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number; taxBrake?: Record<string, unknown> }>;
  };
  "admin.previewDouyinCsv": {
    req: { orderRows: DouyinOrderCsvRow[]; refundRows?: DouyinRefundCsvRow[]; confirmZeroRefundsToday?: boolean };
    res: { valid: boolean; blockingErrors: string[]; validOrderCount: number; [key: string]: unknown };
  };
  "admin.commitDouyinCsv": {
    req: {
      orderRows: DouyinOrderCsvRow[];
      refundRows?: DouyinRefundCsvRow[];
      confirmZeroRefundsToday?: boolean;
      autoDispatchNow?: boolean;
      skipCoolingOff?: boolean;
      dispatchableAtMs?: number;
      saleMode?: "presale" | "spot";
      closedRefundExternalIds?: string[];
      closedRefundEntries?: Array<{ externalOrderId: string; parentExternalOrderId?: string }>;
      maxSingleCustomerMin?: number;
      doudianShopId?: string;
      enableEarlyMakeRefundChoice?: boolean;
    };
    res: {
      createdPackages: number;
      mergedOrders: number;
      cancelledPreMake: number;
      autoDispatchedCount?: number;
      cancelPickupPendingPackageIds?: string[];
      [key: string]: unknown;
    };
  };
  "admin.holdPackage": CloudUnknownContract;
  "admin.setAlertWebhook": {
    req: { url?: string; enabled?: boolean };
    res: { enabled: boolean; hasUrl: boolean; [key: string]: unknown };
  };
  "admin.releaseCoolingPackage": CloudUnknownContract;
  "admin.promoteWeaverPool": {
    req: { userId: string; pool: WeaverPool; doudianShopId?: string; markSynced?: boolean };
    res: Record<string, unknown>;
  };
  "admin.syncWeaverDoudianAddress": {
    req: { userId: string; state: DoudianAddrSyncState; doudianShopId?: string; fallbackCarrierTag?: string; markAddressDeleted?: boolean };
    res: Record<string, unknown>;
  };
  "admin.listDoudianDispatchQueue": {
    req: { doudianShopId?: string; onlyEligibleNow?: boolean };
    res: { groups: DoudianDispatchGroupItem[]; addressTodos: DoudianAddressTodoItem[] };
  };
  "admin.getCopilotStateSnapshot": {
    req: { doudianShopId?: string };
    res: {
      addressTodos: DoudianAddressTodoItem[];
      addressDeletionTodos: Array<Record<string, unknown>>;
      doudianSettings: Record<string, unknown>;
      [key: string]: unknown;
    };
  };
  "admin.recordAutoReship": {
    req: {
      packageId: string;
      failedCarrierCode?: string;
      newTrackingNo: string;
      newCarrierCode?: string;
      courierName?: string;
      courierPhone?: string;
      stationPhone?: string;
    };
    res: { shipment: Record<string, unknown>; carrierAutoBlocked?: string; [key: string]: unknown };
  };
  "admin.recordAutoReshipCancelOnly": {
    req: { packageId: string; failedCarrierCode?: string; expectedTrackingNo?: string; reason?: string };
    res: { shipment: Record<string, unknown>; carrierAutoBlocked?: string; [key: string]: unknown };
  };
  "admin.recordSyncedDoudianFlags": {
    req: { items: Array<{ packageId: string; flagColor: "none" | "yellow" | "red" | "green" }> };
    res: { updatedCount: number };
  };
  "admin.reconcileDouyinShippingBills": {
    req: { bills: DouyinShippingBillInputRow[]; tolerateNegativeNet?: boolean };
    res: { updatedCount: number; notFoundTrackingNos: string[]; casConflictTrackingNos?: string[]; skippedReversalCount?: number; negativeNetTrackingNos?: string[] };
  };
  "admin.lookupOrderFulfillmentCard": {
    req: { externalOrderId: string };
    res: OrderFulfillmentCard;
  };
  "admin.batchLookupOrderFulfillmentCards": {
    req: { externalOrderIds?: string[] };
    res: { cards: Record<string, OrderFulfillmentCard> };
  };
  "admin.reportDoudianAnomalies": {
    req: {
      items: Array<{
        externalOrderId: string;
        parentExternalOrderId?: string;
        trackingNo?: string;
        carrierCode?: string;
        anomalyTypes: string[];
        anomalyDesc?: string;
      }>;
    };
    res: { ticketsCreated: number; ticketsSkippedExisting: number; logisticsSynced: number };
  };
  "admin.importDouyinLogistics": {
    req: { rows?: DouyinLogisticsCsvRow[] };
    res: {
      pickupScheduledUpdated: number;
      shippedUpdated: number;
      signedUpdated: number;
      mergedDuplicatesCount: number;
      [key: string]: unknown;
    };
  };
  "admin.resetCancelledDouyinPickup": {
    req: { packageId?: string; trackingNo?: string; reason?: string };
    res: { packageId: string; alreadyReset: boolean; voidedTrackingNo?: string; [key: string]: unknown };
  };
  "admin.checkWeaverAddressDeletePreflight": {
    req: { userId?: string; weaverNo?: string; doudianShopId?: string; allowDirtyAddressReplace?: boolean };
    res: { userId: string; weaverNo?: string; userExists: boolean; canDelete: boolean; reason?: string; inFlightPackageIds: string[]; [key: string]: unknown };
  };
  "admin.exportSupplierYarnCsv": CloudUnknownContract;
  "admin.redownloadSupplierYarnCsv": CloudUnknownContract;
  "admin.exportBankPayoutCsv": CloudUnknownContract;
  "admin.redownloadBankPayoutCsv": CloudUnknownContract;
  "admin.voidSettlementBatch": CloudUnknownContract;
  "admin.confirmBankPayoutPaid": CloudUnknownContract;
  "admin.resolveRefund": CloudUnknownContract;
  "admin.recordDouyinReturnAtStation": CloudUnknownContract;
  "admin.completeReturnStationResale": CloudUnknownContract;
  "admin.recordPackageLogisticsLoss": CloudUnknownContract;
  "admin.recordCourierClaimRecovery": CloudUnknownContract;
  "admin.releaseAftersaleHold": CloudUnknownContract;
  "admin.confirmDouyinPickupCancelled": {
    req: { packageId: string; outcome: "cancelled" | "already_picked_up" | "cancel_failed"; reason?: string };
    res: { package: Record<string, unknown>; [key: string]: unknown };
  };
  "admin.resolveInTransitReturn": CloudUnknownContract;
  "admin.confirmPendingAftersaleRefund": CloudUnknownContract;
  "admin.updateAftersaleReturnTracking": CloudUnknownContract;
  "admin.upsertYarn": CloudUnknownContract;
  "admin.upsertPatternModule": CloudUnknownContract;
  "admin.upsertPattern": CloudUnknownContract;
  "admin.upsertStyle": CloudUnknownContract;
  "admin.bindStyleDoudianProduct": {
    req: { skuCode: string; doudianProductId?: string; autoSyncDoudianStock?: boolean };
    res: Record<string, unknown>;
  };
  "admin.upsertProduct": CloudUnknownContract;
  "admin.listCatalogStudioAssets": {
    req: Record<string, unknown>;
    res: { styles?: Array<Record<string, unknown>>; products?: Array<Record<string, unknown>>; [key: string]: unknown };
  };
  "admin.publishUnifiedCatalogItem": CloudUnknownContract;
  "admin.listWeavers": CloudUnknownContract;
  "admin.toggleStyleEnrollment": CloudUnknownContract;
  "admin.getRecruitAdminState": {
    req: Record<string, unknown>;
    res: { activeRecruitRegions?: RegionCode[]; [key: string]: unknown };
  };
  "admin.getAnalyticsSummary": {
    req: { refresh?: boolean };
    res: Record<string, unknown>;
  };
  "admin.systemHealthCheck": {
    req: Record<string, unknown>;
    res: { ok?: boolean; envStage: EnvStage; envId?: string; [key: string]: unknown };
  };
  "admin.workstationHeartbeat": {
    req: {
      shopId?: string;
      phase?: string;
      autopilotEnabled?: boolean;
      running?: boolean;
      riskPaused?: boolean;
      riskReason?: string;
      criticalHaltReason?: string;
      hasAlertWebhook?: boolean;
      pendingHumanConfirmCount?: number;
      pendingHumanConfirmOldestAt?: number;
      alertDeliveryFailed?: boolean;
      alertDeliveryError?: string;
    };
    res: {
      ok: true;
      shopId: string;
      lastHeartbeatAt: number;
      pendingCancelPickupCount: number;
      pendingCancelPickupPackageIds: string[];
      cloudCron: { fiveMinuteWatchdogLastOkAt: number | null; dispatchTickLastOkAt: number | null };
    };
  };
  "admin.listDeadLetters": {
    req: { limit?: number };
    res: { items: Array<Record<string, unknown>>; count: number };
  };
  "admin.resolveDeadLetter": {
    req: { id: string; note?: string };
    res: Record<string, unknown>;
  };

  "system.health": {
    req: Record<string, unknown>;
    res: { ok: true; service: "wxtz-api"; envStage: EnvStage; envId?: string; collections: number };
  };
  "webhook.wxpay": CloudUnknownContract;
  "webhook.kuaidi100": CloudUnknownContract;
  "cron.dispatchTick": {
    req: { maxWaitingPerTick?: number };
    res: Record<string, unknown>;
  };
  "cron.fiveMinuteWatchdog": CloudUnknownContract;
  "cron.dailySettleAndReconcile": {
    req: { forceFullScan?: boolean };
    res: Record<string, unknown>;
  };
  "cron.dailyDueAndStockAlert": CloudUnknownContract;
  "cron.weeklyGovernance": CloudUnknownContract;
}

export type CloudActionInput<A extends SharedCloudActionName> = CloudContractMap[A]["req"];
export type CloudActionOutput<A extends SharedCloudActionName> = CloudContractMap[A]["res"];

export function formatFenToYuanText(fen: number | undefined | null): string {
  return (typeof fen === "number" && Number.isFinite(fen) ? fen / 100 : 0).toFixed(2);
}

export function normalizeCnPhoneDigits(raw: string): string {
  const digits = String(raw || "").replace(/\D+/g, "");
  return (digits.length === 13 && digits.startsWith("86") ? digits.slice(2) : digits).slice(0, 11);
}

export function isWeChatUserCancelError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const rec = err as Record<string, unknown>;
  return String(rec.errMsg ?? rec.message ?? "").toLowerCase().includes("cancel");
}
