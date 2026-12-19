import type { EnvStage } from "../envStage.ts";
import type {
  ChannelDriverKind,
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  DoudianListingDraftSpec,
  DoudianPublishAction,
  DoudianShipMode,
  TaxBrakeStockResult,
} from "../channelPort.ts";
import type { PatternValidationWarning } from "../crochetValidator.ts";
import type {
  DoudianAddressTodoItem,
  DoudianDispatchGroupItem,
  DouyinLogisticsCsvRow,
  DouyinOrderCsvRow,
  DouyinRefundCsvRow,
  DouyinShippingBillInputRow,
  ExpectedSenderAddress,
  OrderFulfillmentCard,
} from "../doudian/types.ts";
import type { Fen, YarnBomEntry } from "../money.ts";
import type {
  AddressDoc,
  DispatchOfferDoc,
  DoudianAddrSyncState,
  NotificationDoc,
  OrderDoc,
  OrderPackageDoc,
  PatternDoc,
  PatternModuleDoc,
  PatternStep,
  PaymentDoc,
  PhotoReviewDoc,
  ProductDoc,
  RecruitFunnelDoc,
  RefundDoc,
  RegionCode,
  ReviewDecisionDoc,
  ReviewerAccountDoc,
  ReviewVerdict,
  SettlementBatchDoc,
  ShipmentDoc,
  ShippingMode,
  SilentPoolTier,
  StyleDoc,
  StyleEnrollmentDoc,
  SystemConfigDoc,
  TicketDoc,
  UserDoc,
  VerifyLevel,
  WeaverPool,
  YarnCatalogDoc,
  YarnClaimDoc,
} from "../schemas.ts";
import type { DoudianInternalFlagColor } from "../shippingSchedule.ts";
import type {
  OrderPackageStatus,
  PhotoReviewStatus,
  RecruitFunnelStage,
  RefundStatus,
  ShipmentStatus,
  TicketStatus,
} from "../status.ts";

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
  voiceFileId?: string;
}

export interface CloudEmptyPayload {
  [key: string]: never;
}

export type ClientSafeUserView = Omit<UserDoc, "bankCardEncrypted" | "idCardHash"> & {
  hasBankCard: boolean; bankCardMasked?: string;
};

export type WeaverDashboardSafeUserView = Omit<
  ClientSafeUserView,
  "buyerOpenid" | "weaverOpenid" | "unionid" | "legacyBuyerOpenids" | "legacyWeaverOpenids" | "legacyUnionids" | "poolTier"
>;

export type WeaverSafeYarnView = Omit<YarnCatalogDoc, "supplierId" | "supplierSkuCode" | "unitCostFen">;
export type WeaverSafePackageBaseView = Omit<OrderPackageDoc, "buyerUserId" | "mergeKey">;

export interface WeaverShipmentPreviewView {
  status: ShipmentStatus; trackingNo?: string; carrierCode?: string; pickupCode?: string;
  courierName?: string; courierPhone?: string; stationPhone?: string; expectedPickupText?: string;
  dispatchEligibleAt?: number; reshipRequestedAt?: number; autoReshipCount?: number; labelVerifiedAt?: number;
}

