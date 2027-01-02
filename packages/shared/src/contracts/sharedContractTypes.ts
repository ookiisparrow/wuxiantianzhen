import type { EnvStage } from "../envStage.ts";
import type {
  ChannelDriverKind,
  DoudianListingDraftSpec,
  DoudianPublishAction,
  DoudianShipMode,
  TaxBrakeStockResult,
} from "../channelPort.ts";
import type { YarnBomEntry } from "../money.ts";
import type {
  DoudianAddrSyncState,
  PatternStep,
  ProductDoc,
  RegionCode,
  ReviewerAccountDoc,
  ShippingMode,
  StyleDoc,
  UserDoc,
  WeaverPool,
} from "../schemas.ts";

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

export type ClientSafeUserView = Omit<UserDoc, "bankCardEncrypted" | "idCardHash" | "savedYarnDraft"> & {
  hasBankCard: boolean; bankCardMasked?: string;
};

export type ClientSafeReviewerView = Omit<ReviewerAccountDoc, "passwordHash">;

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

export interface DouyinSkippedOrderErrorView {
  externalOrderId: string;
  parentExternalOrderId?: string;
  reason: string;
}

export interface DouyinResaleConflictErrorView {
  externalOrderId: string;
  parentExternalOrderId?: string;
  resaleRefundId: string;
  expectedSkuCode?: string;
  expectedQty?: number;
  actualSkuCode: string;
  actualQty: number;
  reason: string;
}

export interface DouyinCommitResultView {
  createdPackages: number; mergedOrders: number; cancelledPreMake: number; cancelledInMake: number;
  earlyRefundChoiceQueued: number; heldForRiskReview: number; pendingReviewHeld: number; autoUnfrozenCount: number;
  cancelPickupPendingPackageIds: string[]; inTransitInterceptPackageIds: string[]; signedReturnPendingPackageIds: string[];
  pickupScheduledUpdated: number; shippedUpdated: number; signedUpdated: number; needsAdminRefundExternalIds: string[];
  skippedOrderErrors?: DouyinSkippedOrderErrorView[];
  resaleConflictErrors?: DouyinResaleConflictErrorView[];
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
  isCreatorCollab?: boolean; creatorName?: string; royaltyFen?: number; creatorQcFeeFen?: number; trafficCommissionBp?: number;
  doudianPriceFen?: number; applicableAge?: string; horizonDays?: number; doudianShopId?: string;
};

export interface PublishUnifiedCatalogItemContractResult {
  style: StyleDoc; customStyle?: StyleDoc; product: ProductDoc; patternId: string;
  doudianDraftSpec: DoudianListingDraftSpec; warnings: string[];
  initialSafeStock: number; baseSafeStock: number; readyStock: number; craftCapacity: number;
  currentMonthSalesFen: number; taxBrake: TaxBrakeStockResult;
}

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
  yarn?: { skeinRedeemUnitFen?: number; minShipSkeins?: number; shippingFeeFen?: number; shippingFeeInProvFen?: number; shippingFeeCrossProvFen?: number };
  settlementPolicy?: { douyinReturnAdvanceBp?: number };
  finance?: { legalEntityId?: string; monthlyRevenueTaxAlertFen?: number; taxBrakeFen?: number; solePropMonthlyCeilingFen?: number };
  payment?: { mchId?: string; oldMchId?: string; newMchId?: string; selfShipReimbFen?: number };
  authMigration?: { allowOpenidRebind?: boolean; allowUnionidRebind?: boolean };
  warehouse?: { contactName?: string; contactPhone?: string; province?: string; city?: string; district?: string; detail?: string; fullAddress?: string; returnAddr?: string };
  legal?: { contractVersion?: string; contractTitle?: string; contractSummary?: string; contractBody?: string };
};
