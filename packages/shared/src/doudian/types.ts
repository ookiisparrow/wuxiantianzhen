export type DoudianPageKind =
  | "online_post" | "parcel_center" | "order_list" | "aftersale_list"
  | "shipping_bill" | "address_list" | "price_inquiry" | "goods_list" | "unsupported";

export type SupportedDoudianPageKind = Exclude<DoudianPageKind, "unsupported">;

export const DOUDIAN_PAGE_URLS: Record<SupportedDoudianPageKind, string> = {
  online_post: "https://fxg.jinritemai.com/ffa/morder/logistics/online-post",
  parcel_center: "https://fxg.jinritemai.com/ffa/logistics/parcelCenter",
  order_list: "https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up",
  aftersale_list: "https://fxg.jinritemai.com/ffa/merchant-aftersale-workbench/aftersale/list",
  shipping_bill: "https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping",
  address_list: "https://fxg.jinritemai.com/ffa/morder/logistics/address-list",
  price_inquiry: "https://fxg.jinritemai.com/ffa/logistics-service/online-express/price-inquiry",
  goods_list: "https://fxg.jinritemai.com/ffa/g/list",
};

export type AutopilotMode = "assist_fill" | "confirm_countdown" | "full_auto";

export const CURRENT_SETTINGS_SCHEMA_VERSION = 2;

export interface CopilotSettings {
  settingsSchemaVersion?: number;
  endpointUrl: string;
  adminToken: string;
  adminTokenExpiresAt?: number;
  deviceId?: string;
  refreshToken?: string;
  refreshTokenExpiresAt?: number;
  doudianShopId: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  autopilotEnabled: boolean;
  autopilotMode: AutopilotMode;
  orderSyncIntervalMin: number;
  enableAutoStockCap: boolean;
  enableInternalFlagSync: boolean;
  enableZeroHumanAutoReship: boolean;
  enableAutoGuardFix: boolean;
  dispatchTimeCst: string;
  reconcileTimeCst: string;
  minPaceDelayMs: number;
  maxPaceDelayMs: number;
  consecutiveFailLimit: number;
  l1FastModelUrl: string;
  l1FastModelKey: string;
  l1MinConfidence: number;
  l2SlowModelUrl: string;
  l2SlowModelKey: string;
  alertWebhookUrl: string;
}

export const DEFAULT_COPILOT_SETTINGS: CopilotSettings = {
  settingsSchemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
  endpointUrl: "http://127.0.0.1:3880/wxtz-api",
  adminToken: "",
  doudianShopId: "D1",
  primaryCarrier: "韵达快递",
  fallbackCarrier: "中通快递",
  maxFreightFen: 600,
  autopilotEnabled: false,
  autopilotMode: "full_auto",
  orderSyncIntervalMin: 3,
  enableAutoStockCap: true,
  enableInternalFlagSync: true,
  enableZeroHumanAutoReship: true,
  enableAutoGuardFix: true,
  dispatchTimeCst: "15:30",
  reconcileTimeCst: "09:30",
  minPaceDelayMs: 4000,
  maxPaceDelayMs: 9000,
  consecutiveFailLimit: 2,
  l1FastModelUrl: "",
  l1FastModelKey: "",
  l1MinConfidence: 0.95,
  l2SlowModelUrl: "",
  l2SlowModelKey: "",
  alertWebhookUrl: "",
};

export interface DailyProgressRecord {
  dateKey: string;
  reconcileDateKey?: string;
  dispatchAttemptedDateKey?: string;
  reconcileFailureCount?: number;
  reconcileNextRetryAt?: number;
  dispatchFailureCount?: number;
  dispatchNextRetryAt?: number;
  ordersSyncedAt?: number;
  ordersSyncedCount: number;
  ordersSummary?: string;
  refundsBlockedCount: number;
  shippedAt?: number;
  shippedWaybillCount: number;
  shippedSummary?: string;
  parcelsAt?: number;
  parcelsSummary?: string;
  billsAt?: number;
  billsSummary?: string;
  lastAuditAt?: number;
  shippedWeaverIds: string[];
}