export interface WeaverDashboardPackageView extends WeaverSafePackageBaseView {
  shipmentPreview?: WeaverShipmentPreviewView; offerExpireAt?: number;
  latestRejectPartTags?: string[]; latestRejectReason?: string;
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

export interface WeaverIncomeEntryView {
  packageId: string; title: string; qty: number; craftFeeFen: Fen; status: OrderPackageStatus;
  signedAt?: number; settleEligibleAt?: number; updatedAt: number;
}

export interface WeaverStarterKitView {
  status: NonNullable<RecruitFunnelDoc["starterKitStatus"]>; trackingNo?: string; carrier?: string; shippedAt?: number; receivedAt?: number;
}

export interface WeaverDashboardResponse {
  user: WeaverDashboardSafeUserView; defaultAddress: AddressDoc | null; funnel: WeaverDashboardFunnelView | null;
  account: { payableBalanceFen: Fen; pendingConfirmFen: Fen; monthEarnedFen: Fen };
  incomeEntries: WeaverIncomeEntryView[]; starterKit: WeaverStarterKitView | null;
  yarnSummary: { redeemableSkeins: number; minShipSkeins: number; savedYarnDraft: Record<string, number> };
  baseYarns: WeaverSafeYarnView[]; packages: WeaverDashboardPackageView[]; yarnClaims: YarnClaimDoc[];
}

export type ClientSafeReviewerView = Omit<ReviewerAccountDoc, "passwordHash">;

export interface ReviewerStatsView {
  todayDone: number; totalDone: number; exquisiteCount: number; passCount: number; rejectCount: number;
}

export interface ReviewerPendingReviewItemView {
  _id: string; scene: PhotoReviewDoc["scene"]; skuCode?: string; skuName?: string; customEmbroideryText?: string;
  photoSlots?: PhotoReviewDoc["photoSlots"]; photoFileIds: string[]; createdAt: number; slaDeadlineAt: number;
}

export interface BuyerOrderHistoryItemView {
  order: OrderDoc; packageId?: string; packageStatus?: OrderPackageStatus; dueAt?: number; shippedAt?: number;
  signedAt?: number; trackingNo?: string; carrierCode?: string; shipmentStatus?: ShipmentStatus;
  prepayPayParams?: Record<string, string>; prepayCreatedAt?: number;
  latestRefund?: Pick<RefundDoc, "_id" | "status" | "trigger" | "amountFen" | "createdAt" | "completedAt">;
}

export interface DeadLetterItemView {
  id: string; service: string; operation: string; targetId?: string; errorMessage: string; retryCount: number;
  status: "open" | "resolved"; payload?: Record<string, unknown>; createdAt: number; updatedAt: number;
  resolvedBy?: string; resolvedAt?: number; resolutionNote?: string;
}

export type HealthCheckSeverityView = "green" | "yellow" | "red";
export interface HealthCheckItemView { status: HealthCheckSeverityView; summary: string; metrics: Record<string, unknown> }

export interface AdminHealthCheckResponse {
  healthy: boolean; status: HealthCheckSeverityView; checkedAt: number;
  checks: {
    ledgerReconcile: HealthCheckItemView; cloudCrons: HealthCheckItemView; deadLetters: HealthCheckItemView;
    manualBacklog: HealthCheckItemView; analyticsFreshness: HealthCheckItemView; doudianSlots: HealthCheckItemView;
    taxHeadroom: HealthCheckItemView; workstationHeartbeat: HealthCheckItemView;
  };
  envStage: EnvStage; envId?: string;
}

export interface BagStickerBatchResultView {
  batchId: string; weaverId: string; weaverNo: string; createdCount: number; skippedCount: number; codes: string[]; csvContent: string;
}

export interface DispatchPoolTickResultView {
  promotedConfirming: number; dispatchedCount: number; movedToManualHold: number;
  outsideDispatchWindow?: boolean; lockContended?: boolean;
}

export interface DouyinCommitResultView {
  createdPackages: number; mergedOrders: number; cancelledPreMake: number; cancelledInMake: number;
  earlyRefundChoiceQueued: number; heldForRiskReview: number; pendingReviewHeld: number; autoUnfrozenCount: number;
  cancelPickupPendingPackageIds: string[]; inTransitInterceptPackageIds: string[]; signedReturnPendingPackageIds: string[];
  pickupScheduledUpdated: number; shippedUpdated: number; signedUpdated: number; needsAdminRefundExternalIds: string[];
  skippedOrderErrors?: Array<{ externalOrderId: string; parentExternalOrderId?: string; reason: string }>;
}

export interface AdminWeaverListItemView {
  userId: string; weaverNo: string; name: string; region: string; pool: WeaverPool; shippingMode: ShippingMode;
  doudianShopId: string; doudianAddrSyncState: DoudianAddrSyncState; doudianAddressAlias: string;
  creditScore: number; acceptingOrders: boolean; inHandCount: number; completedCount: number;
  certifiedStyles: string[]; smartAddr: string;
}

export type UpsertWeaverProfileContractInput = {
  userId?: string; phone: string; realName: string; nickname?: string; weaverNo: string;
  regionCode?: RegionCode; pool?: WeaverPool; doudianShopId?: string; doudianAddrSyncState?: DoudianAddrSyncState;
  shippingMode?: ShippingMode; acceptingOrders?: boolean; dailyCapacityMin?: number; creditScore?: number;
  bankName?: string; bankCardNo?: string; tags?: string[];
  sendAddress: { contactName?: string; contactPhone?: string; province: string; city: string; district?: string; detail: string };
  stockBySku?: Record<string, number>;
};

export type UpsertYarnContractInput = {
  _id: string; name: string; brand?: string; itemType: "yarn" | "accessory_kit" | "material_pack";
  isBase12?: boolean; isMaterialPack?: boolean; packItems?: Array<{ yarnCode: string; qty: number }>;
  unitWeightG: number; unitCostFen: number; supplierId?: string; supplierSkuCode: string;
  status?: "active" | "out_of_stock" | "archived";
};

export type UpsertPatternModuleContractInput = {
  _id: string; name: string; category: "body" | "head" | "outfit" | "accessory" | "joint";
  standardMin: number; yarnBom: YarnBomEntry[]; extraAccessoryCostFen?: number; steps: PatternStep[];
  authorUserId?: string; status?: "draft" | "approved" | "archived";
};

export type UpsertPatternContractInput = {
  _id?: string; skuCode: string; version?: number; sourceModuleIds?: string[];
  parts?: Array<{ partName: string; moduleId?: string; steps: PatternStep[] }>;
  colorSlotOverridesByModule?: Record<string, Record<string, string>>;
  authorUserId?: string; copyrightDocId?: string; status?: "draft" | "approved";
};

export type UpsertStyleContractInput = {
  _id?: string; skuCode?: string; name: string; riskClass?: "core" | "trial"; standardMin: number; patternId: string;
  yarnBom: YarnBomEntry[]; wasteRateBp?: number; extraAccessoryCostFen?: number; yarnPoolAccrualFen: number;
  craftFeeFen: number; weaverShipShareFen?: number; ownerType?: "platform" | "creator"; creatorUserId?: string;
  tutorialVideoUrl?: string; qcOwner?: "reviewer_or_admin" | "creator_led"; royaltyFen?: number; creatorQcFeeFen?: number;
  trafficCommissionBp?: number; requiresEnrollment?: boolean; enrollmentQuota?: number; enrollmentMinOrderCount?: number;
  licenseDocId?: string; doudianProductId?: string; autoSyncDoudianStock?: boolean; isZeroProfitSku?: boolean;
  customCraftBonusFen?: number; status?: "draft" | "active" | "archived";
};

export type UpsertProductContractInput = {
  _id?: string; skuCode: string; saleType?: "made_to_order" | "ready_stock"; title: string;
  coverFileIds?: string[]; detailFileIds?: string[]; priceFen: number; buyerShipFeeFen?: number;
  etaText?: string; sortOrder?: number; isOnSale?: boolean;
};

export type PublishUnifiedCatalogItemContractInput = {
  skuCode: string; name?: string; title: string; patternId: string; standardMin?: number; yarnBom?: YarnBomEntry[];
  wasteRateBp?: number; extraAccessoryCostFen?: number; craftFeeFen: number; yarnPoolAccrualFen: number;
  weaverShipShareFen?: number; platformOverheadFen?: number; priceFen: number; buyerShipFeeFen?: number;
  saleType?: "made_to_order" | "ready_stock"; shipMode?: DoudianShipMode; enableCustomEmbroiderySku?: boolean;
  customEmbroideryExtraFen?: number; coverFileIds?: string[]; detailFileIds?: string[]; mainImagePaths?: string[];
  detailImagePaths?: string[]; etaText?: string; sortOrder?: number; isOnSale?: boolean; productId?: string;
  templateProductId?: string; leafCategoryId?: string; publishAction?: DoudianPublishAction;
  riskClass?: "core" | "trial"; requiresEnrollment?: boolean; doudianProductId?: string;
  autoSyncDoudianStock?: boolean; isZeroProfitSku?: boolean; customCraftBonusFen?: number;
  isCreatorCollab?: boolean; creatorName?: string; royaltyFen?: number; trafficCommissionBp?: number;
  horizonDays?: number; doudianShopId?: string;
};

export interface AdminSettingsSnapshotView {
  doudian: { driver: ChannelDriverKind; shipPolicy: "dual" | "single" | "manual"; presaleCoolMin: number; spotCoolMin: number };
  dispatch: {
    dispatchStart: string; dispatchEnd: string; reviewSlaHours: number;
    miniappHorizonDays: number; douyinHorizonDays: number; cancelFreeHours: number;
    stallPingHours: number; stallReclaimHours: number; stockClearDays: number; offerWindowMin: number;
  };
  yarn: { skeinRedeemUnitFen: number; minShipSkeins: number; shippingFeeFen: number; shippingFeeInProvFen: number; shippingFeeCrossProvFen: number };
  settlementPolicy: { douyinReturnAdvanceBp: number };
  entity: {
    legalEntityId: string; activeMchId: string; oldMchId: string; newMchId: string;
    selfShipReimbFen: number; allowOpenidRebind: boolean; allowUnionidRebind: boolean;
    currentMonthSalesFen: number; monthlyRevenueTaxAlertFen: number; taxBrakeFen: number;
    solePropMonthlyCeilingFen: number; d1SlotsUsed: number; d2SlotsUsed: number; doudianSlotLimit: number;
  };
  warehouse: { contactName: string; contactPhone: string; province: string; city: string; district: string; detail: string; returnAddr: string };
  legal: { contractVersion: string; contractTitle: string; contractSummary: string; contractBody: string };
  alertWebhook: { enabled: boolean; hasUrl: boolean; maskedUrl: string; source: "env" | "db" | "none" };
  devices: Array<{
    deviceId: string; name: string; deviceType: "win11_helper" | "chrome_ext"; sub: string; tokenPreview: string;
    issuedAt: number; expiresAt: number; lastSeenAt: number; active: boolean; revoked: boolean;
  }>;
  bagStickers: {
    bagStockTotal: number; lowStockThreshold: number;
    weavers: Array<{ weaverId: string; weaverNo: string; realName: string; region: string; unusedCount: number }>;
    lowStockQueue: Array<{
      weaverId: string; weaverNo: string; realName: string; region: string; status: "pending" | "sent";
      remainingCount: number; replenishMode?: "solo" | "yarn"; replenishQty?: number; replenishBatchId?: string;
      replenishedAt?: number; note: string;
    }>;
  };
}

export type AdminUpdateSettingsInput = {
  doudian?: { driver?: ChannelDriverKind; shipPolicy?: "dual" | "single" | "manual"; presaleCoolMin?: number; spotCoolMin?: number };
  dispatch?: {
    dispatchStart?: string; dispatchEnd?: string; reviewSlaHours?: number;
    miniappHorizonDays?: number; douyinHorizonDays?: number; cancelFreeHours?: number;
    stallPingHours?: number; stallReclaimHours?: number; stockClearDays?: number;
  };
  yarn?: { skeinRedeemUnitFen?: number; shippingFeeFen?: number; shippingFeeInProvFen?: number; shippingFeeCrossProvFen?: number };
  settlementPolicy?: { douyinReturnAdvanceBp?: number };
  finance?: { legalEntityId?: string; monthlyRevenueTaxAlertFen?: number; taxBrakeFen?: number; solePropMonthlyCeilingFen?: number };
  payment?: { mchId?: string; oldMchId?: string; newMchId?: string; selfShipReimbFen?: number };
  authMigration?: { allowOpenidRebind?: boolean; allowUnionidRebind?: boolean };
  warehouse?: { contactName?: string; contactPhone?: string; province?: string; city?: string; district?: string; detail?: string; fullAddress?: string; returnAddr?: string };
  legal?: { contractVersion?: string; contractTitle?: string; contractSummary?: string; contractBody?: string };
}

export interface AdminOverviewAftersaleCaseView {
  packageId: string;
  channel: OrderPackageDoc["channel"];
  doudianShopId?: string;
  aftersaleState: NonNullable<OrderPackageDoc["aftersaleState"]>;
  stage: NonNullable<OrderPackageDoc["aftersaleState"]>;
  status: OrderPackageStatus;
  pkgStatus: OrderPackageStatus;
  craftFeeFen: number;
  orderIds: string[];
  externalOrderIds: string[];
  aftersaleOrderIds: string[];
  parentExternalOrderIds: string[];
  parentOrderIdByExtId: Record<string, string>;
  confirmedRefundOrderIds: string[];
  pendingAftersaleOrderIds: string[];
  primaryOrderId: string;
  skuSummary: string;
  weaverId: string;
  weaverNo: string;
  weaverName: string;
  trackingNo: string;
  carrierCode: string;
  shipmentStatus: string;
  courierName: string;
  courierPhone: string;
  stationPhone: string;
  aftersaleReturnTrackingNo: string;
  aftersaleNote: string;
  aftersaleRequestedAt: number;
  safeProofText: string;
}

export interface AdminOverviewCoolingOrderView {
  packageId: string;
  channel: OrderPackageDoc["channel"];
  orderIds: string[];
  externalOrderIds: string[];
  skuSummary: string;
  dispatchableAt: number;
  remainMin: number;
}

export interface AdminOverviewInTransitPackageView {
  packageId: string;
  orderId: string;
  weaverId: string;
  trackingNo: string;
  pickedUpAt: number;
  status: OrderPackageStatus;
}

export interface AdminOverviewResponse {
  envStage: EnvStage;
  envId?: string;
  readyToShipCount: number;
  readyPackages: OrderPackageDoc[];
  doudianDispatchGroups: DoudianDispatchGroupItem[];
  doudianAddressTodos: DoudianAddressTodoItem[];
  aftersaleCases: AdminOverviewAftersaleCaseView[];
  manualHoldPackages: OrderPackageDoc[];
  escalatedReviews: PhotoReviewDoc[];
  funnelCandidates: RecruitFunnelDoc[];
  pendingStarterKits: Array<RecruitFunnelDoc & { weaverNo: string; realName: string; smartAddr: string }>;
  pendingRefunds: RefundDoc[];
  returnStationItems: RefundDoc[];
  pendingCourierClaims: RefundDoc[];
  openTicketsCount: number;
  openTickets: TicketDoc[];
  currentMonthSalesFen: number;
  taxPolicy: {
    monthlyRevenueTaxAlertFen: number;
    taxBrakeFen: number;
    solePropMonthlyCeilingFen: number;
  };
  d1SlotsUsed: number;
  d2SlotsUsed: number;
  coolingOrders: AdminOverviewCoolingOrderView[];
  inTransitPackages: AdminOverviewInTransitPackageView[];
  openSettlementBatches: SettlementBatchDoc[];
  settledBatches: SettlementBatchDoc[];
  latestReconcileStatus: Record<string, unknown> | null;
}

export interface CopilotAutoReshipTaskView {
  packageId: string;
  externalOrderIds: string[];
  parentExternalOrderIds?: string[];
  weaverId: string;
  weaverNo: string;
  doudianAddressAlias: string;
  expectedSenderAddress?: ExpectedSenderAddress;
  trackingNo: string;
  failedCarrierCode?: string;
  excludedCarriers: string[];
  blockedCarriers: string[];
  preferJdUrgentRelay: boolean;
  cancelOnly?: boolean;
  reason: string;
}

export interface CopilotUrgentCancelShipmentView {
  packageId: string;
  externalOrderIds: string[];
  trackingNo: string;
  reason: string;
}

export interface CopilotFlagSyncTaskView {
  packageId: string;
  externalOrderIds: string[];
  flagColor: DoudianInternalFlagColor;
}

export interface AdminCopilotStateSnapshotResponse {
  knownActiveExternalOrderIds: string[];
  readyDispatchGroups: DoudianDispatchGroupItem[];
  deferredDispatchCount: number;
  autoReshipTasks: CopilotAutoReshipTaskView[];
  urgentCancelShipments: CopilotUrgentCancelShipmentView[];
  flagSyncTasks: CopilotFlagSyncTaskView[];
  pickupTrackingOrderIds: string[];
  addressTodos: DoudianAddressTodoItem[];
  addressDeletionTodos: Array<Omit<DoudianAddressTodoItem, "smartFillLine">>;
  doudianSettings: {
    driver: ChannelDriverKind;
    shipPolicy: "dual" | "single" | "manual";
    presaleCoolMin: number;
    spotCoolMin: number;
  };
}

export interface DailySettleAndReconcileResponse {
  settledReadyCount: number;
  failedCount: number;
  failedPackages: Array<{ packageId: string; error: string }>;
  skippedOpenRefundCount: number;
  reconciledWeavers: number;
  mismatches: string[];
  analyticsError?: string;
  alertNotificationId?: string;
  alertSmsSent?: boolean;
  alertWebhookSent?: boolean;
}

export interface PublishUnifiedCatalogItemContractResult {
  style: StyleDoc; customStyle?: StyleDoc; product: ProductDoc; patternId: string;
  doudianDraftSpec: DoudianListingDraftSpec; warnings: string[];
  initialSafeStock: number; baseSafeStock: number; readyStock: number; craftCapacity: number;
  currentMonthSalesFen: number; taxBrake: TaxBrakeStockResult;
}

export type WatchdogSubtaskOutcome<T> = T | { error: string };

export interface WatchdogWorkstationHeartbeatOutcome {
  checked: boolean; stale: boolean; neverSeen?: boolean; criticalHalt?: boolean; riskPaused?: boolean;
  pausedMin?: number; ageMin?: number; alerted: boolean; deduped?: boolean; smsSent?: boolean; webhookSent?: boolean;
}

export interface FiveMinuteWatchdogResponse {
  offers?: WatchdogSubtaskOutcome<{ timedOutOffers: number; promptedStalls: number; reclaimedStalls: number; awaitingSealAlerts: number }>;
  stock?: WatchdogSubtaskOutcome<{ releasedUnits: number; touchedDocs: number }>;
  sla?: WatchdogSubtaskOutcome<{ autoApproved: number; escalatedToAdmin: number; autoClosedCancelled?: number }>;
  unpaidOrders?: WatchdogSubtaskOutcome<{ closedOrders: number; releasedStockUnits: number; healedPaidOrders: number; healFailedOrders?: number; queryFailedOrders?: number; healErrors?: string[] }>;
  smsReminders?: WatchdogSubtaskOutcome<{ smsSentCount: number; failedCount: number; skippedCount: number; logInsertFailedCount: number }>;
  pickupRetries?: WatchdogSubtaskOutcome<{ retriedCount: number; scheduledCount: number; escalatedToManualHold: number; errors: Array<{ packageId: string; error: string }> }>;
  overdueMpPickups?: WatchdogSubtaskOutcome<{ checkedCount: number; reshippedCount: number; escalatedCount: number; skippedCount: number }>;
  selfShipAutoConfirm?: WatchdogSubtaskOutcome<{ checkedCount: number; confirmedCount: number; skippedCount: number }>;
  wxShippingRetries?: WatchdogSubtaskOutcome<{ checkedCount: number; uploadedCount: number; failedCount: number }>;
  stuckRefunds?: WatchdogSubtaskOutcome<{ checked: number; completed: number; failed: number; stillProcessing: number; errors: Array<{ refundId: string; error: string }> }>;
  stateWatch?: WatchdogSubtaskOutcome<{
    staleAftersaleAlerted: number; staleManualHoldAlerted: number; staleShippedAlerted: number; overduePickupAlerted: number;
    staleSettlementBatchAlerted: number; staleNeedsAdminQcAlerted: number; staleReadyToShipAlerted: number; staleSettledReadyAlerted: number;
    staleSignedRefundAlerted: number; totalAlerted: number;
  }>;
  workstationHeartbeat?: WatchdogSubtaskOutcome<WatchdogWorkstationHeartbeatOutcome>;
  scheduledCronCatchup?: WatchdogSubtaskOutcome<{
    checked: number; caughtUp: string[]; failed?: Record<string, string>; exhausted?: string[]; skippedBackoff?: string[];
  }>;
  pendingAlertWebhooks?: WatchdogSubtaskOutcome<{
    checkedCount: number; retriedCount: number; deliveredCount: number; stillPendingCount: number; expiredCount?: number; backoffSkippedCount?: number;
  }>;
  criticalTicketAlerts?: WatchdogSubtaskOutcome<{
    scanned: number; pushed: number; failed: number; skippedNoWebhook?: boolean; batched?: boolean;
  }>;
  dlqWatch?: WatchdogSubtaskOutcome<{ scanned: number; alerted: number; smsEscalated: number }>;
  errors?: Record<string, string>;
}

export interface DailyDueAndStockAlertResponse {
  nearDuePackageIds: string[]; staleStockDocIds: string[]; currentMonthSalesFen: Fen; legalEntityId?: string;
  taxAlertThresholdFen: Fen; solePropMonthlyCeilingFen: Fen; taxAlertTriggered: boolean;
  alertNotificationId?: string; taxAlertSmsSent?: boolean;
  restockWatch: { checkedCount: number; notifiedCount: number; skippedNoCapacityCount: number; failedCount: number; error?: string };
  alertWebhookSent?: boolean;
}

export interface WeeklyGovernanceResponse {
  activeWeaverCount: number; recent4WeekPackages: number; avgWeeklyOrdersPerWeaver: number;
  recommendOpenRecruitment: boolean; accruedPayableFen: Fen; unaccruedInFlightCraftFen: Fen; projected14dCashOutflowFen: Fen;
}

export interface CloudContractMap extends Record<SharedCloudActionName, { req: object; res: unknown }> {
  "auth.login": {
    req: { phoneCode?: string; phone?: string; nickname?: string };
    res: { user: ClientSafeUserView; created: boolean; mergedByPhone: boolean };
  };

