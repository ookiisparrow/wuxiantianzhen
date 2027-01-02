import type { EnvStage } from "../envStage.ts";
import type {
  ChannelDriverKind,
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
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
import type { Fen } from "../money.ts";
import type {
  AddressDoc,
  DispatchOfferDoc,
  DoudianAddrSyncState,
  OrderPackageDoc,
  PatternDoc,
  PatternModuleDoc,
  PhotoReviewDoc,
  ProductDoc,
  RecruitFunnelDoc,
  RefundDoc,
  SettlementBatchDoc,
  ShipmentDoc,
  ShippingMode,
  StyleDoc,
  StyleEnrollmentDoc,
  SystemConfigDoc,
  TicketDoc,
  WeaverPool,
  YarnCatalogDoc,
} from "../schemas.ts";
import type { DoudianInternalFlagColor } from "../shippingSchedule.ts";
import type {
  OrderPackageStatus,
  PhotoReviewStatus,
  ShipmentStatus,
  TicketStatus,
} from "../status.ts";
import type {
  AdminHealthCheckResponse,
  AdminSettingsSnapshotView,
  AdminUpdateSettingsInput,
  AdminWeaverListItemView,
  BagStickerBatchResultView,
  ClientSafeReviewerView,
  ClientSafeUserView,
  CloudEmptyPayload,
  DeadLetterItemView,
  DispatchPoolTickResultView,
  DouyinCommitResultView,
  DouyinResaleConflictErrorView,
  DouyinSkippedOrderErrorView,
  PublishUnifiedCatalogItemContractInput,
  PublishUnifiedCatalogItemContractResult,
  UpsertPatternContractInput,
  UpsertPatternModuleContractInput,
  UpsertProductContractInput,
  UpsertStyleContractInput,
  UpsertWeaverProfileContractInput,
  UpsertYarnContractInput,
} from "./sharedContractTypes.ts";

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
  shipmentStatus: ShipmentStatus | "" | (string & {});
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

export interface AdminContractMap {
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
    res: {
      valid: boolean; blockingErrors: string[]; newOrderCount: number; validOrderCount?: number;
      mergedIntoExistingPkgCount: number; refundSignalsCount: number; logisticsUpdatesCount: number;
      skippedOrderErrors?: DouyinSkippedOrderErrorView[];
      resaleConflictErrors?: DouyinResaleConflictErrorView[];
    };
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
    req: { refundId: string; resaleOrderId: string; resalePriceFen?: number; correctFromResaleOrderId?: string; reason?: string };
    res: { refund: RefundDoc; paidBalanceFen: Fen; correctedFromResaleOrderId?: string; idempotent?: boolean };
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
}