export type ExceptionKind =
  | "captcha" | "auth_expired" | "refund_blocked" | "making_refund_alert"
  | "freight_over_limit" | "dispatch_blocked" | "addr_onboarding"
  | "switch_violation" | "oversell_risk" | "system_error";

export interface ExceptionInboxItem {
  id: string;
  kind: ExceptionKind;
  severity: "critical" | "warn";
  title: string;
  detail: string;
  createdAt: number;
  weaverId?: string;
  weaverNo?: string;
  externalOrderId?: string;
  userId?: string;
  evidenceCopy?: string;
  suggestedFreightFen?: number;
  targetPageKind?: SupportedDoudianPageKind;
  addressTodo?: DoudianAddressTodoItem;
}

export interface PendingConfirmDispatch {
  weaverId: string;
  weaverNo: string;
  alias: string;
  packageCount: number;
  commaOrderIds: string;
  targetOrderIds: string[];
  carrierText: string;
  estimatedFreightFen: number | null;
  maxSinglePackageFreightFen?: number | null;
  maxFreightFen: number;
  riskWarning?: string;
  duplicateAddressDetected?: boolean;
  verifiedUniqueAddressCount?: number;
  matchedAddressOptions?: string[];
  createdAt: number;
}

export type AutopilotPhase =
  | "idle" | "sync_orders" | "pre_dispatch_refund_check" | "dispatching"
  | "awaiting_confirm" | "capturing_waybills" | "reconciling" | "auditing"
  | "paused_captcha" | "paused_circuit_breaker" | "paused_auth_expired";

export interface AutopilotLogEntry {
  ts: number;
  level: "info" | "ok" | "warn" | "error";
  layer: "L0" | "L1" | "L2" | "L3";
  text: string;
}

export interface AutopilotRunState {
  swVersion?: string;
  running: boolean;
  phase: AutopilotPhase;
  currentTaskText: string;
  waveId?: string;
  queue?: DoudianDispatchGroupItem[];
  cursor?: number;
  overrideMaxFreightFen?: number;
  submittedAny?: boolean;
  submittedOrderIds?: string[];
  pinnedTabId?: number;
  workerTabId?: number;
  confirmWebhookSentWaveId?: string;
  stopRequested?: boolean;
  leaseUntilMs?: number;
  waveTotalWeavers: number;
  waveCompletedWeavers: number;
  waveSkippedWeavers: number;
  consecutiveFailures: number;
  lastError?: string;
  pendingConfirm: PendingConfirmDispatch | null;
  exceptions: ExceptionInboxItem[];
  recentLogs: AutopilotLogEntry[];
  liveRefundedOrderIds: string[];
  lastRefundCheckAt?: number;
  lastAlarmRecoverProbeAt?: number;
}

export interface DoudianDispatchGroupItem {
  weaverId: string;
  weaverNo: string;
  doudianShopId: string;
  doudianAddressAlias: string;
  doudianAddrSyncState: string;
  blockedReason?: "dirty_addr_changed" | "not_synced";
  blockedCarriers?: string[];
  preferJdUrgentRelay?: boolean;
  earliestDeadlineAt?: number;
  packageCount: number;
  pickupScheduledCount: number;
  unscheduledPackageCount?: number;
  deferredPackageCount?: number;
  riskLevel: "single" | "same_sku" | "mixed_sku" | "collision_high_risk";
  commaOrderIds: string;
  unscheduledCommaOrderIds?: string;
  packages: Array<{
    packageId: string;
    externalOrderIds: string[];
    bagQrCode?: string;
    skuSummary: string;
    buyerCity: string;
    trackingNo?: string;
    shipmentStatus?: string;
    dispatchEligibleAt?: number;
    expectedPickupText?: string;
    preferJdUrgentRelay?: boolean;
    excludedCarriers?: string[];
    promisedShipDeadlineAt?: number;
    buyerNote?: string;
    doudianRiskTags?: string[];
  }>;
}

