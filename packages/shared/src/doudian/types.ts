export interface ExpectedSenderAddress {
  province: string; city: string; district?: string; detail?: string; contactPhoneLast4?: string;
}

export interface DoudianDispatchGroupItem {
  weaverId: string; weaverNo: string; doudianShopId: string; doudianAddressAlias: string; doudianAddrSyncState: string;
  blockedReason?: "dirty_addr_changed" | "not_synced"; blockedCarriers?: string[];
  expectedSenderAddress?: ExpectedSenderAddress;
  preferJdUrgentRelay?: boolean; earliestDeadlineAt?: number;
  packageCount: number; pickupScheduledCount: number; unscheduledPackageCount?: number; deferredPackageCount?: number;
  riskLevel: "single" | "same_sku" | "mixed_sku" | "collision_high_risk";
  commaOrderIds: string; unscheduledCommaOrderIds?: string;
  packages: Array<{
    packageId: string; externalOrderIds: string[]; parentExternalOrderIds?: string[]; bagQrCode?: string; skuSummary: string; buyerCity: string;
    trackingNo?: string; shipmentStatus?: string; dispatchEligibleAt?: number; expectedPickupText?: string;
    preferJdUrgentRelay?: boolean; excludedCarriers?: string[]; promisedShipDeadlineAt?: number;
    buyerNote?: string; doudianRiskTags?: string[];
  }>;
}

export interface DoudianAddressTodoItem {
  userId: string; weaverNo: string; doudianShopId: string; doudianAddressAlias: string;
  doudianAddrSyncState: "pending_sync" | "dirty_addr_changed" | "cold_evicted" | string; smartFillLine: string;
  address?: { contactName: string; contactPhone: string; province: string; city: string; district: string; detail: string };
}

export interface OrderFulfillmentCard {
  found: boolean; externalOrderId: string; packageId?: string; packageStatus?: string; weaverNo?: string;
  startedMakingAt?: number; isMakingOrPast?: boolean; skuSummary?: string; bagQrCode?: string;
  trackingNo?: string; carrierCode?: string; shipmentStatus?: string; pickedUpAt?: number; signedAt?: number;
  sealedPhotoFileId?: string; qcPhotos?: { frontOnScaleCard: string; sidePlumpness: string }; anomalyTypes?: string[];
}

export interface GateCheckItem {
  id: "orders_exact" | "address_unique" | "carrier_rule" | "freight_and_clean" | "no_refunded_orders";
  label: string; passed: boolean; detail: string;
}

export interface FourGateAssertionReport {
  allGreen: boolean; gates: GateCheckItem[]; matchedOrderIds: string[]; matchedAddressText: string;
  selectedCarrierText: string; estimatedFreightFen: number | null; perPackageFreightFen?: number[];
  maxSinglePackageFreightFen?: number | null; blockingAlerts: string[]; refundedOrderIds: string[];
}

export type SafeModelRecoveryProposal =
  | { action: "close_benign_popup"; buttonText: string; confidence: number; reason: string }
  | { action: "switch_carrier"; carrierName: string; confidence: number; reason: string }
  | { action: "escalate_human"; kind: string; title: string; detail: string; confidence: number };
