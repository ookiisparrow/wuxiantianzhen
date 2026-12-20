import type { CollectionName } from "./collections.ts";
import { AppError, ERROR_CODES } from "./errors.ts";

declare const ENTITY_ID_BRAND: unique symbol;

export type EntityId<Tag extends string> = string & { readonly [ENTITY_ID_BRAND]: Tag };
export type AcceptEntityId<Tag extends string> = [Tag] extends [never] ? string : EntityId<Tag>;
export type EntityIdBuilderInput<Tag extends string> = [Tag] extends [never] ? string : (string & { readonly [ENTITY_ID_BRAND]?: Tag });
export type ExtractEntityBrand<T> = T extends { readonly [ENTITY_ID_BRAND]: infer Tag extends string } ? Tag : never;

export type UserId = EntityId<"UserId">;
export type AddressId = EntityId<"AddressId">;
export type RecruitFunnelId = EntityId<"RecruitFunnelId">;
export type ReviewerAccountId = EntityId<"ReviewerAccountId">;
export type SkuCode = EntityId<"SkuCode">;
export type ProductId = EntityId<"ProductId">;
export type PatternId = EntityId<"PatternId">;
export type PatternModuleId = EntityId<"PatternModuleId">;
export type WeaverStockId = EntityId<"WeaverStockId">;
export type OrderId = EntityId<"OrderId">;
export type PackageId = EntityId<"PackageId">;
export type ExternalOrderIndexId = EntityId<"ExternalOrderIndexId">;
export type DispatchOfferId = EntityId<"DispatchOfferId">;
export type PhotoReviewId = EntityId<"PhotoReviewId">;
export type ReviewDecisionId = EntityId<"ReviewDecisionId">;
export type ShipmentId = EntityId<"ShipmentId">;
export type PaymentId = EntityId<"PaymentId">;
export type RefundId = EntityId<"RefundId">;
export type TicketId = EntityId<"TicketId">;
export type YarnCode = EntityId<"YarnCode">;
export type YarnClaimId = EntityId<"YarnClaimId">;
export type BagStickerId = EntityId<"BagStickerId">;
export type BagStickerBatchId = EntityId<"BagStickerBatchId">;
export type LedgerAccountId = EntityId<"LedgerAccountId">;
export type LedgerEntryId = EntityId<"LedgerEntryId">;
export type WeaverAccountId = EntityId<"WeaverAccountId">;
export type StyleEnrollmentId = EntityId<"StyleEnrollmentId">;
export type SettlementBatchId = EntityId<"SettlementBatchId">;
export type NotificationId = EntityId<"NotificationId">;
export type AuditLogId = EntityId<"AuditLogId">;
export type TrackingNo = EntityId<"TrackingNo">;

export type CollectionIdBrandMap = {
  readonly users: "UserId";
  readonly addresses: "AddressId";
  readonly recruitFunnel: "RecruitFunnelId";
  readonly reviewers: "ReviewerAccountId";
  readonly styles: "SkuCode";
  readonly products: "ProductId";
  readonly patterns: "PatternId";
  readonly patternModules: "PatternModuleId";
  readonly weaverStock: "WeaverStockId";
  readonly orders: "OrderId";
  readonly orderPackages: "PackageId";
  readonly externalOrderIndex: "ExternalOrderIndexId";
  readonly dispatchOffers: "DispatchOfferId";
  readonly photoReviews: "PhotoReviewId";
  readonly reviewDecisions: "ReviewDecisionId";
  readonly shipments: "ShipmentId";
  readonly payments: "PaymentId";
  readonly refunds: "RefundId";
  readonly tickets: "TicketId";
  readonly yarnCatalog: "YarnCode";
  readonly yarnClaims: "YarnClaimId";
  readonly bagStickers: "BagStickerId";
  readonly ledgerAccounts: "LedgerAccountId";
  readonly ledgerEntries: "LedgerEntryId";
  readonly weaverAccounts: "WeaverAccountId";
  readonly styleEnrollments: "StyleEnrollmentId";
  readonly settlementBatches: "SettlementBatchId";
  readonly notifications: "NotificationId";
  readonly auditLog: "AuditLogId";
  readonly config: never;
};

type _AssertCollectionIdBrandMapComplete =
  CollectionName extends keyof CollectionIdBrandMap
    ? keyof CollectionIdBrandMap extends CollectionName
      ? true
      : never
    : never;
const _collectionIdBrandMapComplete: _AssertCollectionIdBrandMapComplete = true;
void _collectionIdBrandMapComplete;

const UNSAFE_ENTITY_ID_RE = /[\s/?#%\\\x00-\x1f\x7f]|\.\./;
const FORBIDDEN_ENTITY_IDS = new Set([".", "..", "__proto__", "constructor", "prototype"]);
const MAX_ENTITY_ID_LEN = 256;

export function assertSafeDocId(raw: string, label = "id"): string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_ENTITY_ID_LEN ||
    FORBIDDEN_ENTITY_IDS.has(raw) ||
    UNSAFE_ENTITY_ID_RE.test(raw)
  ) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `Invalid ${label}: empty, overlength, or contains forbidden path/query/control characters`,
    );
  }
  return raw;
}

