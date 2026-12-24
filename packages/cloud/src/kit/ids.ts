import crypto from "node:crypto";
import {
  asAddressId, asAuditLogId, asBagStickerId, asDispatchOfferId, asExternalOrderIndexId,
  asLedgerEntryId, asNotificationId, asOrderId, asPackageId, asPatternId, asPaymentId,
  asPhotoReviewId, asProductId, asRecruitFunnelId, asRefundId, asReviewDecisionId,
  asReviewerAccountId, asShipmentId, asStyleEnrollmentId, asTicketId, asUserId,
  asWeaverAccountId, asWeaverStockId, asYarnClaimId,
  type AddressId, type AuditLogId, type BagStickerId, type DispatchOfferId,
  type EntityIdBuilderInput, type ExternalOrderIndexId, type LedgerEntryId, type NotificationId, type OrderChannel,
  type OrderId, type PackageId, type PatternId, type PaymentId, type PhotoReviewId,
  type ProductId, type RecruitFunnelId, type RefundId, type ReviewDecisionId,
  type ReviewerAccountId, type ShipmentId, type StyleEnrollmentId, type TicketId, type UserId,
  type WeaverAccountId, type WeaverStockId, type YarnClaimId,
} from "@wxtz/shared";

function prefixedId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36).padStart(9, "0")}${crypto.randomBytes(5).toString("hex")}`;
}
export const newUserId = (): UserId => asUserId(prefixedId("usr"));
export const newAddressId = (): AddressId => asAddressId(prefixedId("addr"));
export const newOrderId = (): OrderId => asOrderId(prefixedId("ord"));
export const newPackageId = (): PackageId => asPackageId(prefixedId("pkg"));
export const newReviewId = (): PhotoReviewId => asPhotoReviewId(prefixedId("rev"));
export const newTicketId = (): TicketId => asTicketId(prefixedId("tkt"));
export const newAuditId = (): AuditLogId => asAuditLogId(prefixedId("aud"));
export const newNotificationId = (): NotificationId => asNotificationId(prefixedId("ntf"));
export const newProductId = (): ProductId => asProductId(prefixedId("prod"));
export const newPatternId = (): PatternId => asPatternId(prefixedId("pat"));
export const recruitFunnelId = (userId: EntityIdBuilderInput<"UserId">): RecruitFunnelId => asRecruitFunnelId(`funnel_${userId}`);
export const reviewerAccountId = (username: string): ReviewerAccountId => asReviewerAccountId(`revacc_${username.trim().toLowerCase()}`);
export const weaverAccountId = (userId: EntityIdBuilderInput<"UserId">): WeaverAccountId => asWeaverAccountId(`acc_${userId}`);
export const weaverStockId = (weaverId: EntityIdBuilderInput<"UserId">, skuCode: EntityIdBuilderInput<"SkuCode">): WeaverStockId => asWeaverStockId(`stock_${weaverId}_${skuCode}`);
export const styleEnrollmentId = (skuCode: EntityIdBuilderInput<"SkuCode">, weaverId: EntityIdBuilderInput<"UserId">): StyleEnrollmentId => asStyleEnrollmentId(`enroll_${skuCode}_${weaverId}`);
export const externalOrderIndexId = (channel: OrderChannel, externalOrderId: string): ExternalOrderIndexId => asExternalOrderIndexId(`${channel}:${externalOrderId}`);
export const dispatchOfferId = (packageId: EntityIdBuilderInput<"PackageId">, attemptNo: number): DispatchOfferId => asDispatchOfferId(`offer_${packageId}_${attemptNo}`);
export const reviewDecisionId = (reviewId: EntityIdBuilderInput<"PhotoReviewId">, reviewerId: EntityIdBuilderInput<"ReviewerAccountId">): ReviewDecisionId => asReviewDecisionId(`dec_${reviewId}_${reviewerId}`);
export const shipmentId = (packageId: EntityIdBuilderInput<"PackageId">): ShipmentId => asShipmentId(`ship_${packageId}`);
export const paymentId = (orderId: EntityIdBuilderInput<"OrderId">): PaymentId => asPaymentId(`pay_${orderId}`);
export const refundId = (orderId: EntityIdBuilderInput<"OrderId">, seq: number): RefundId => asRefundId(`ref_${orderId}_${seq}`);
export const yarnClaimId = (weaverId: EntityIdBuilderInput<"UserId">, weekKey: string): YarnClaimId => asYarnClaimId(`claim_${weaverId}_${weekKey}`);
export const bagStickerId = (code: string): BagStickerId => asBagStickerId(`stk_${code}`);
export const restockReminderId = (userId: EntityIdBuilderInput<"UserId">, skuCode: EntityIdBuilderInput<"SkuCode">): NotificationId => asNotificationId(`ntf_restock_${userId}_${skuCode}`);
export const ledgerKeyPay = (orderId: EntityIdBuilderInput<"OrderId">): LedgerEntryId => asLedgerEntryId(`pay:${orderId}`);
export const ledgerKeyAccrue = (pkgId: EntityIdBuilderInput<"PackageId">): LedgerEntryId => asLedgerEntryId(`accrue:${pkgId}`);
export const ledgerKeyAccrueYarn = (pkgId: EntityIdBuilderInput<"PackageId">): LedgerEntryId => asLedgerEntryId(`accrue_yarn:${pkgId}`);
export const ledgerKeyPrepaidYarnReturn = (pkgId: EntityIdBuilderInput<"PackageId">): LedgerEntryId => asLedgerEntryId(`yarn_prepaid_ret:${pkgId}`);
export const ledgerKeyYarnOut = (claimId: EntityIdBuilderInput<"YarnClaimId">): LedgerEntryId => asLedgerEntryId(`yarn_out:${claimId}`);
export const ledgerKeyYarnRefund = (claimId: EntityIdBuilderInput<"YarnClaimId">): LedgerEntryId => asLedgerEntryId(`yarn_refund:${claimId}`);
export const ledgerKeyDepositIn = (userId: EntityIdBuilderInput<"UserId">, cycle = 1): LedgerEntryId =>
  asLedgerEntryId(cycle <= 1 ? `deposit_in:${userId}` : `deposit_in:${userId}:c${cycle}`);
export const ledgerKeyDepositOut = (userId: EntityIdBuilderInput<"UserId">, cycle = 1): LedgerEntryId =>
  asLedgerEntryId(cycle <= 1 ? `deposit_out:${userId}` : `deposit_out:${userId}:c${cycle}`);
export const ledgerKeyQualityRefund = (refId: EntityIdBuilderInput<"RefundId">): LedgerEntryId => asLedgerEntryId(`qual_ref:${refId}`);
export const ledgerKeyLossComp = (pkgId: EntityIdBuilderInput<"PackageId">): LedgerEntryId => asLedgerEntryId(`loss_comp:${pkgId}`);
export const ledgerKeyReturnAdvance = (pkgId: EntityIdBuilderInput<"PackageId">): LedgerEntryId => asLedgerEntryId(`ret_adv:${pkgId}`);
export const ledgerKeyReturnResaleBalance = (pkgId: EntityIdBuilderInput<"PackageId">): LedgerEntryId => asLedgerEntryId(`ret_bal:${pkgId}`);
export const ledgerKeyCourierClaim = (refId: EntityIdBuilderInput<"RefundId">): LedgerEntryId => asLedgerEntryId(`courier_claim:${refId}`);
export const ledgerKeyPayout = (batchId: EntityIdBuilderInput<"SettlementBatchId">, payeeId: EntityIdBuilderInput<"UserId">): LedgerEntryId => asLedgerEntryId(`payout:${batchId}:${payeeId}`);
export const ledgerKeyShipFee = (pkgId: EntityIdBuilderInput<"PackageId">): LedgerEntryId => asLedgerEntryId(`ship_fee:${pkgId}`);