export interface CopilotStateDiffSnapshot {
  knownActiveExternalOrderIds: string[];
  readyDispatchGroups: DoudianDispatchGroupItem[];
  deferredDispatchCount: number;
  autoReshipTasks: Array<{
    packageId: string;
    externalOrderIds: string[];
    weaverId: string;
    weaverNo: string;
    doudianAddressAlias: string;
    trackingNo: string;
    failedCarrierCode?: string;
    excludedCarriers: string[];
    blockedCarriers: string[];
    preferJdUrgentRelay: boolean;
    reason: string;
  }>;
  urgentCancelShipments: Array<{
    packageId: string;
    externalOrderIds: string[];
    trackingNo: string;
    reason: string;
  }>;
  flagSyncTasks: Array<{
    packageId: string;
    externalOrderIds: string[];
    flagColor: "none" | "yellow" | "red" | "green";
  }>;
  pickupTrackingOrderIds: string[];
  addressTodos?: DoudianAddressTodoItem[];
}

export interface DoudianAddressTodoItem {
  userId: string;
  weaverNo: string;
  doudianShopId: string;
  doudianAddressAlias: string;
  doudianAddrSyncState: "pending_sync" | "dirty_addr_changed" | "cold_evicted" | string;
  smartFillLine: string;
  address?: { contactName: string; contactPhone: string; province: string; city: string; district: string; detail: string };
}

export interface OrderFulfillmentCard {
  found: boolean;
  externalOrderId: string;
  packageId?: string;
  packageStatus?: string;
  weaverNo?: string;
  startedMakingAt?: number;
  isMakingOrPast?: boolean;
  skuSummary?: string;
  bagQrCode?: string;
  trackingNo?: string;
  carrierCode?: string;
  shipmentStatus?: string;
  pickedUpAt?: number;
  signedAt?: number;
  sealedPhotoFileId?: string;
  qcPhotos?: { frontOnScaleCard: string; sidePlumpness: string };
  anomalyTypes?: string[];
}

export interface GateCheckItem {
  id: "orders_exact" | "address_unique" | "carrier_rule" | "freight_and_clean" | "no_refunded_orders";
  label: string;
  passed: boolean;
  detail: string;
}

export interface FourGateAssertionReport {
  allGreen: boolean;
  gates: GateCheckItem[];
  matchedOrderIds: string[];
  matchedAddressText: string;
  selectedCarrierText: string;
  estimatedFreightFen: number | null;
  perPackageFreightFen?: number[];
  maxSinglePackageFreightFen?: number | null;
  blockingAlerts: string[];
  refundedOrderIds: string[];
}

export interface DispatchGatePayload {
  targetOrderIds: string[];
  weaverNo: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  blockedCarriers?: string[];
  excludedCarriers?: string[];
  preferJdUrgentRelay?: boolean;
  maxFreightFen: number;
  knownRefundedOrderIds?: string[];
  duplicateAddressDetected?: boolean;
  verifiedUniqueAddressCount?: number;
  matchedAddressOptions?: string[];
}

export interface ScrapedShippedRow {
  trackingNo: string;
  externalOrderIds: string[];
  carrierLabel?: string;
  carrierCode?: string;
  courierName?: string;
  courierPhone?: string;
  stationPhone?: string;
  pickedUpAtText?: string;
  pickedUpAtMs?: number;
  signedAtText?: string;
  signedAtMs?: number;
  statusText?: string;
  anomalyTypes?: string[];
  anomalyDesc?: string;
}

export interface ScrapedOrderDomRow {
  externalOrderId: string;
  skuCode: string;
  qty: number;
  paidFen: number;
  province: string;
  city: string;
  maskedName: string;
  maskedPhone: string;
  promisedShipDeadlineAt?: number;
  doudianRiskTags?: string[];
  buyerNote?: string;
  rawText?: string;
}

