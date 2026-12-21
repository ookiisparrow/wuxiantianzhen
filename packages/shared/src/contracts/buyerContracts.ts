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
import type { CloudAddressInput, CloudTicketSubmitInput } from "./sharedContractTypes.ts";

export interface BuyerOrderHistoryItemView {
  order: OrderDoc; packageId?: string; packageStatus?: OrderPackageStatus; dueAt?: number; shippedAt?: number;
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
    req: { productId: string; receiverAddrId: string; qty?: number; referrerCreatorId?: string; preferredWeaverShortCode?: string; idempotencyKey?: string };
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
    req: { orderId: string; reason?: string; trigger?: "buyer_pre_dispatch" | "buyer_in_making" | "in_transit_intercept" | "buyer_return_7d" | "quality_defect" };
    res: RefundDoc;
  };
  "buyer.subscribeRestock": { req: { productId: string }; res: NotificationDoc };
  "buyer.submitTicket": { req: CloudTicketSubmitInput; res: TicketDoc };
  "buyer.myTickets": { req: { limit?: number }; res: TicketDoc[] };
  "buyer.claimPassport": { req: { bagQrCode: string }; res: BuyerPassportClaimView };
}