  "weaver.funnelStep1": {
    req: { province: string; city: string; ageConfirmed?: boolean; quizCorrectCount: number; portfolioPhotoFileIds: string[] };
    res: { passedQuizAndRegion: boolean; stage: RecruitFunnelStage; silentPool?: SilentPoolTier; reason?: string };
  };
  "weaver.unlockExamSample": { req: CloudEmptyPayload; res: RecruitFunnelDoc };
  "weaver.submitTrialPhotos": {
    req: { frontPhotoFileId: string; sidePhotoFileId: string };
    res: { funnel: RecruitFunnelDoc; reviewId: string };
  };
  "weaver.scheduleSampleShipment": {
    req: {
      mode: ShippingMode; pickupWindow?: string; trackingNo?: string; addressId?: string;
      contactName?: string; contactPhone?: string; province?: string; city?: string; district?: string; detail?: string;
    };
    res: { funnel: RecruitFunnelDoc; trackingNo?: string; pickupCode?: string; taskId?: string; carrierCode?: string; addressId?: string };
  };
  "weaver.signContract": { req: { contractVersion?: string; dailyCapacityMin?: number }; res: ClientSafeUserView };
  "weaver.confirmStarterKitReceived": { req: CloudEmptyPayload; res: RecruitFunnelDoc };
  "weaver.dashboard": { req: CloudEmptyPayload; res: WeaverDashboardResponse };
  "weaver.saveBankCard": {
    req: { realName: string; bankName: string; bankCardNo: string };
    res: { weaverId: string; realName: string; bankName: string; bankCardLast4: string; bankCardMasked: string; verifyLevel: VerifyLevel };
  };
  "weaver.saveAddress": { req: CloudAddressInput; res: AddressDoc };
  "weaver.reportTrackingNo": {
    req: { packageId: string; trackingNo: string; carrierCode?: string };
    res: { shipment: ShipmentDoc; labelVerifiedAt: number };
  };
  "weaver.verifyWaybillByTrackingNo": {
    req: { trackingNo: string; carrierCode?: string };
    res: { packageId: string; bagQrCode?: string; skuSummary: string; shipment: ShipmentDoc; labelVerifiedAt: number };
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
    res: { pattern: PatternDoc; patterns: PatternDoc[]; watermarkText: string; urlExpiresAt: number };
  };
  "weaver.getPatternSignedUrl": {
    req: { packageId: string; skuCode?: string };
    res: { pattern: PatternDoc; patterns: PatternDoc[]; signedUrls: Record<string, string>; watermarkText: string; urlExpiresAt: number };
  };
  "weaver.releaseOrder": { req: { packageId: string; reason?: string }; res: { penaltyApplied: number } };
  "weaver.submitFinishedWork": {
    req: {
      packageId: string; photoSlots: { frontOnScaleCard: string; sidePlumpness: string }; sealedPhotoFileId?: string;
      imageHashes?: string[]; bagStickerCode?: string; pickupWindow?: string;
      selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string;
    };
    res: { nextStatus: OrderPackageStatus; reviewId?: string; duplicateFlagged?: boolean; expectedPickupText?: string; dispatchEligibleAt?: number };
  };
  "weaver.sealAndSubmit": {
    req: {
      packageId: string; bagStickerCode: string; sealedPhotoFileId: string; pickupWindow?: string;
      selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string;
    };
    res: { status: OrderPackageStatus; expectedPickupText?: string; dispatchEligibleAt?: number };
  };
  "weaver.saveYarnDraft": {
    req: { items: Array<{ yarnCode: string; qty: number }> };
    res: { redeemableSkeins: number; savedYarnDraft: Record<string, number> };
  };
  "weaver.submitYarnClaim": {
    req: { sendAddrId: string; items: Array<{ yarnCode: string; qty: number }> };
    res: YarnClaimDoc & { redeemableSkeins: number };
  };
  "weaver.cancelYarnClaim": { req: { claimId: string }; res: YarnClaimDoc };
  "weaver.confirmYarnReceived": { req: { claimId: string; confirmPhotoFileId?: string }; res: YarnClaimDoc };
  "weaver.setAcceptingOrders": {
    req: { acceptingOrders: boolean; pauseUntil?: number; restDays?: string[] };
    res: ClientSafeUserView;
  };
  "weaver.requestExit": { req: CloudEmptyPayload; res: { refundedFen: Fen; wxRefundId?: string } };
  "weaver.submitTicket": { req: CloudTicketSubmitInput; res: TicketDoc };
  "weaver.myTickets": { req: { limit?: number }; res: TicketDoc[] };