export interface ScrapedAftersaleDomRow {
  externalOrderId: string;
  refundStatus: "refunding" | "refunded";
  rawStatusText: string;
  reason?: string;
}

export interface PageCompletenessSignals {
  tableHeaderPresent: boolean;
  explicitEmptyStateVisible: boolean;
  blockingAlerts: string[];
  hasNextPageButton: boolean;
  activeFilterLabel?: string;
  pagesScraped?: number;
  truncatedByMaxPages?: boolean;
  skippedClosedCount?: number;
  unrecognizedStatusCount?: number;
}

export interface ScrapedBillDomRow {
  trackingNo: string;
  externalOrderId?: string;
  amountFen: number;
  feeType?: string;
  settlementTimestamp?: string;
  billId?: string;
}

export interface ScrapedAddressRow {
  rowKey: string;
  first5ColsText: string;
  fullRowText: string;
  weaverNo?: string;
  isDefaultAddress: boolean;
  isRemoteNoRecord: boolean;
  hasDeleteButton: boolean;
}

export interface ScrapedGoodsStockRow { skuCode: string; title: string; shelfStock: number }

export interface ShopSwitchSnapshot {
  autoMergeVisible: boolean;
  autoMergeEnabled: boolean | null;
  shipOriginText: string;
  autoShipVisible: boolean;
  autoShipEnabled: boolean | null;
  defaultReturnAddressText: string;
}

export interface ShopSwitchAuditItem {
  id: "auto_merge" | "ship_origin" | "auto_ship" | "default_return";
  label: string;
  status: "ok" | "violation" | "not_on_page";
  detail: string;
}

export interface ShopSwitchAuditReport { hasViolation: boolean; items: ShopSwitchAuditItem[] }
export interface AddressDeleteLockItem { lockNo: 1 | 2 | 3; label: string; passed: boolean; detail: string }
export interface AddressDeleteLockReport {
  safeToDelete: boolean;
  locks: AddressDeleteLockItem[];
  targetRowKey?: string;
  remoteNoRecordRows: ScrapedAddressRow[];
}

export type SafeModelRecoveryProposal =
  | { action: "close_benign_popup"; buttonText: string; confidence: number; reason: string }
  | { action: "switch_carrier"; carrierName: string; confidence: number; reason: string }
  | { action: "escalate_human"; kind: ExceptionKind; title: string; detail: string; confidence: number };

