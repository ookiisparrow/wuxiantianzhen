import type { Fen, YarnBomEntry } from "./money.ts";
import type {
  BagStickerStatus,
  DispatchOfferStatus,
  OrderPackageStatus,
  PhotoReviewStatus,
  RecruitFunnelStage,
  RefundStatus,
  ShipmentStatus,
  TicketStatus,
  YarnClaimStatus,
} from "./status.ts";

export type UserRole = "buyer" | "weaver" | "reviewer" | "creator" | "admin";
export type VerifyLevel = "none" | "phone" | "payee" | "full";
export type WeaverPool = "live" | "mp";
export type OrderChannel = "douyin_online" | "mp_wechat";
export type RegionCode = "jzh" | "north" | "sw_ygc" | "nw" | "south_central";
export type SilentPoolTier = "priority" | "reserve" | "silent_hold";
export type ShippingMode = "auto_pickup" | "self_dropoff";
export type DoudianAddrSyncState =
  | "pending_sync"
  | "synced"
  | "dirty_addr_changed"
  | "cold_evicted"
  | "retired";

export type ReviewVerdict = "exquisite" | "pass" | "reject";
export const REVIEW_REJECT_PART_TAGS = [
  "尺寸超差",
  "五官歪斜",
  "瘪塌露棉",
  "收口线头",
  "脏污杂色",
  "直绣字母有误",
] as const;
export type ReviewRejectPartTag = (typeof REVIEW_REJECT_PART_TAGS)[number];

// 1) users — _id MUST be internal usr_<ulid>, NEVER openid
export interface UserDoc {
  _id: string;
  buyerOpenid?: string;
  weaverOpenid?: string;
  unionid?: string;
  legacyBuyerOpenids?: string[];
  legacyWeaverOpenids?: string[];
  legacyUnionids?: string[];
  phone: string;
  nickname?: string;
  avatarFileId?: string;
  roles: UserRole[];
  tags: string[];
  verifyLevel: VerifyLevel;
  realName?: string;
  idCardHash?: string;
  bankName?: string;
  bankCardLast4?: string;
  bankCardEncrypted?: string;

  // Weaver fields
  weaverNo?: string;
  regionCode?: RegionCode;
  poolTier?: SilentPoolTier;
  shippingMode?: ShippingMode;
  pool?: WeaverPool;
  poolRank?: number;
  cityQuotaKey?: string;
  funnelStage: "none" | RecruitFunnelStage;
  ageConfirmedAt?: number;
  contractSignedAt?: number;
  contractVersion?: string;
  acceptingOrders: boolean;
  acceptsTrial: boolean;
  restDays: string[];
  dailyCapacityMin: number;
  speedFactor: number; // default 1.0, range [0.6, 1.3]
  stockQuota: Record<string, number>;
  savedYarnDraft?: Record<string, number>;
  creditScore: number;
  consecutiveTimeouts: number;
  pauseUntil?: number;
  doudianShopId?: string;
  doudianAddressAlias?: string;
  doudianAddrSyncState?: DoudianAddrSyncState;
  defaultSendAddrId?: string;

  // Reserved seams
  orgId?: string;
  creatorLevel?: number;

  createdAt: number;
  updatedAt: number;
}