  "reviewer.login": {
    req: { username: string; password: string };
    res: { token: string; expiresAt: number; reviewer: ClientSafeReviewerView };
  };
  "reviewer.listPending": {
    req: { limit?: number; reviewerToken?: string };
    res: { reviewer: ClientSafeReviewerView; stats: ReviewerStatsView & { pendingCount: number }; pendingReviews: ReviewerPendingReviewItemView[] };
  };
  "reviewer.getCard": {
    req: { reviewId: string; reviewerToken?: string };
    res: Omit<PhotoReviewDoc, "weaverId" | "finalDecisionBy" | "exifMeta"> & { skuName?: string };
  };
  "reviewer.decide": {
    req: { reviewId: string; verdict: ReviewVerdict; partTags?: string[]; dwellMs: number; reviewerToken?: string };
    res: { reviewStatus: PhotoReviewStatus; verdict: ReviewVerdict; decisionId: string };
  };
  "reviewer.listHistory": {
    req: { limit?: number; reviewerToken?: string };
    res: { reviewer: ClientSafeReviewerView; stats: ReviewerStatsView; decisions: ReviewDecisionDoc[] };
  };

  "buyer.listCatalog": {
    req: { includeSellability?: boolean };
    res: {
      products: ProductDoc[]; readyStockBySku: Record<string, number>;
      sellabilityByProductId?: Record<string, { sellable: boolean; availableReadyUnits: number; reason?: string }>;
    };
  };
  "buyer.saveAddress": { req: CloudAddressInput; res: AddressDoc };
  "buyer.checkSellability": {
    req: { productId: string; qty?: number };
    res: { sellable: boolean; availableReadyUnits: number; reason?: "temporarily_sold_out" | "off_sale" };
  };
  "buyer.createOrder": {
    req: { productId: string; receiverAddrId: string; qty?: number; referrerCreatorId?: string; idempotencyKey?: string };
    res: {
      order: OrderDoc; payment: PaymentDoc; reservedStockWeaverId?: string; reservedStockDocId?: string;
      timeExpireIso: string; reused: boolean; prepay: { prepayId: string; payParams: Record<string, string> };
    };
  };
  "buyer.listOrders": { req: { limit?: number }; res: { orders: BuyerOrderHistoryItemView[]; defaultAddress: AddressDoc | null } };
  "buyer.confirmReceipt": {
    req: { packageId: string; orderId?: string };
    res: { packageId: string; packageStatus: OrderPackageStatus; shipmentStatus?: ShipmentStatus; signedAt: number; settleEligibleAt: number; fulfilledOrders: number };
  };
  "buyer.requestRefund": {
    req: { orderId: string; reason?: string; trigger?: "buyer_pre_dispatch" | "buyer_in_making" | "buyer_return_7d" | "quality_defect" | "logistics_loss" };
    res: RefundDoc;
  };
  "buyer.subscribeRestock": { req: { productId: string }; res: NotificationDoc };
  "buyer.submitTicket": { req: CloudTicketSubmitInput; res: TicketDoc };
  "buyer.myTickets": { req: { limit?: number }; res: TicketDoc[] };