export type ContentCommand =
  | { type: "COPILOT_PING" }
  | { type: "COPILOT_WAIT_READY"; payload?: { expectedKind?: SupportedDoudianPageKind; timeoutMs?: number } }
  | { type: "P0_CLOSE_BENIGN_POPUPS" }
  | { type: "P0_SELECT_CARRIER"; payload: { carrierName: string } }
  | { type: "P0_SWITCH_ONLINE_POST_TAB"; payload: { tab: "pending" | "shipped" } }
  | { type: "P0_PREPARE_DISPATCH_GROUP"; payload: DispatchGatePayload & { commaOrderIds: string; doudianAddressAlias: string } }
  | { type: "P0_RUN_FOUR_GATES"; payload: DispatchGatePayload }
  | { type: "P0_VERIFY_AND_SUBMIT_DISPATCH"; payload: DispatchGatePayload & { armedByMode: "confirm_countdown" | "full_auto" } }
  | { type: "P0_SCRAPE_SHIPPED_WAYBILLS"; payload?: { maxPages?: number; orderIds?: string[] } }
  | { type: "P0_SCRAPE_ONLINE_POST_PENDING"; payload?: { maxPages?: number } }
  | { type: "P0_CANCEL_UNPICKED_WAYBILL"; payload: { externalOrderId: string; trackingNo: string } }
  | {
      type: "P0_CANCEL_AND_RESHIP_ORDER";
      payload: DispatchGatePayload & {
        externalOrderId: string;
        trackingNo: string;
        doudianAddressAlias: string;
        armedByMode: "confirm_countdown" | "full_auto";
      };
    }
  | { type: "P1_APPLY_INTERNAL_FLAGS"; payload: { orderIds: string[]; flagColor: "yellow" | "red" | "green" } }
  | { type: "P1_CAP_GOODS_STOCK_DOWNWARD"; payload: { skuCode: string; targetSafeStock: number } }
  | { type: "P0_SCRAPE_ORDERS_DOM"; payload?: { filterTab?: "pending_ship" | "all"; maxPages?: number } }
  | { type: "P0_SCRAPE_AFTERSALES_DOM"; payload?: { maxPages?: number; lookbackDays?: number } }
  | { type: "P0_QUERY_AFTERSALES_BY_ORDERS"; payload: { orderIds: string[] } }
  | { type: "P0_SCRAPE_PARCEL_CENTER_DOM"; payload?: { maxPages?: number; lookbackDays?: number; orderIds?: string[] } }
  | { type: "P0_SCRAPE_SHIPPING_BILLS_DOM"; payload?: { maxPages?: number; lookbackDays?: number } }
  | { type: "P1_AUDIT_SHOP_SWITCHES" }
  | { type: "P1_AUTO_FIX_SHOP_SWITCHES" }
  | { type: "P1_FOCUS_ADDRESS_SUBTAB"; payload: { tabLabel: "发货地配置" | "地址列表" } }
  | { type: "P1_SCRAPE_GOODS_STOCK"; payload?: { maxPages?: number } }
  | { type: "P1_SCRAPE_ADDRESS_BOOK"; payload?: { targetWeaverNo?: string; maxPages?: number } }
  | {
      type: "P1_FILL_NEW_ADDRESS_MODAL";
      payload: { alias: string; contactPhone: string; province: string; city: string; district: string; detail: string; smartFillLine: string; autoOpenModal?: boolean };
    }
  | { type: "P1_FILL_PRICE_INQUIRY"; payload: { province: string; city: string; district: string } };

export type BackgroundRequest =
  | { type: "BG_GET_SETTINGS" }
  | { type: "BG_SAVE_SETTINGS"; payload: Partial<CopilotSettings> }
  | { type: "BG_GET_DAILY_PROGRESS" }
  | { type: "BG_GET_AUTOPILOT_STATE" }
  | { type: "BG_RUN_DISPATCH_WAVE"; payload?: { singleWeaverId?: string; overrideMaxFreightFen?: number } }
  | { type: "BG_STOP_AUTOPILOT" }
  | { type: "BG_CONFIRM_PENDING_DISPATCH"; payload: { decision: "submit" | "skip" } }
  | { type: "BG_RUN_AUTO_SYNC_ORDERS" }
  | { type: "BG_RUN_AUTO_RECONCILE"; payload?: { includeBills?: boolean } }
  | { type: "BG_RUN_AUTO_AUDIT" }
  | { type: "BG_RUN_FULL_SYNC_AND_AUDIT" }
  | { type: "BG_RECORD_MANUAL_WAYBILLS"; payload: { count: number } }
  | { type: "BG_RESOLVE_EXCEPTION"; payload: { exceptionId: string; resumeWave?: boolean } }
  | { type: "BG_ADMIN_LOGIN"; payload: { endpointUrl: string; passcode: string; operatorId?: string } }
  | { type: "BG_AUTO_CONNECT"; payload?: { endpointUrl?: string } }
  | { type: "BG_PAIR_LOGIN"; payload: { pairingCode: string } }
  | { type: "BG_ADMIN_BRIDGE_PAIR"; payload: { pairingCode: string } }
  | { type: "BG_ENSURE_DOUDIAN_OPEN"; payload?: { forceFocus?: boolean } }
  | { type: "BG_ADMIN_CALL"; payload: { action: string; params?: Record<string, unknown> } }
  | { type: "BG_ENSURE_DOUDIAN_PAGE"; payload: { pageKind: SupportedDoudianPageKind; waitReadyMs?: number; tabId?: number } }
  | { type: "BG_SEND_TAB_COMMAND"; payload: ContentCommand; tabId?: number };
