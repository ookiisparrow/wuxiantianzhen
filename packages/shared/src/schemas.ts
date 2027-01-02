import type {
  AddressId, BagStickerBatchId, BagStickerId, DispatchOfferId, ExternalOrderIndexId, LedgerAccountId, LedgerEntryId,
  NotificationId, OrderId, PackageId, PatternId, PatternModuleId, PaymentId, PhotoReviewId,
  ProductId, RecruitFunnelId, RefundId, ReviewDecisionId, ReviewerAccountId, SettlementBatchId,
  ShipmentId, SkuCode, StyleEnrollmentId, TicketId, TrackingNo, UserId, WeaverAccountId, WeaverStockId,
  YarnClaimId, YarnCode,
} from "./ids.ts";
import type { Fen, YarnBomEntry } from "./money.ts";
import type {
  BagStickerStatus, DispatchOfferStatus, OrderPackageStatus, PaymentStatus, PhotoReviewStatus,
  RecruitFunnelStage, RefundStatus, SettlementBatchStatus, ShipmentStatus, TicketStatus, YarnClaimStatus,
} from "./status.ts";
export type UserRole = "buyer" | "weaver" | "reviewer" | "creator" | "admin";
export type VerifyLevel = "none" | "phone" | "payee" | "full";
export type WeaverPool = "live" | "mp";
export type OrderChannel = "douyin_online" | "mp_wechat";
export type RegionCode = "jzh" | "north" | "sw_ygc" | "nw" | "south_central";
export type SilentPoolTier = "priority" | "reserve" | "silent_hold";
export type ShippingMode = "auto_pickup" | "self_dropoff";
export type DoudianAddrSyncState = "pending_sync" | "synced" | "dirty_addr_changed" | "cold_evicted" | "retired";
export type ReviewVerdict = "exquisite" | "pass" | "reject";
export const REVIEW_REJECT_PART_TAGS = ["尺寸超差", "五官歪斜", "瘪塌露棉", "收口线头", "脏污杂色", "直绣字母有误"] as const;
export type ReviewRejectPartTag = (typeof REVIEW_REJECT_PART_TAGS)[number];
export interface UserDoc {
  _id: UserId;
  buyerOpenid?: string; weaverOpenid?: string; unionid?: string;
  legacyBuyerOpenids?: string[]; legacyWeaverOpenids?: string[]; legacyUnionids?: string[];
  phone: string; nickname?: string; avatarFileId?: string;
  roles: UserRole[]; tags: string[]; verifyLevel: VerifyLevel;
  realName?: string; idCardHash?: string; bankName?: string; bankCardLast4?: string; bankCardEncrypted?: string;
  weaverNo?: string; regionCode?: RegionCode; poolTier?: SilentPoolTier; shippingMode?: ShippingMode;
  pool?: WeaverPool; poolRank?: number; cityQuotaKey?: string;
  funnelStage: "none" | RecruitFunnelStage;
  ageConfirmedAt?: number; contractSignedAt?: number; contractVersion?: string;
  acceptingOrders: boolean; acceptsTrial: boolean; restDays: string[];
  dailyCapacityMin: number; speedFactor: number; completedOrderCount?: number;
  stockQuota: Record<string, number>; savedYarnDraft?: Record<string, number>;
  creditScore: number; consecutiveTimeouts: number; pauseUntil?: number; penaltyPauseUntil?: number;
  qcTier?: "required" | "sampled" | "skip";
  qcRejectCooldownOrders?: number;
  exitStatus?: "active" | "exiting" | "exited";
  doudianShopId?: string; doudianAddressAlias?: string; fallbackCarrierTag?: string;
  blockedCarriers?: string[]; carrierNoShowCounts?: Record<string, number>;
  doudianAddrSyncState?: DoudianAddrSyncState; doudianAddressDeletedAt?: number; defaultSendAddrId?: AddressId;
  orgId?: string; creatorLevel?: number;
  createdAt: number; updatedAt: number;
}
export interface AddressDoc {
  _id: AddressId; ownerUserId: UserId; type: "buyer_recv" | "weaver_send";
  contactName: string; contactPhone: string;
  province: string; city: string; district: string; detail: string;
  isDefault: boolean; createdAt: number; updatedAt: number;
}
export interface RecruitFunnelDoc {
  _id: RecruitFunnelId; userId: UserId; stage: RecruitFunnelStage; silentPool?: SilentPoolTier;
  regionCheckPassed: boolean; ageConfirmed?: boolean;
  quizAttempts: number; portfolioAttempts: number; portfolioReviewId?: PhotoReviewId;
  portfolioRejected?: boolean; portfolioRejectReason?: string; examSampleCode?: string;
  trialAttempts: number; trialReviewId?: PhotoReviewId; trialPassedAt?: number;
  sampleAttempts: number; sampleShippingMode?: ShippingMode; sampleTrackingNo?: string;
  samplePickupWindow?: string; samplePickupTaskId?: string; samplePickupOrderId?: string; samplePickupCode?: string;
  sampleShippedAt?: number; samplePickedUpAt?: number; sampleReceivedAt?: number; sampleInspectResult?: "pass" | "fail";
  contractSignedAt?: number; contractVersion?: string; initialYarnOrderId?: string;
  starterKitStatus?: "pending_pack" | "shipped" | "received";
  starterKitTrackingNo?: string; starterKitCarrier?: string; starterKitCostFen?: Fen;
  starterKitShippedAt?: number; starterKitReceivedAt?: number;
  exitedAt?: number; cycleNo?: number;
  depositStatus?: "unpaid" | "paid" | "refunded" | "abolished"; depositAmountFen?: Fen; depositRefId?: string;
  cooldownUntil?: number; firstOrderPkgId?: PackageId;
  version: number; updatedAt: number;
}
export interface ReviewerAccountDoc {
  _id: ReviewerAccountId; username: string; displayName: string; passwordHash: string;
  status: "active" | "disabled"; tokenVersion?: number; boundUserId?: string;
  todayCount: number; todayDate: string; totalCount: number;
  exquisiteCount: number; passCount: number; rejectCount: number;
  createdAt: number; updatedAt: number;
}
export interface StyleDoc {
  _id: SkuCode; name: string; riskClass: "core" | "trial"; standardMin: number; patternId: PatternId;
  yarnBom: YarnBomEntry[]; wasteRateBp: number; extraAccessoryCostFen: Fen; materialCostFen: Fen;
  yarnPoolAccrualFen: Fen; craftFeeFen: Fen; weaverShipShareFen: Fen;
  ownerType: "platform" | "creator"; creatorUserId?: string; tutorialVideoUrl?: string;
  qcOwner: "reviewer_or_admin" | "creator_led";
  royaltyFen: Fen; creatorQcFeeFen: Fen; trafficCommissionBp: number;
  requiresEnrollment: boolean; enrollmentQuota?: number; enrollmentMinOrderCount?: number;
  licenseDocId?: string; doudianProductId?: string; autoSyncDoudianStock?: boolean;
  isZeroProfitSku?: boolean; customCraftBonusFen?: Fen;
  linkedProductIds?: ProductId[]; catalogRevision?: number;
  status: "draft" | "active" | "archived";
}
export interface ProductDoc {
  _id: ProductId; skuCode: SkuCode; saleType: "made_to_order" | "ready_stock"; title: string;
  coverFileIds: string[]; detailFileIds: string[];
  priceFen: Fen; buyerShipFeeFen: Fen; etaText: string; sortOrder: number; isOnSale: boolean; updatedAt: number;
}
export interface PatternStep {
  rowNo: number; text: string; stitchCount?: number; note?: string; imageFileId?: string; imageUrl?: string; videoId?: string;
}
export interface PatternModuleDoc {
  _id: PatternModuleId; name: string; category: "body" | "head" | "outfit" | "accessory" | "joint";
  standardMin: number; yarnBom: YarnBomEntry[]; extraAccessoryCostFen: Fen; steps: PatternStep[];
  authorUserId: string; status: "draft" | "approved" | "archived"; updatedAt: number;
}
export interface PatternDoc {
  _id: PatternId; skuCode: SkuCode; version: number; sourceModuleIds?: PatternModuleId[];
  parts: Array<{ partName: string; moduleId?: PatternModuleId; steps: PatternStep[] }>;
  authorUserId: string; copyrightDocId?: string; status: "draft" | "approved"; updatedAt: number;
}
export interface WeaverStockDoc {
  _id: WeaverStockId; weaverId: UserId; skuCode: SkuCode; availableQty: number; reservedQty: number;
  reservations: Array<{ orderId: OrderId; qty: number; expireAt: number; paid?: boolean; packageId?: PackageId }>;
  items: Array<{ sourceType: "cancelled_order" | "premade_quota"; sourcePkgId?: PackageId; reviewId?: PhotoReviewId; createdAt: number; clearedAt?: number }>;
  creditedByPkg?: Record<string, number>;
  clawedBackByPkg?: Record<string, number>;
  clawbackDebtByPkg?: Record<string, number>;
  oldestCreatedAt: number; version: number; updatedAt: number;
}
export interface OrderDoc {
  _id: OrderId; channel: OrderChannel; legalEntityId?: string; doudianShopId?: string; externalOrderId?: string;
  buyerUserId?: UserId; referrerCreatorId?: string; receiverAddrId?: AddressId; productId?: ProductId;
  preferredWeaverShortCode?: string; preferredWeaverId?: UserId;
  skuCode: SkuCode; qty: number; totalPaidFen: Fen; buyerShipFeeFen: Fen;
  paymentId?: PaymentId; reservedStockDocId?: WeaverStockId;
  status: "unpaid" | "paid" | "fulfilled" | "refunding" | "refunded" | "closed";
  paidAt?: number; createdAt: number; updatedAt: number;
}
export interface PackageItemSnapshot {
  skuCode: SkuCode; skuName?: string; qty: number; standardMin: number;
  yarnBomSnapshot: Array<{ yarnCode: YarnCode; consumedG: number }>;
  materialCostFen: Fen; craftFeeFen: Fen; yarnPoolAccrualFen: Fen; weaverShipShareFen: Fen;
  customSpec?: { text: string; yarnCode?: YarnCode; customCraftBonusFen?: Fen };
  saleType: "made_to_order" | "ready_stock";
}
export type PackageAftersaleState = "pending_review" | "cancel_pickup_pending" | "in_transit_intercept" | "signed_return_pending" | "resolved";
export interface OrderPackageDoc {
  _id: PackageId; channel: OrderChannel; legalEntityId?: string; doudianShopId?: string; poolTarget: WeaverPool;
  orderIds: OrderId[]; externalOrderIds: string[]; buyerUserId?: UserId; buyerAntiSelfTokens?: string[];
  buyerProvince: string; buyerCity: string; mergeKey?: string; preferredWeaverId?: UserId;
  itemsSnapshot: PackageItemSnapshot[]; totalMin: number; status: OrderPackageStatus;
  preHoldStatus?: OrderPackageStatus; pendingRiskHoldReason?: string;
  assignedWeaverId?: UserId; queueSeq?: number; isReadyStockReuse: boolean; reservedStockDocId?: WeaverStockId;
  attemptCount: number; lastManualResetAttempt?: number; reviewMode: "required" | "sampled" | "skip";
  bagQrCode?: string; passportClaimedByUserId?: UserId; passportClaimedAt?: number; dispatchableAt: number; promisedShipDeadlineAt?: number;
  doudianRiskTags?: string[]; buyerNote?: string; regionProtectUntilAt?: number; earlyRefundPendingAt?: number; pendingStockQcAt?: number; pendingStockQcReviewId?: PhotoReviewId;
  aftersaleState?: PackageAftersaleState; aftersaleOrderIds?: string[]; aftersaleRequestedAt?: number;
  confirmedRefundOrderIds?: string[]; pendingAftersaleOrderIds?: string[];
  orderAftersaleMap?: Record<string, "pending_review" | "confirmed">;
  aftersaleReturnTrackingNo?: string; aftersaleInterceptFeeFen?: Fen; aftersaleNote?: string;
  syncedDoudianFlagColor?: "none" | "yellow" | "red" | "green";
  acceptedAt?: number; lastProgressAt?: number; stallPromptedAt?: number; dueAt?: number;
  shippedAt?: number; signedAt?: number; settleEligibleAt?: number; settledBatchId?: SettlementBatchId; weaverStatCountedAt?: number;
  version: number; updatedAt: number;
}
export type ExternalOrderIndexPurpose = "fulfillment" | "resale_dedup";
interface ExternalOrderIndexBase {
  _id: ExternalOrderIndexId; orderId: OrderId; packageId: PackageId; createdAt: number;
}
export interface FulfillmentExternalOrderIndex extends ExternalOrderIndexBase {
  parentExternalOrderId?: string; indexPurpose: "fulfillment";
  returnStationResale?: never; resaleRefundId?: never;
  resaleExpectedSkuCode?: never; resaleExpectedQty?: never; supersededOrderId?: never;
}
export interface ResaleDedupExternalOrderIndex extends ExternalOrderIndexBase {
  parentExternalOrderId?: never; indexPurpose: "resale_dedup";
  returnStationResale: true; resaleRefundId: RefundId;
  resaleExpectedSkuCode?: SkuCode; resaleExpectedQty?: number; supersededOrderId?: OrderId;
}
export type ExternalOrderIndexWriteDoc = FulfillmentExternalOrderIndex | ResaleDedupExternalOrderIndex;
export interface ExternalOrderIndexDoc extends ExternalOrderIndexBase {
  parentExternalOrderId?: string; indexPurpose?: ExternalOrderIndexPurpose;
  returnStationResale?: boolean; resaleRefundId?: RefundId;
  resaleExpectedSkuCode?: SkuCode; resaleExpectedQty?: number; supersededOrderId?: OrderId;
}
export interface DispatchOfferDoc {
  _id: DispatchOfferId; packageId: PackageId; attemptNo: number; weaverId: UserId;
  matchTier: "stock" | "repeat" | "same_province" | "same_region" | "national";
  status: DispatchOfferStatus; offeredAt: number; smsReminderSentAt?: number; expireAt: number;
  respondedAt?: number; yarnAvailabilityConfirmed: boolean; version: number;
}
export interface PhotoReviewDoc {
  _id: PhotoReviewId; scene: "shipment_qc" | "funnel_portfolio" | "funnel_trial";
  targetId: PackageId | RecruitFunnelId | WeaverStockId; weaverId: UserId; skuCode?: SkuCode; itemsSummary?: string; customEmbroideryText?: string;
  photoSlots?: { frontOnScaleCard: string; sidePlumpness: string };
  photoFileIds: string[]; imageHashes: string[]; duplicateFlag: boolean; exifMeta?: Record<string, unknown>;
  isCalibrationSample: boolean; isPublicStandard?: boolean; requiredVotes: number;
  slaDeadlineAt: number; slaAlertedAt?: number; voteCount: number; avgScore?: number; scoreSpread?: number;
  status: PhotoReviewStatus; verdict?: ReviewVerdict; rejectPartTags?: string[]; rejectReason?: string;
  finalDecisionBy?: string; claimedBy?: string; claimedAt?: number; claimExpireAt?: number;
  version: number; createdAt: number; decidedAt?: number;
}
export interface ReviewDecisionDoc {
  _id: ReviewDecisionId; reviewId: PhotoReviewId; reviewerId: ReviewerAccountId; reviewerName: string; skuCode?: SkuCode;
  verdict: ReviewVerdict; partTags: string[]; dwellMs: number; createdAt: number;
}
export interface ShipmentDoc {
  _id: ShipmentId; packageId: PackageId;
  fulfillMode: "douyin_online" | "douyin_erp" | "kuaidi100_pickup" | "weaver_self_ship";
  hubId?: string; pickupWindow?: string; sealedPhotoFileId?: string; doudianAddressAlias?: string;
  senderAddrId?: AddressId; receiverAddrId?: AddressId;
  kuaidi100TaskId?: string; kuaidi100OrderId?: string; pickupCode?: string;
  carrierCode?: string; trackingNo?: TrackingNo; courierName?: string; courierPhone?: string; stationPhone?: string;
  expectedPickupText?: string; dispatchEligibleAt?: number; preferJdUrgentRelay?: boolean;
  reshipRequestedAt?: number; reshipReason?: string; autoReshipCount?: number; excludedCarriers?: string[];
  doudianFlagColor?: "none" | "yellow" | "red" | "green"; pickupScheduledAt?: number; pickedUpAt?: number; labelVerifiedAt?: number;
  anomalyTypes?: string[]; shippingCostFen?: Fen; selfShipReimbFen?: Fen; insuredFeeFen?: Fen;
  pickupRetryCount: number; pickupGenerationOffset?: number; pickupAmbiguousRetryCount?: number; pickupSchedulingLockAt?: number; reconciledBillKeys?: string[];
  voidedTrackingNos?: string[]; reconciledWaybillNetFen?: number; reconciledBillAmountsByKey?: Record<string, number>;
  shipFeeLedgerSeq?: number; shipFeeLedgerNetFen?: Fen;
  wxShippingUploadedAt?: number; wxShippingSyncStatus?: "pending" | "uploaded" | "skipped" | "failed";
  wxShippingLastError?: string; wxShippingRetryCount?: number;
  status: ShipmentStatus; version: number; updatedAt: number;
}
export interface PaymentDoc {
  _id: PaymentId; orderId: OrderId; buyerUserId: UserId; legalEntityId?: string;
  mchId: string; outTradeNo: string; wxTransactionId?: string; amountFen: Fen; wxFeeFen?: Fen;
  prepayId?: string; prepayPayParams?: Record<string, string>; prepayCreatedAt?: number;
  status: PaymentStatus; paidAt?: number; rawNotifyAt?: number;
}
export interface RefundDoc {
  _id: RefundId; orderId: OrderId; packageId: PackageId; channel: OrderChannel;
  trigger: "buyer_pre_dispatch" | "buyer_in_making" | "in_transit_intercept" | "buyer_return_7d" | "quality_defect" | "logistics_loss" | "pilot_deposit";
  autoApproved: boolean; amountFen: Fen; wxRefundId?: string;
  weaverCraftPolicy: "none" | "keep_as_stock" | "keep_paid" | "forfeit_craft_only";
  restockQcPassed?: boolean;
  status: RefundStatus; operatorId?: string; reason: string;
  returnStationStatus?: "received_at_station" | "resold" | "scrapped";
  returnAdvanceFen?: Fen; returnBalanceFen?: Fen; resaleOrderId?: string; resaleCorrectedFromOrderId?: string; resalePriceFen?: Fen; resoldAt?: number;
  courierClaimStatus?: "pending" | "claimed" | "written_off";
  courierClaimedFen?: Fen; courierClaimRefNo?: string; courierClaimUpdatedAt?: number;
  version: number; createdAt: number; completedAt?: number;
}
export interface TicketDoc {
  _id: TicketId; userId: UserId | "admin" | "system" | "usr_admin"; role: "buyer" | "weaver" | "admin";
  type: "order_issue" | "after_sale" | "yarn_issue" | "pattern_bug" | "other";
  relatedId?: string; content: string; photoFileIds: string[]; voiceFileId?: string;
  status: TicketStatus; reply?: string; handlerId?: string;
  alertSeverity?: "warn" | "critical"; pushClaimedAt?: number; pushedAt?: number;
  version: number; createdAt: number; updatedAt: number;
}
export interface YarnCatalogDoc {
  _id: YarnCode; name: string; brand: string; itemType: "yarn" | "accessory_kit" | "material_pack";
  isBase12: boolean; isMaterialPack: boolean; packItems?: Array<{ yarnCode: YarnCode; qty: number }>;
  unitWeightG: number; unitCostFen: Fen; supplierId: string; supplierSkuCode: string;
  status: "active" | "out_of_stock" | "archived";
}
export interface YarnClaimDoc {
  _id: YarnClaimId; weaverId: UserId; weekKey: string; sendAddrId: AddressId;
  items: Array<{ yarnCode: YarnCode; supplierSkuCode: string; qty: number; unitWeightG: number; unitCostFen: Fen }>;
  totalQty: number; materialsCostFen: Fen; shippingFeeFen: Fen; poolDebitFen?: Fen;
  status: YarnClaimStatus; exportBatchId?: string; receivedConfirmedAt?: number; confirmPhotoFileId?: string;
  version: number; createdAt: number;
}
export interface BagStickerDoc {
  _id: BagStickerId; code: string; weaverId: UserId; batchId: BagStickerBatchId; status: BagStickerStatus;
  boundPackageId?: PackageId; boundAt?: number;
  passportClaimedByUserId?: UserId; passportClaimedAt?: number; version: number;
}
export const LEDGER_ACCOUNT_CODES = {
  ASSET_WXPAY_CASH: "ASSET_WXPAY_CASH", ASSET_DOUYIN_AR: "ASSET_DOUYIN_AR",
  ASSET_BANK_CASH: "ASSET_BANK_CASH", ASSET_KD100_PREPAID: "ASSET_KD100_PREPAID",
  LIAB_WEAVER_PAYABLE: "LIAB_WEAVER_PAYABLE", LIAB_YARN_POOL: "LIAB_YARN_POOL",
  LIAB_YARN_PREPAID_RETURN: "LIAB_YARN_PREPAID_RETURN",
  LIAB_WEAVER_DEPOSIT: "LIAB_WEAVER_DEPOSIT", LIAB_CREATOR_PAYABLE: "LIAB_CREATOR_PAYABLE",
  LIAB_SUPPLIER_PAYABLE: "LIAB_SUPPLIER_PAYABLE", REV_PRODUCT_SALES: "REV_PRODUCT_SALES",
  EXP_CRAFT_COST: "EXP_CRAFT_COST", EXP_MATERIAL_COST: "EXP_MATERIAL_COST",
  EXP_SHIPPING_PLATFORM: "EXP_SHIPPING_PLATFORM", EXP_PAYMENT_FEE: "EXP_PAYMENT_FEE", EXP_LOSS_COMP: "EXP_LOSS_COMP",
} as const;
export type LedgerAccountCode = (typeof LEDGER_ACCOUNT_CODES)[keyof typeof LEDGER_ACCOUNT_CODES];
export interface LedgerAccountDoc {
  _id: LedgerAccountCode & LedgerAccountId; name: string;
  category: "asset" | "liability" | "equity" | "revenue" | "expense"; normalSide: "debit" | "credit";
}
export interface LedgerLine { accountCode: LedgerAccountCode; subAccountId?: string; debitFen: Fen; creditFen: Fen }
export interface LedgerEntryDoc {
  _id: LedgerEntryId;
  eventType: "mp_pay" | "pay_fee" | "pkg_accrue" | "yarn_accrue_ship" | "yarn_prepaid_return" | "yarn_out" | "yarn_refund" | "deposit_in" | "deposit_out" | "quality_refund" | "loss_comp" | "return_advance" | "return_resale_balance" | "courier_claim" | "payout" | "ship_fee" | "adjustment";
  bizId: string; legalEntityId?: string; payeeId?: string; subAccountIds?: string[]; settlementBatchId?: string;
  lines: LedgerLine[]; memo: string; createdAt: number;
}
export interface WeaverAccountDoc {
  _id: WeaverAccountId; userId: UserId; yarnPoolBalanceFen: Fen; payableBalanceFen: Fen; depositFen: Fen;
  prepaidYarnBalanceFen?: Fen; version: number; updatedAt: number;
}
export interface StyleEnrollmentDoc {
  _id: StyleEnrollmentId; skuCode: SkuCode; weaverId: UserId; creatorUserId: string;
  status: "applied" | "materials_ready" | "certified" | "revoked";
  certifiedBy?: string; certifiedAt?: number; createdAt: number;
}
export interface SettlementBatchItem {
  weaverId: UserId; weaverNo?: string; realName: string; bankCard: string; amountFen: Fen; packageIds: PackageId[];
  status?: "pending" | "paid" | "failed"; failReason?: string; paidAt?: number;
  entityAmounts?: Record<string, Fen>;
  soleEntity?: string;
}
export interface SettlementBatchDoc {
  _id: SettlementBatchId; batchDate: string; legalEntityId?: string; payeeCount: number; totalAmountFen: Fen;
  items: SettlementBatchItem[]; status: SettlementBatchStatus;
  createdAt: number; confirmingAt?: number; confirmLeaseOwner?: string; confirmLeaseExpiresAt?: number;
  paidAt?: number; voidedAt?: number; voidReason?: string;
}
export interface NotificationDoc {
  _id: NotificationId; userId: UserId | "admin" | "usr_admin"; channel: "subscribe" | "sms" | "restock_watch" | "system_alert";
  scene: string; skuCode?: SkuCode; status: "queued" | "sent" | "watching" | "notified";
  payload?: Record<string, unknown>; createdAt: number; updatedAt: number;
}
export interface SystemConfigDoc {
  _id: string; value: Record<string, unknown>; updatedBy?: string; updatedAt: number; [key: string]: unknown;
}