  "admin.login": {
    req: {
      passcode: string; operatorId?: string; issueRefreshToken?: boolean; persistDevice?: boolean;
      replaceExisting?: boolean; deviceLabel?: string; deviceName?: string; deviceType?: "win11_helper" | "chrome_ext";
    };
    res: {
      token: string; expiresAt: number; sub: string; deviceId?: string; deviceLabel?: string;
      deviceType?: "win11_helper" | "chrome_ext"; tokenPreview?: string; createdAt?: number;
      refreshToken?: string; refreshExpiresAt?: number; replacedDeviceIds?: string[];
    };
  };
  "admin.refreshSession": {
    req: { deviceId: string; refreshToken: string };
    res: { token: string; expiresAt: number; sub: string; refreshToken: string; refreshExpiresAt: number; deviceId: string };
  };
  "admin.issueDeviceSession": {
    req: { deviceLabel?: string; deviceType?: "win11_helper" | "chrome_ext"; replaceExisting?: boolean };
    res: {
      token: string; expiresAt: number; sub: string; deviceId: string; deviceLabel: string;
      deviceType: "win11_helper" | "chrome_ext"; tokenPreview: string; createdAt: number;
      refreshToken: string; refreshExpiresAt: number; replacedDeviceIds?: string[];
    };
  };
  "admin.listDeviceSessions": {
    req: CloudEmptyPayload;
    res: Array<{ deviceId: string; name: string; deviceType: "win11_helper" | "chrome_ext"; active: boolean; revoked: boolean; issuedAt: number; expiresAt: number; lastSeenAt: number }>;
  };
  "admin.revokeDeviceSession": {
    req: { deviceId?: string; revokeAll?: boolean; keepDeviceId?: string };
    res: { revoked: boolean; deviceId?: string; revokedCount?: number; revokedDeviceIds?: string[]; keptDeviceId?: string };
  };
  "admin.overview": {
    req: CloudEmptyPayload;
    res: AdminOverviewResponse;
  };
  "admin.shipStarterKit": { req: { userId: string; trackingNo: string; carrier?: string; costFen?: number }; res: RecruitFunnelDoc };
  "admin.funnelPassPortfolio": { req: { userId: string; examSampleCode?: string }; res: { approvedCount: number } };
  "admin.funnelApproveContract": {
    req: { userId: string; weaverNo?: string; contractVersion?: string; dailyCapacityMin?: number };
    res: ClientSafeUserView;
  };
  "admin.funnelSampleInspect": {
    req: { userId: string; trackingNo: string; passed: boolean; shippingModeConfirmed?: ShippingMode };
    res: RecruitFunnelDoc;
  };
  "admin.funnelReleaseWaitCapacity": { req: { userId: string }; res: RecruitFunnelDoc };
  "admin.funnelPassTrialPhotos": { req: { userId: string }; res: RecruitFunnelDoc };
  "admin.arbitratePhotoReview": {
    req: { reviewId: string; approve: boolean; rejectPartTags?: string[]; rejectReason?: string };
    res: { reviewStatus: PhotoReviewStatus };
  };
  "admin.upsertReviewer": {
    req: { username: string; displayName: string; password?: string; status?: "active" | "disabled"; boundUserId?: string };
    res: ClientSafeReviewerView;
  };
  "admin.listReviewers": { req: { limit?: number }; res: ClientSafeReviewerView[] };
  "admin.reassignManualHold": { req: { packageId: string; targetWeaverId?: string }; res: { package: OrderPackageDoc; offer?: DispatchOfferDoc } };
  "admin.releaseManualHold": { req: { packageId: string; reason?: string }; res: { package: OrderPackageDoc } };
  "admin.listTickets": { req: { status?: TicketStatus; userId?: string; role?: "buyer" | "weaver"; limit?: number }; res: TicketDoc[] };
  "admin.resolveTicket": { req: { ticketId: string; reply: string; nextStatus?: "processing" | "resolved" }; res: TicketDoc };
  "admin.setConfig": { req: { key: string; value: Record<string, unknown> }; res: SystemConfigDoc };
  "admin.getConfig": { req: { key: string }; res: SystemConfigDoc | null };
  "admin.getSettingsSnapshot": {
    req: CloudEmptyPayload;
    res: AdminSettingsSnapshotView;
  };
  "admin.updateSettings": {
    req: AdminUpdateSettingsInput;
    res: { updatedSections: string[]; snapshot: AdminSettingsSnapshotView };
  };
  "admin.generateBagStickers": { req: { weaverId: string; batchId?: string; codes?: string[]; qty?: number }; res: BagStickerBatchResultView };
  "admin.listWeaverUnusedBagStickers": {
    req: { weaverId: string; limit?: number };
    res: { weaverId: string; weaverNo: string; realName: string; unusedCount: number; items: Array<{ code: string; batchId: string }> };
  };
  "admin.recordBagStickerReplenish": {
    req: { weaverId: string; mode: "solo" | "yarn"; qty?: number; note?: string; batchId?: string; idempotencyKey?: string };
    res: {
      weaverId: string; weaverNo: string; mode: "solo" | "yarn"; qty: number; status: "sent";
      batchId: string; createdCount: number; remainingCountAfter: number; codes: string[]; csvContent: string; idempotentReplay?: boolean;
    };
  };
  "admin.confirmPackageSigned": {
    req: { packageId: string; signedAtMs?: number };
    res: { packageId: string; packageStatus: OrderPackageStatus; shipmentStatus?: ShipmentStatus; signedAt: number; settleEligibleAt: number; fulfilledOrders: number };
  };
  "admin.upsertWeaverProfile": { req: UpsertWeaverProfileContractInput; res: { user: ClientSafeUserView; address: AddressDoc; stockCount: number } };
  "admin.manageWeaverStatus": {
    req: { userId: string; clearPenaltyPause?: boolean; penaltyPauseUntil?: number; creditScore?: number; acceptingOrders?: boolean };
    res: ClientSafeUserView;
  };
  "admin.liveSafeStockPlan": {
    req: { horizonDays?: number; doudianShopId?: string; shareWeights?: Record<string, number> };
    res: Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number; taxBrake: TaxBrakeStockResult }>;
  };
  "admin.previewDouyinCsv": {
    req: { orderRows: DouyinOrderCsvRow[]; refundRows?: DouyinRefundCsvRow[]; confirmZeroRefundsToday?: boolean };
    res: { valid: boolean; blockingErrors: string[]; newOrderCount: number; validOrderCount?: number; mergedIntoExistingPkgCount: number; refundSignalsCount: number; logisticsUpdatesCount: number };
  };
  "admin.commitDouyinCsv": {
    req: {
      orderRows: DouyinOrderCsvRow[]; refundRows?: DouyinRefundCsvRow[]; confirmZeroRefundsToday?: boolean;
      autoDispatchNow?: boolean; skipCoolingOff?: boolean; dispatchableAtMs?: number; saleMode?: "presale" | "spot";
      closedRefundExternalIds?: string[]; closedRefundEntries?: Array<{ externalOrderId: string; parentExternalOrderId?: string }>;
      maxSingleCustomerMin?: number; doudianShopId?: string; enableEarlyMakeRefundChoice?: boolean;
    };
    res: DouyinCommitResultView & { autoDispatchedCount?: number };
  };
  "admin.holdPackage": { req: { packageId: string; reason?: string }; res: { package: OrderPackageDoc } };
  "admin.setAlertWebhook": { req: { url?: string; enabled?: boolean }; res: { enabled: boolean; hasUrl: boolean; maskedUrl: string; source: "env" | "db" | "none" } };
  "admin.releaseCoolingPackage": { req: { packageId: string }; res: { packageId: string; dispatchedCount: number; tick: DispatchPoolTickResultView } };
  "admin.promoteWeaverPool": { req: { userId: string; pool: WeaverPool; doudianShopId?: string; markSynced?: boolean }; res: ClientSafeUserView };
  "admin.syncWeaverDoudianAddress": {
    req: { userId: string; state: DoudianAddrSyncState; doudianShopId?: string; fallbackCarrierTag?: string; markAddressDeleted?: boolean };
    res: ClientSafeUserView;
  };
  "admin.listDoudianDispatchQueue": {
    req: { doudianShopId?: string; onlyEligibleNow?: boolean };
    res: { groups: DoudianDispatchGroupItem[]; addressTodos: DoudianAddressTodoItem[] };
  };
  "admin.getCopilotStateSnapshot": {
    req: { doudianShopId?: string };
    res: AdminCopilotStateSnapshotResponse;
  };
  "admin.recordAutoReship": {
    req: { packageId: string; failedCarrierCode?: string; newTrackingNo: string; newCarrierCode?: string; courierName?: string; courierPhone?: string; stationPhone?: string };
    res: { shipment: ShipmentDoc; carrierAutoBlocked?: string };
  };
  "admin.recordAutoReshipCancelOnly": {
    req: { packageId: string; failedCarrierCode?: string; expectedTrackingNo?: string; reason?: string };
    res: { shipment: ShipmentDoc; carrierAutoBlocked?: string };
  };
  "admin.recordSyncedDoudianFlags": {
    req: { items: Array<{ packageId: string; flagColor: "none" | "yellow" | "red" | "green" }> };
    res: { updatedCount: number };
  };
  "admin.reconcileDouyinShippingBills": {
    req: { bills: DouyinShippingBillInputRow[]; tolerateNegativeNet?: boolean };
    res: { updatedCount: number; notFoundTrackingNos: string[]; casConflictTrackingNos?: string[]; skippedReversalCount?: number; negativeNetTrackingNos?: string[] };
  };
  "admin.lookupOrderFulfillmentCard": { req: { externalOrderId: string }; res: OrderFulfillmentCard };
  "admin.batchLookupOrderFulfillmentCards": { req: { externalOrderIds?: string[] }; res: { cards: Record<string, OrderFulfillmentCard> } };
  "admin.reportDoudianAnomalies": {
    req: { items: Array<{ externalOrderId: string; parentExternalOrderId?: string; trackingNo?: string; carrierCode?: string; anomalyTypes: string[]; anomalyDesc?: string }> };
    res: { ticketsCreated: number; ticketsSkippedExisting: number; logisticsSynced: number };
  };
  "admin.importDouyinLogistics": {
    req: { rows?: DouyinLogisticsCsvRow[] };
    res: {
      pickupScheduledUpdated: number; shippedUpdated: number; signedUpdated: number; mergedDuplicatesCount: number;
      notFoundIds: string[]; casConflictIds: string[]; casConflictExternalOrderIds: string[];
    };
  };
  "admin.resetCancelledDouyinPickup": {
    req: { packageId?: string; trackingNo?: string; reason?: string };
    res: { reset: boolean; alreadyReset: boolean; packageId: string; voidedTrackingNo?: string; shipment: ShipmentDoc };
  };
  "admin.checkWeaverAddressDeletePreflight": {
    req: { userId?: string; weaverNo?: string; doudianShopId?: string; allowDirtyAddressReplace?: boolean };
    res: {
      userId: string; weaverNo?: string; userExists: boolean; canDelete: boolean; reason?: string;
      doudianAddrSyncState?: DoudianAddrSyncState; inFlightPackageIds: string[];
      inFlightByStatus: Record<string, number>; blockingShopIds: string[];
    };
  };
  "admin.exportSupplierYarnCsv": {
    req: { weekKey: string };
    res: { exportBatchId: string; exportedClaimCount: number; csvContent: string; skippedMissingAddressClaimIds: string[] };
  };
  "admin.redownloadSupplierYarnCsv": { req: { exportBatchId: string }; res: { exportBatchId: string; exportedClaimCount: number; csvContent: string } };
  "admin.exportBankPayoutCsv": {
    req: { excelSafeBankCard?: boolean };
    res: {
      batchId: string; payeeCount: number; totalAmountFen: Fen; csvContent: string; excelSafeCsvContent: string;
      decryptFailedWeavers: Array<{ weaverId: string; reason: string }>; skippedUnboundWeavers: string[];
    };
  };
  "admin.redownloadBankPayoutCsv": {
    req: { batchId: string; excelSafeBankCard?: boolean };
    res: {
      batchId: string; status: SettlementBatchDoc["status"]; payeeCount: number; totalAmountFen: Fen;
      csvContent: string; excelSafeCsvContent: string; decryptFailedWeavers: Array<{ weaverId: string; reason: string }>;
    };
  };
  "admin.voidSettlementBatch": { req: { batchId: string; reason: string }; res: SettlementBatchDoc };
  "admin.confirmBankPayoutPaid": {
    req: { batchId: string; failedWeaverIds?: string[]; failReasons?: Record<string, string> };
    res: { paidPayees: number; failedPayees: number; settledPackages: number };
  };
  "admin.resolveRefund": { req: { refundId: string; approve: boolean }; res: RefundDoc };
  "admin.recordDouyinReturnAtStation": {
    req: { packageId: string; advanceRatioBp?: number; advanceFen?: number; reason?: string };
    res: { refund: RefundDoc; advanceFen: Fen; remainingBalanceFen: Fen; yarnAccrualFen: Fen };
  };
  "admin.completeReturnStationResale": {
    req: { refundId: string; resaleOrderId: string; resalePriceFen?: number };
    res: { refund: RefundDoc; paidBalanceFen: Fen };
  };
  "admin.recordPackageLogisticsLoss": { req: { packageId: string; buyerRefundFen?: number; reason?: string }; res: RefundDoc };
  "admin.recordCourierClaimRecovery": {
    req: { refundId: string; claimedFen?: number; claimRefNo?: string; writeOff?: boolean };
    res: RefundDoc;
  };
  "admin.releaseAftersaleHold": { req: { packageId: string; reason?: string; resetScheduledWaybill?: boolean }; res: OrderPackageDoc };
  "admin.confirmDouyinPickupCancelled": {
    req: { packageId: string; outcome: "cancelled" | "already_picked_up" | "cancel_failed"; reason?: string };
    res: { package: OrderPackageDoc; outcome: "cancelled" | "already_picked_up" | "cancel_failed" };
  };
  "admin.resolveInTransitReturn": {
    req: {
      packageId: string; outcome: "return_to_weaver_stock" | "return_to_station" | "failed_to_signed_return";
      interceptFeeFen?: number; returnTrackingNo?: string; advanceRatioBp?: number; advanceFen?: number; reason?: string;
    };
    res: {
      outcome: "return_to_weaver_stock" | "return_to_station" | "failed_to_signed_return";
      packageId: string; packageStatus: OrderPackageStatus; refund?: RefundDoc; interceptFeeFen?: Fen;
    };
  };
  "admin.confirmPendingAftersaleRefund": {
    req: { packageId: string; confirmedExternalOrderIds?: string[]; resolvedRealRefundIds?: string[]; reason?: string };
    res: DouyinCommitResultView;
  };
  "admin.updateAftersaleReturnTracking": { req: { packageId: string; returnTrackingNo: string; note?: string }; res: OrderPackageDoc };
  "admin.upsertYarn": { req: UpsertYarnContractInput; res: YarnCatalogDoc & { impactedStyleIds: string[] } };
  "admin.upsertPatternModule": { req: UpsertPatternModuleContractInput; res: PatternModuleDoc };
  "admin.upsertPattern": { req: UpsertPatternContractInput; res: PatternDoc & { validationWarnings?: PatternValidationWarning[] } };
  "admin.upsertStyle": { req: UpsertStyleContractInput; res: StyleDoc };
  "admin.bindStyleDoudianProduct": { req: { skuCode: string; doudianProductId?: string; autoSyncDoudianStock?: boolean }; res: StyleDoc };
  "admin.upsertProduct": { req: UpsertProductContractInput; res: ProductDoc };
  "admin.listCatalogStudioAssets": {
    req: CloudEmptyPayload;
    res: {
      yarns: YarnCatalogDoc[]; patternModules: PatternModuleDoc[]; patterns: PatternDoc[];
      styles: StyleDoc[]; products: ProductDoc[]; goldenTemplate: typeof DEFAULT_DOUDIAN_GOLDEN_TEMPLATE;
    };
  };
  "admin.publishUnifiedCatalogItem": { req: PublishUnifiedCatalogItemContractInput; res: PublishUnifiedCatalogItemContractResult };
  "admin.listWeavers": {
    req: CloudEmptyPayload;
    res: { weavers: AdminWeaverListItemView[]; d1SlotsUsed: number; d2SlotsUsed: number; doudianSlotLimit: number };
  };
  "admin.toggleStyleEnrollment": { req: { weaverId: string; skuCode: string; certified: boolean }; res: StyleEnrollmentDoc };
  "admin.getRecruitAdminState": {
    req: CloudEmptyPayload;
    res: {
      passPercentile: number;
      regionGates: Array<{ key: string; name: string; open: boolean }>;
      quizBank: Array<Record<string, unknown>>;
      waitingByRegion: Record<string, string[]>;
    };
  };
  "admin.getAnalyticsSummary": {
    req: { refresh?: boolean };
    res: {
      styleMetrics: Array<{
        skuCode: string; name: string; riskClass: StyleDoc["riskClass"];
        soldQty: number; reworkRatePct: number; unitCostFen: number; craftFeeFen: number;
      }>;
      excessStock: { weaverExcessQty: number; returnStationQty: number; totalQty: number };
      computedAt: number;
      windowDays: number;
      auditLogs: Array<{ _id: string; actorUserId: string; action: string; targetId?: string; summary: string; createdAt: number }>;
    };
  };
  "admin.systemHealthCheck": { req: CloudEmptyPayload; res: AdminHealthCheckResponse };
  "admin.workstationHeartbeat": {
    req: {
      shopId?: string; phase?: string; autopilotEnabled?: boolean; running?: boolean; riskPaused?: boolean;
      riskPausedAt?: number; riskReason?: string; criticalHaltReason?: string; criticalHaltSinceAt?: number;
      hasAlertWebhook?: boolean; pendingHumanConfirmCount?: number; pendingHumanConfirmOldestAt?: number;
      alertDeliveryFailed?: boolean; alertDeliveryError?: string;
    };
    res: {
      ok: true; shopId: string; lastHeartbeatAt: number;
      pendingCancelPickupCount: number; pendingCancelPickupPackageIds: string[];
      cloudCron: { fiveMinuteWatchdogLastOkAt: number | null; dispatchTickLastOkAt: number | null };
    };
  };
  "admin.listDeadLetters": { req: { limit?: number }; res: { items: DeadLetterItemView[]; count: number } };
  "admin.resolveDeadLetter": { req: { id: string; note?: string }; res: DeadLetterItemView };