// 2) addresses — cloud-function-only access
export interface AddressDoc {
  _id: string;
  ownerUserId: string;
  type: "buyer_recv" | "weaver_send";
  contactName: string;
  contactPhone: string;
  province: string;
  city: string;
  district: string;
  detail: string;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

// 3) recruitFunnel — finalized zero-deposit funnel + silent pool + supply-demand capacity gate
export interface RecruitFunnelDoc {
  _id: string; // funnel_${userId}
  userId: string;
  stage: RecruitFunnelStage;
  silentPool?: SilentPoolTier;
  regionCheckPassed: boolean;
  ageConfirmed?: boolean;
  quizAttempts: number;
  portfolioAttempts: number;
  portfolioReviewId?: string;
  examSampleCode?: string;
  trialAttempts: number;
  trialReviewId?: string;
  trialPassedAt?: number;
  sampleAttempts: number;
  sampleShippingMode?: ShippingMode;
  sampleTrackingNo?: string;
  samplePickupWindow?: string;
  samplePickupTaskId?: string;
  samplePickupCode?: string;
  sampleShippedAt?: number;
  sampleReceivedAt?: number;
  sampleInspectResult?: "pass" | "fail";
  contractSignedAt?: number;
  contractVersion?: string;
  initialYarnOrderId?: string;
  starterKitStatus?: "pending_pack" | "shipped" | "received";
  starterKitTrackingNo?: string;
  starterKitCarrier?: string;
  starterKitCostFen?: Fen;
  starterKitShippedAt?: number;
  starterKitReceivedAt?: number;
  exitedAt?: number;
  // Historical pilot compatibility fields (deposit abolished 2026-11-27)
  depositStatus?: "unpaid" | "paid" | "refunded" | "abolished";
  depositAmountFen?: Fen;
  depositRefId?: string;
  cooldownUntil?: number;
  firstOrderPkgId?: string;
  version: number;
  updatedAt: number;
}

// 4) reviewers — platform-assigned reviewer accounts
export interface ReviewerAccountDoc {
  _id: string; // revacc_${username}
  username: string;
  displayName: string;
  passwordHash: string; // scrypt$<saltHex>$<hashHex>
  status: "active" | "disabled";
  boundUserId?: string;
  todayCount: number;
  todayDate: string;
  totalCount: number;
  exquisiteCount: number;
  passCount: number;
  rejectCount: number;
  createdAt: number;
  updatedAt: number;
}

// 5) styles — BOM + Craft-KOL seams
export interface StyleDoc {
  _id: string; // skuCode
  name: string;
  riskClass: "core" | "trial";
  standardMin: number;
  patternId: string;
  yarnBom: YarnBomEntry[];
  wasteRateBp: number;
  extraAccessoryCostFen: Fen;
  materialCostFen: Fen;
  yarnPoolAccrualFen: Fen; // >= materialCostFen, baked into product price
  craftFeeFen: Fen; // pure labor fee
  weaverShipShareFen: Fen;
  // Craft-KOL & copyright seams
  ownerType: "platform" | "creator";
  creatorUserId?: string;
  tutorialVideoUrl?: string;
  qcOwner: "reviewer_or_admin" | "creator_led";
  royaltyFen: Fen;
  creatorQcFeeFen: Fen;
  trafficCommissionBp: number;
  requiresEnrollment: boolean;
  enrollmentQuota?: number;
  enrollmentMinOrderCount?: number;
  licenseDocId?: string;
  status: "draft" | "active" | "archived";
}

// 6) products
export interface ProductDoc {
  _id: string;
  skuCode: string;
  saleType: "made_to_order" | "ready_stock";
  title: string;
  coverFileIds: string[];
  detailFileIds: string[];
  priceFen: Fen;
  buyerShipFeeFen: Fen;
  etaText: string;
  sortOrder: number;
  isOnSale: boolean;
  updatedAt: number;
}

// 7) patterns & patternModules (composable Lego pattern blocks)
export interface PatternStep {
  rowNo: number;
  text: string;
  stitchCount?: number;
  note?: string;
  imageFileId?: string;
}

export interface PatternModuleDoc {
  _id: string; // mod_<code>
  name: string;
  category: "body" | "head" | "outfit" | "accessory" | "joint";
  standardMin: number;
  yarnBom: YarnBomEntry[];
  extraAccessoryCostFen: Fen;
  steps: PatternStep[];
  authorUserId: string;
  status: "draft" | "approved" | "archived";
  updatedAt: number;
}

export interface PatternDoc {
  _id: string;
  skuCode: string;
  version: number;
  sourceModuleIds?: string[];
  parts: Array<{
    partName: string;
    moduleId?: string;
    steps: PatternStep[];
  }>;
  authorUserId: string;
  copyrightDocId?: string;
  status: "draft" | "approved";
  updatedAt: number;
}

// 8) weaverStock — ready stock with atomic 15-min reservation lock
export interface WeaverStockDoc {
  _id: string; // stock_${weaverId}_${skuCode}
  weaverId: string;
  skuCode: string;
  availableQty: number;
  reservedQty: number;
  reservations: Array<{
    orderId: string;
    qty: number;
    expireAt: number;
    paid?: boolean;
    packageId?: string;
  }>;
  items: Array<{
    sourceType: "cancelled_order" | "premade_quota";
    sourcePkgId?: string;
    reviewId?: string;
    createdAt: number;
    clearedAt?: number;
  }>;
  oldestCreatedAt: number;
  version: number;
  updatedAt: number;
}

// 9) orders
export interface OrderDoc {
  _id: string;
  channel: OrderChannel;
  legalEntityId?: string;
  doudianShopId?: string;
  externalOrderId?: string;
  buyerUserId?: string;
  referrerCreatorId?: string; // Craft-KOL traffic attribution seam
  receiverAddrId?: string;
  productId?: string;
  skuCode: string;
  qty: number;
  totalPaidFen: Fen;
  buyerShipFeeFen: Fen;
  paymentId?: string;
  status: "unpaid" | "paid" | "fulfilled" | "refunding" | "refunded" | "closed";
  paidAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface PackageItemSnapshot {
  skuCode: string;
  skuName?: string;
  qty: number;
  standardMin: number;
  yarnBomSnapshot: Array<{ yarnCode: string; consumedG: number }>;
  materialCostFen: Fen;
  craftFeeFen: Fen;
  yarnPoolAccrualFen: Fen;
  weaverShipShareFen: Fen;
  saleType: "made_to_order" | "ready_stock";
}

// 10) orderPackages
export interface OrderPackageDoc {
  _id: string;
  channel: OrderChannel;
  legalEntityId?: string;
  doudianShopId?: string;
  poolTarget: WeaverPool;
  orderIds: string[];
  externalOrderIds: string[];
  buyerUserId?: string;
  buyerProvince: string;
  buyerCity: string;
  mergeKey?: string;
  itemsSnapshot: PackageItemSnapshot[];
  totalMin: number;
  status: OrderPackageStatus;
  assignedWeaverId?: string;
  queueSeq?: number;
  isReadyStockReuse: boolean;
  attemptCount: number;
  lastManualResetAttempt?: number;
  reviewMode: "required" | "sampled" | "skip";
  bagQrCode?: string;
  dispatchableAt: number;
  acceptedAt?: number;
  lastProgressAt?: number;
  stallPromptedAt?: number;
  dueAt?: number;
  shippedAt?: number;
  signedAt?: number;
  settleEligibleAt?: number;
  settledBatchId?: string;
  version: number;
  updatedAt: number;
}

// 11) externalOrderIndex
export interface ExternalOrderIndexDoc {
  _id: string; // ${channel}:${externalOrderId}
  orderId: string;
  packageId: string;
  createdAt: number;
}

// 12) dispatchOffers
export interface DispatchOfferDoc {
  _id: string; // offer_${packageId}_${attemptNo}
  packageId: string;
  attemptNo: number;
  weaverId: string;
  matchTier: "stock" | "repeat" | "same_province" | "same_region" | "national";
  status: DispatchOfferStatus;
  offeredAt: number;
  smsReminderSentAt?: number;
  expireAt: number;
  respondedAt?: number;
  yarnAvailabilityConfirmed: boolean;
  version: number;
}

// 13) photoReviews
export interface PhotoReviewDoc {
  _id: string;
  scene: "shipment_qc" | "funnel_portfolio" | "funnel_trial";
  targetId: string;
  weaverId: string;
  skuCode?: string;
  customEmbroideryText?: string;
  photoSlots?: {
    frontOnScaleCard: string;
    sidePlumpness: string;
  };
  photoFileIds: string[];
  imageHashes: string[];
  duplicateFlag: boolean;
  exifMeta?: Record<string, unknown>;
  isCalibrationSample: boolean;
  isPublicStandard?: boolean;
  requiredVotes: number;
  slaDeadlineAt: number;
  voteCount: number;
  avgScore?: number;
  scoreSpread?: number;
  status: PhotoReviewStatus;
  verdict?: ReviewVerdict;
  rejectPartTags?: string[];
  rejectReason?: string;
  finalDecisionBy?: string;
  version: number;
  createdAt: number;
  decidedAt?: number;
}

// 14) reviewDecisions
export interface ReviewDecisionDoc {
  _id: string; // dec_${reviewId}_${reviewerId}
  reviewId: string;
  reviewerId: string;
  reviewerName: string;
  skuCode?: string;
  verdict: ReviewVerdict;
  partTags: string[];
  dwellMs: number;
  createdAt: number;
}

// 15) shipments
export interface ShipmentDoc {
  _id: string; // ship_${packageId}
  packageId: string;
  fulfillMode: "douyin_online" | "douyin_erp" | "kuaidi100_pickup" | "weaver_self_ship";
  hubId?: string;
  pickupWindow?: string;
  sealedPhotoFileId?: string;
  doudianAddressAlias?: string;
  senderAddrId?: string;
  receiverAddrId?: string;
  kuaidi100TaskId?: string;
  kuaidi100OrderId?: string;
  pickupCode?: string;
  carrierCode?: string;
  trackingNo?: string;
  pickedUpAt?: number;
  labelVerifiedAt?: number;
  anomalyTypes?: string[];
  shippingCostFen?: Fen;
  selfShipReimbFen?: Fen;
  insuredFeeFen?: Fen;
  pickupRetryCount: number;
  wxShippingUploadedAt?: number;
  wxShippingSyncStatus?: "pending" | "uploaded" | "skipped" | "failed";
  wxShippingLastError?: string;
  status: ShipmentStatus;
  version: number;
  updatedAt: number;
}

// 16) payments
export interface PaymentDoc {
  _id: string; // pay_${orderId}
  orderId: string;
  buyerUserId: string;
  legalEntityId?: string;
  mchId: string;
  outTradeNo: string;
  wxTransactionId?: string;
  amountFen: Fen;
  wxFeeFen?: Fen;
  status: "init" | "paid" | "closed";
  paidAt?: number;
  rawNotifyAt?: number;
}

// 17) refunds
export interface RefundDoc {
  _id: string; // ref_${orderId}_${seq}
  orderId: string;
  packageId: string;
  channel: OrderChannel;
  trigger: "buyer_pre_dispatch" | "buyer_in_making" | "buyer_return_7d" | "quality_defect" | "logistics_loss";
  autoApproved: boolean;
  amountFen: Fen;
  wxRefundId?: string;
  weaverCraftPolicy: "none" | "keep_as_stock" | "keep_paid" | "forfeit_craft_only";
  status: RefundStatus;
  operatorId?: string;
  reason: string;
  // Platform return station two-stage payout (Douyin 7-day no-reason return)
  returnStationStatus?: "received_at_station" | "resold" | "scrapped";
  returnAdvanceFen?: Fen;
  returnBalanceFen?: Fen;
  resaleOrderId?: string;
  resalePriceFen?: Fen;
  resoldAt?: number;
  // Courier loss claim tracking after immediate weaver payout
  courierClaimStatus?: "pending" | "claimed" | "written_off";
  courierClaimedFen?: Fen;
  courierClaimRefNo?: string;
  courierClaimUpdatedAt?: number;
  version: number;
  createdAt: number;
  completedAt?: number;
}

// 18) tickets
export interface TicketDoc {
  _id: string;
  userId: string;
  role: "buyer" | "weaver";
  type: "order_issue" | "after_sale" | "yarn_issue" | "pattern_bug" | "other";
  relatedId?: string;
  content: string;
  photoFileIds: string[];
  status: TicketStatus;
  reply?: string;
  handlerId?: string;
  version: number;
  createdAt: number;
  updatedAt: number;
}

// 19) yarnCatalog
export interface YarnCatalogDoc {
  _id: string; // yarnCode
  name: string;
  brand: string;
  itemType: "yarn" | "accessory_kit" | "material_pack";
  isBase12: boolean;
  isMaterialPack: boolean;
  packItems?: Array<{ yarnCode: string; qty: number }>;
  unitWeightG: number;
  unitCostFen: Fen;
  supplierId: string;
  supplierSkuCode: string;
  status: "active" | "out_of_stock" | "archived";
}

// 20) yarnClaims
export interface YarnClaimDoc {
  _id: string; // claim_${weaverId}_${weekKey}
  weaverId: string;
  weekKey: string;
  sendAddrId: string;
  items: Array<{
    yarnCode: string;
    supplierSkuCode: string;
    qty: number;
    unitWeightG: number;
    unitCostFen: Fen;
  }>;
  totalQty: number;
  materialsCostFen: Fen;
  shippingFeeFen: Fen;
  poolDebitFen?: Fen;
  status: YarnClaimStatus;
  exportBatchId?: string;
  receivedConfirmedAt?: number;
  confirmPhotoFileId?: string;
  version: number;
  createdAt: number;
}

// 21) bagStickers
export interface BagStickerDoc {
  _id: string; // stk_<code>
  code: string;
  weaverId: string;
  batchId: string;
  status: BagStickerStatus;
  boundPackageId?: string;
  boundAt?: number;
  version: number;
}

// 22) ledgerAccounts
export const LEDGER_ACCOUNT_CODES = {
  ASSET_WXPAY_CASH: "ASSET_WXPAY_CASH",
  ASSET_DOUYIN_AR: "ASSET_DOUYIN_AR",
  ASSET_BANK_CASH: "ASSET_BANK_CASH",
  ASSET_KD100_PREPAID: "ASSET_KD100_PREPAID",
  LIAB_WEAVER_PAYABLE: "LIAB_WEAVER_PAYABLE",
  LIAB_YARN_POOL: "LIAB_YARN_POOL",
  LIAB_WEAVER_DEPOSIT: "LIAB_WEAVER_DEPOSIT",
  LIAB_CREATOR_PAYABLE: "LIAB_CREATOR_PAYABLE",
  LIAB_SUPPLIER_PAYABLE: "LIAB_SUPPLIER_PAYABLE",
  REV_PRODUCT_SALES: "REV_PRODUCT_SALES",
  EXP_CRAFT_COST: "EXP_CRAFT_COST",
  EXP_MATERIAL_COST: "EXP_MATERIAL_COST",
  EXP_SHIPPING_PLATFORM: "EXP_SHIPPING_PLATFORM",
  EXP_PAYMENT_FEE: "EXP_PAYMENT_FEE",
  EXP_LOSS_COMP: "EXP_LOSS_COMP",
} as const;

export type LedgerAccountCode = (typeof LEDGER_ACCOUNT_CODES)[keyof typeof LEDGER_ACCOUNT_CODES];

export interface LedgerAccountDoc {
  _id: LedgerAccountCode;
  name: string;
  category: "asset" | "liability" | "equity" | "revenue" | "expense";
  normalSide: "debit" | "credit";
}

export interface LedgerLine {
  accountCode: LedgerAccountCode;
  subAccountId?: string; // e.g., weaverId for LIAB_YARN_POOL / LIAB_WEAVER_PAYABLE / LIAB_WEAVER_DEPOSIT
  debitFen: Fen;
  creditFen: Fen;
}

// 23) ledgerEntries — immutable double-entry fact table
export interface LedgerEntryDoc {
  _id: string; // deterministic idempotency key
  eventType:
    | "mp_pay"
    | "pay_fee"
    | "pkg_accrue"
    | "yarn_out"
    | "yarn_refund"
    | "deposit_in"
    | "deposit_out"
    | "quality_refund"
    | "loss_comp"
    | "return_advance"
    | "return_resale_balance"
    | "courier_claim"
    | "payout"
    | "ship_fee"
    | "adjustment";
  bizId: string;
  legalEntityId?: string;
  payeeId?: string;
  settlementBatchId?: string;
  lines: LedgerLine[];
  memo: string;
  createdAt: number;
}

// 24) weaverAccounts — atomic balance concurrency gatekeeper
export interface WeaverAccountDoc {
  _id: string; // acc_${userId}
  userId: string;
  yarnPoolBalanceFen: Fen;
  payableBalanceFen: Fen;
  depositFen: Fen;
  version: number;
  updatedAt: number;
}

// 25) styleEnrollments — Craft-KOL special-material limited enrollment seam
export interface StyleEnrollmentDoc {
  _id: string; // enroll_${skuCode}_${weaverId}
  skuCode: string;
  weaverId: string;
  creatorUserId: string;
  status: "applied" | "materials_ready" | "certified" | "revoked";
  certifiedBy?: string;
  certifiedAt?: number;
  createdAt: number;
}

// System collections
export interface NotificationDoc {
  _id: string;
  userId: string;
  channel: "subscribe" | "sms" | "restock_watch" | "system_alert";
  scene: string;
  skuCode?: string;
  status: "queued" | "sent" | "watching" | "notified";
  payload?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface SystemConfigDoc {
  _id: string;
  value: Record<string, unknown>;
  updatedBy?: string;
  updatedAt: number;
  [key: string]: unknown;
}