export function parseEntityId<Tag extends string>(raw: EntityIdBuilderInput<Tag>, label = "id"): EntityId<Tag> {
  if (typeof raw !== "string") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid ${label}: expected string`);
  }
  return assertSafeDocId(raw.trim(), label) as EntityId<Tag>;
}

export const asUserId = (raw: EntityIdBuilderInput<"UserId">, label = "userId"): UserId => parseEntityId<"UserId">(raw, label);
export const asAddressId = (raw: EntityIdBuilderInput<"AddressId">, label = "addressId"): AddressId => parseEntityId<"AddressId">(raw, label);
export const asRecruitFunnelId = (raw: EntityIdBuilderInput<"RecruitFunnelId">, label = "recruitFunnelId"): RecruitFunnelId => parseEntityId<"RecruitFunnelId">(raw, label);
export const asReviewerAccountId = (raw: EntityIdBuilderInput<"ReviewerAccountId">, label = "reviewerAccountId"): ReviewerAccountId => parseEntityId<"ReviewerAccountId">(raw, label);
export const asSkuCode = (raw: EntityIdBuilderInput<"SkuCode">, label = "skuCode"): SkuCode => parseEntityId<"SkuCode">(raw, label);
export const asProductId = (raw: EntityIdBuilderInput<"ProductId">, label = "productId"): ProductId => parseEntityId<"ProductId">(raw, label);
export const asPatternId = (raw: EntityIdBuilderInput<"PatternId">, label = "patternId"): PatternId => parseEntityId<"PatternId">(raw, label);
export const asPatternModuleId = (raw: EntityIdBuilderInput<"PatternModuleId">, label = "patternModuleId"): PatternModuleId => parseEntityId<"PatternModuleId">(raw, label);
export const asWeaverStockId = (raw: EntityIdBuilderInput<"WeaverStockId">, label = "weaverStockId"): WeaverStockId => parseEntityId<"WeaverStockId">(raw, label);
export const asOrderId = (raw: EntityIdBuilderInput<"OrderId">, label = "orderId"): OrderId => parseEntityId<"OrderId">(raw, label);
export const asPackageId = (raw: EntityIdBuilderInput<"PackageId">, label = "packageId"): PackageId => parseEntityId<"PackageId">(raw, label);
export const asExternalOrderIndexId = (raw: EntityIdBuilderInput<"ExternalOrderIndexId">, label = "externalOrderIndexId"): ExternalOrderIndexId => parseEntityId<"ExternalOrderIndexId">(raw, label);
export const asDispatchOfferId = (raw: EntityIdBuilderInput<"DispatchOfferId">, label = "dispatchOfferId"): DispatchOfferId => parseEntityId<"DispatchOfferId">(raw, label);
export const asPhotoReviewId = (raw: EntityIdBuilderInput<"PhotoReviewId">, label = "photoReviewId"): PhotoReviewId => parseEntityId<"PhotoReviewId">(raw, label);
export const asReviewDecisionId = (raw: EntityIdBuilderInput<"ReviewDecisionId">, label = "reviewDecisionId"): ReviewDecisionId => parseEntityId<"ReviewDecisionId">(raw, label);
export const asShipmentId = (raw: EntityIdBuilderInput<"ShipmentId">, label = "shipmentId"): ShipmentId => parseEntityId<"ShipmentId">(raw, label);
export const asPaymentId = (raw: EntityIdBuilderInput<"PaymentId">, label = "paymentId"): PaymentId => parseEntityId<"PaymentId">(raw, label);
export const asRefundId = (raw: EntityIdBuilderInput<"RefundId">, label = "refundId"): RefundId => parseEntityId<"RefundId">(raw, label);
export const asTicketId = (raw: EntityIdBuilderInput<"TicketId">, label = "ticketId"): TicketId => parseEntityId<"TicketId">(raw, label);
export const asYarnCode = (raw: EntityIdBuilderInput<"YarnCode">, label = "yarnCode"): YarnCode => parseEntityId<"YarnCode">(raw, label);
export const asYarnClaimId = (raw: EntityIdBuilderInput<"YarnClaimId">, label = "yarnClaimId"): YarnClaimId => parseEntityId<"YarnClaimId">(raw, label);
export const asBagStickerId = (raw: EntityIdBuilderInput<"BagStickerId">, label = "bagStickerId"): BagStickerId => parseEntityId<"BagStickerId">(raw, label);
export const asBagStickerBatchId = (raw: EntityIdBuilderInput<"BagStickerBatchId">, label = "bagStickerBatchId"): BagStickerBatchId => parseEntityId<"BagStickerBatchId">(raw, label);
export const asLedgerAccountId = (raw: EntityIdBuilderInput<"LedgerAccountId">, label = "ledgerAccountId"): LedgerAccountId => parseEntityId<"LedgerAccountId">(raw, label);
export const asLedgerEntryId = (raw: EntityIdBuilderInput<"LedgerEntryId">, label = "ledgerEntryId"): LedgerEntryId => parseEntityId<"LedgerEntryId">(raw, label);
export const asWeaverAccountId = (raw: EntityIdBuilderInput<"WeaverAccountId">, label = "weaverAccountId"): WeaverAccountId => parseEntityId<"WeaverAccountId">(raw, label);
export const asStyleEnrollmentId = (raw: EntityIdBuilderInput<"StyleEnrollmentId">, label = "styleEnrollmentId"): StyleEnrollmentId => parseEntityId<"StyleEnrollmentId">(raw, label);
export const asSettlementBatchId = (raw: EntityIdBuilderInput<"SettlementBatchId">, label = "settlementBatchId"): SettlementBatchId => parseEntityId<"SettlementBatchId">(raw, label);
export const asNotificationId = (raw: EntityIdBuilderInput<"NotificationId">, label = "notificationId"): NotificationId => parseEntityId<"NotificationId">(raw, label);
export const asAuditLogId = (raw: EntityIdBuilderInput<"AuditLogId">, label = "auditLogId"): AuditLogId => parseEntityId<"AuditLogId">(raw, label);
export const asTrackingNo = (raw: EntityIdBuilderInput<"TrackingNo">, label = "trackingNo"): TrackingNo => parseEntityId<"TrackingNo">(raw, label);