  "system.health": {
    req: CloudEmptyPayload;
    res: { ok: true; service: "wxtz-api"; envStage: EnvStage; envId?: string; collections: number };
  };
  "webhook.wxpay": {
    req: { headers?: Record<string, string | undefined>; rawBody?: string; orderId?: string; wxTransactionId?: string };
    res:
      | { ignoredEventType: string; refundHandled?: { refundId: string; refundStatus: RefundStatus } }
      | { ignoredTradeState: string }
      | { packageId: string; alreadyProcessed: boolean; manualHoldReason?: "ready_stock_expired_after_pay" | "late_pay_after_close" };
  };
  "webhook.kuaidi100": {
    req: {
      paramRaw?: string; param?: string; sign?: string; packageId?: string; thirdOrderId?: string; taskId?: string;
      orderId?: string; state?: string; trackingNo?: string; carrierCode?: string; courierName?: string;
      courierPhone?: string; pickupCode?: string; shippingCostFen?: number;
    };
    res: {
      packageId: string; shipmentStatus: ShipmentStatus; packageStatus: OrderPackageStatus;
      handled?: boolean; scene?: "shipment" | "funnel_sample"; funnelId?: string;
      retries?: number; movedToManualHold?: boolean; wxShippingSyncStatus?: ShipmentDoc["wxShippingSyncStatus"];
    };
  };
  "cron.dispatchTick": { req: { maxWaitingPerTick?: number }; res: DispatchPoolTickResultView };
  "cron.fiveMinuteWatchdog": { req: CloudEmptyPayload; res: FiveMinuteWatchdogResponse };
  "cron.dailySettleAndReconcile": { req: { forceFullScan?: boolean }; res: DailySettleAndReconcileResponse };
  "cron.dailyDueAndStockAlert": { req: CloudEmptyPayload; res: DailyDueAndStockAlertResponse };
  "cron.weeklyGovernance": { req: CloudEmptyPayload; res: WeeklyGovernanceResponse };
}

export type CloudActionInput<A extends SharedCloudActionName> = CloudContractMap[A]["req"];
export type CloudActionOutput<A extends SharedCloudActionName> = CloudContractMap[A]["res"];
export type HasRequiredKeys<T> = Record<never, never> extends T ? false : true;
export type CloudCallArgs<A extends SharedCloudActionName> =
  HasRequiredKeys<CloudActionInput<A>> extends true
    ? [payload: CloudActionInput<A>]
    : [payload?: CloudActionInput<A>];
export type CloudCallWithOptsArgs<A extends SharedCloudActionName, Opts> =
  HasRequiredKeys<CloudActionInput<A>> extends true
    ? [payload: CloudActionInput<A>, opts?: Opts]
    : [payload?: CloudActionInput<A>, opts?: Opts];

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
