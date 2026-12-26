import type {
  AddressDoc,
  NotificationDoc,
  OrderDoc,
  PaymentDoc,
  ProductDoc,
  RefundDoc,
  TicketDoc,
} from "../schemas.ts";
import type { OrderPackageStatus, ShipmentStatus } from "../status.ts";
import type { BuyerRefundTrigger } from "./metaContracts.ts";
import type { CloudAddressInput, CloudTicketSubmitInput } from "./sharedContractTypes.ts";

export type BuyerSafeProductView = Pick<
  ProductDoc,
  "_id" | "skuCode" | "saleType" | "title" | "coverFileIds" | "detailFileIds" | "priceFen" | "buyerShipFeeFen" | "etaText" | "sortOrder" | "isOnSale" | "updatedAt"
>;
export type BuyerSafeAddressView = Pick<
  AddressDoc,
  "_id" | "ownerUserId" | "type" | "contactName" | "contactPhone" | "province" | "city" | "district" | "detail" | "isDefault" | "createdAt" | "updatedAt"
>;
export type BuyerSafeOrderView = Pick<
  OrderDoc,
  "_id" | "channel" | "buyerUserId" | "referrerCreatorId" | "receiverAddrId" | "productId" | "preferredWeaverShortCode" | "skuCode" | "qty" | "totalPaidFen" | "buyerShipFeeFen" | "paymentId" | "status" | "paidAt" | "createdAt" | "updatedAt"
>;
export type BuyerSafePaymentView = Pick<
  PaymentDoc,
  "_id" | "orderId" | "buyerUserId" | "mchId" | "outTradeNo" | "wxTransactionId" | "amountFen" | "prepayId" | "prepayPayParams" | "prepayCreatedAt" | "status" | "paidAt"
>;
export type BuyerSafeRefundView = Pick<
  RefundDoc,
  "_id" | "orderId" | "packageId" | "channel" | "trigger" | "autoApproved" | "amountFen" | "wxRefundId" | "status" | "reason" | "createdAt" | "completedAt"
>;
export type BuyerSafeRestockWatchView = Pick<
  NotificationDoc,
  "_id" | "channel" | "scene" | "skuCode" | "status" | "createdAt" | "updatedAt"
> & { payload?: { productId?: string; title?: string } };
export type BuyerSafeTicketView = Pick<
  TicketDoc,
  "_id" | "type" | "relatedId" | "content" | "photoFileIds" | "voiceFileId" | "status" | "reply" | "createdAt" | "updatedAt"
>;

export interface BuyerOrderHistoryItemView {
  order: BuyerSafeOrderView; packageId?: string; packageStatus?: OrderPackageStatus; dueAt?: number; shippedAt?: number;
  signedAt?: number; trackingNo?: string; carrierCode?: string; shipmentStatus?: ShipmentStatus;
  bagQrCode?: string; passportClaimedAt?: number;
  weaverProvince?: string; weaverShortCode?: string; weaverDisplayLabel?: string; preferredWeaverShortCode?: string;
  prepayPayParams?: Record<string, string>; prepayCreatedAt?: number;
  latestRefund?: Pick<RefundDoc, "_id" | "status" | "trigger" | "amountFen" | "createdAt" | "completedAt">;
}

export interface BuyerPassportClaimView {
  bagQrCode: string;
  packageId: string;
  claimedAt: number;
  alreadyClaimed: boolean;
  weaverProvince: string;
  weaverShortCode: string;
  weaverDisplayLabel: string;
  items: Array<{ skuCode: string; skuName?: string; qty: number }>;
  shippedAt?: number;
  signedAt?: number;
  canRepeatOrder: boolean;
}

export interface BuyerContractMap {
  "buyer.listCatalog": {
    req: { includeSellability?: boolean };
    res: {
      products: BuyerSafeProductView[]; readyStockBySku: Record<string, number>;
      sellabilityByProductId?: Record<string, { sellable: boolean; availableReadyUnits: number; reason?: string }>;
    };
  };
  "buyer.saveAddress": { req: CloudAddressInput; res: BuyerSafeAddressView };
  "buyer.checkSellability": {
    req: { productId: string; qty?: number };
    res: { sellable: boolean; availableReadyUnits: number; reason?: "temporarily_sold_out" | "off_sale" };
  };
  "buyer.createOrder": {
    req: { productId: string; receiverAddrId: string; qty?: number; referrerCreatorId?: string; preferredWeaverShortCode?: string; idempotencyKey?: string };
    res: {
      order: BuyerSafeOrderView; payment: BuyerSafePaymentView;
      timeExpireIso: string; reused: boolean; prepay: { prepayId: string; payParams: Record<string, string> };
    };
  };
  "buyer.listOrders": { req: { limit?: number }; res: { orders: BuyerOrderHistoryItemView[]; defaultAddress: BuyerSafeAddressView | null } };
  "buyer.confirmReceipt": {
    req: { packageId: string; orderId?: string };
    res: { packageId: string; packageStatus: OrderPackageStatus; shipmentStatus?: ShipmentStatus; signedAt: number; settleEligibleAt: number; fulfilledOrders: number };
  };
  "buyer.requestRefund": {
    req: { orderId: string; reason?: string; trigger?: BuyerRefundTrigger };
    res: BuyerSafeRefundView;
  };
  "buyer.subscribeRestock": { req: { productId: string }; res: BuyerSafeRestockWatchView };
  "buyer.submitTicket": { req: CloudTicketSubmitInput; res: BuyerSafeTicketView };
  "buyer.myTickets": { req: { limit?: number }; res: BuyerSafeTicketView[] };
  "buyer.claimPassport": { req: { bagQrCode: string }; res: BuyerPassportClaimView };
}
