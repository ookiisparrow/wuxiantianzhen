/**
 * Shared protocol & domain contracts for `@wxtz/doudian-copilot` (Chrome MV3 Autopilot Engine).
 * Single source of truth consumed by `core/extractors.ts`, `core/autonomy.ts`,
 * `background/serviceWorker.ts`, `content/domBridge.ts`, and `sidepanel/sidepanel.ts`.
 */

export type DoudianPageKind =
  | "online_post"
  | "parcel_center"
  | "order_list"
  | "aftersale_list"
  | "shipping_bill"
  | "address_list"
  | "price_inquiry"
  | "goods_list"
  | "unsupported";

export type SupportedDoudianPageKind = Exclude<DoudianPageKind, "unsupported">;

/** Strict allowlist of Doudian PC URLs the extension may navigate to. */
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

/**
 * Three progressive levels of shipping autonomy:
 * - `assist_fill`: auto-fills & runs 5-gate locks, stops before clicking submit (safest onboarding default)
 * - `confirm_countdown`: auto-fills & runs 5-gate locks, pauses for 1-click confirmation in Exception/Confirm bar
 * - `full_auto`: unattended wave execution with 4–9s human pacing, L1/L2 recovery, and mandatory L0 5-gate double-snapshot lock before submit
 */
export type AutopilotMode = "assist_fill" | "confirm_countdown" | "full_auto";

export interface CopilotSettings {
  endpointUrl: string;
  adminToken: string;
  doudianShopId: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  autopilotEnabled: boolean;
  autopilotMode: AutopilotMode;
  orderSyncIntervalMin: number;
  dispatchTimeCst: string; // e.g. "15:30"
  reconcileTimeCst: string; // e.g. "09:30"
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
  endpointUrl: "http://127.0.0.1:3880/wxtz-api",
  adminToken: "",
  doudianShopId: "D1",
  primaryCarrier: "中通快递",
  fallbackCarrier: "韵达快递",
  maxFreightFen: 600,
  autopilotEnabled: true,
  autopilotMode: "assist_fill",
  orderSyncIntervalMin: 30,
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
  /** CST date key `YYYY-MM-DD`; resets automatically at CST midnight. */
  dateKey: string;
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
  /** Weaver IDs successfully dispatched in today's wave. */
  shippedWeaverIds: string[];
}

export type ExceptionKind =
  | "captcha"
  | "refund_blocked"
  | "making_refund_alert"
  | "freight_over_limit"
  | "dispatch_blocked"
  | "addr_onboarding"
  | "switch_violation"
  | "oversell_risk"
  | "system_error";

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
  maxFreightFen: number;
  createdAt: number;
}

export type AutopilotPhase =
  | "idle"
  | "sync_orders"
  | "pre_dispatch_refund_check"
  | "dispatching"
  | "awaiting_confirm"
  | "capturing_waybills"
  | "reconciling"
  | "auditing"
  | "paused_captcha"
  | "paused_circuit_breaker";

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
  waveTotalWeavers: number;
  waveCompletedWeavers: number;
  waveSkippedWeavers: number;
  consecutiveFailures: number;
  lastError?: string;
  pendingConfirm: PendingConfirmDispatch | null;
  exceptions: ExceptionInboxItem[];
  recentLogs: AutopilotLogEntry[];
  /** Live refunded order IDs freshly captured from Doudian `aftersale/list` for zero-mistake pre-ship blocking. */
  liveRefundedOrderIds: string[];
  lastRefundCheckAt?: number;
}

export type MultiPackageRiskLevel = "single" | "same_sku" | "mixed_sku" | "collision_high_risk";

export interface DoudianDispatchGroupItem {
  weaverId: string;
  weaverNo: string;
  doudianShopId: string;
  doudianAddressAlias: string;
  doudianAddrSyncState: string;
  packageCount: number;
  pickupScheduledCount: number;
  riskLevel: MultiPackageRiskLevel;
  commaOrderIds: string;
  packages: Array<{
    packageId: string;
    externalOrderIds: string[];
    bagQrCode?: string;
    skuSummary: string;
    buyerCity: string;
    trackingNo?: string;
    shipmentStatus?: string;
  }>;
}

export interface DoudianAddressTodoItem {
  userId: string;
  weaverNo: string;
  doudianShopId: string;
  doudianAddressAlias: string;
  doudianAddrSyncState: "pending_sync" | "dirty_addr_changed" | "cold_evicted" | string;
  smartFillLine: string;
  address?: {
    contactName: string;
    contactPhone: string;
    province: string;
    city: string;
    district: string;
    detail: string;
  };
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
  blockingAlerts: string[];
  refundedOrderIds: string[];
}

export interface ScrapedShippedRow {
  trackingNo: string;
  externalOrderIds: string[];
  carrierLabel?: string;
  carrierCode?: string;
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
}

export interface ScrapedBillDomRow {
  trackingNo: string;
  externalOrderId?: string;
  amountFen: number;
  feeType?: string;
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

export interface ScrapedGoodsStockRow {
  skuCode: string;
  title: string;
  shelfStock: number;
}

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

export interface ShopSwitchAuditReport {
  hasViolation: boolean;
  items: ShopSwitchAuditItem[];
}

export interface AddressDeleteLockItem {
  lockNo: 1 | 2 | 3;
  label: string;
  passed: boolean;
  detail: string;
}

export interface AddressDeleteLockReport {
  safeToDelete: boolean;
  locks: AddressDeleteLockItem[];
  targetRowKey?: string;
  remoteNoRecordRows: ScrapedAddressRow[];
}

export interface ActivePageSnapshot {
  url: string;
  title: string;
  pageKind: DoudianPageKind;
  detectedOrderIds: string[];
  visibleBlockingModals: string[];
}

/**
 * Strict, safe action proposals allowed from pluggable L1 (Jev fast model) or L2 (slow model).
 * Notice by type design: models can NEVER return `force_submit` or `bypass_gates` — every recovery
 * action MUST return to L0 and pass all 5 mathematical locks + double-snapshot re-verification!
 */
export type SafeModelRecoveryProposal =
  | { action: "close_benign_popup"; buttonText: string; confidence: number; reason: string }
  | { action: "switch_carrier"; carrierName: string; confidence: number; reason: string }
  | { action: "rebind_search_trigger"; buttonText: string; confidence: number; reason: string }
  | { action: "escalate_human"; kind: ExceptionKind; title: string; detail: string; confidence: number };

/** Strict command union sent from Side-Panel/Background to Content DOM Bridge. */
export type ContentCommand =
  | { type: "COPILOT_PING" }
  | {
      type: "COPILOT_WAIT_READY";
      payload?: { expectedKind?: SupportedDoudianPageKind; timeoutMs?: number };
    }
  | { type: "P0_CLOSE_BENIGN_POPUPS" }
  | {
      type: "P0_SELECT_CARRIER";
      payload: { carrierName: string };
    }
  | {
      type: "P0_SWITCH_ONLINE_POST_TAB";
      payload: { tab: "pending" | "shipped" };
    }
  | {
      type: "P0_PREPARE_DISPATCH_GROUP";
      payload: {
        targetOrderIds: string[];
        commaOrderIds: string;
        weaverNo: string;
        doudianAddressAlias: string;
        primaryCarrier: string;
        fallbackCarrier: string;
        maxFreightFen: number;
        knownRefundedOrderIds?: string[];
      };
    }
  | {
      type: "P0_RUN_FOUR_GATES";
      payload: {
        targetOrderIds: string[];
        weaverNo: string;
        primaryCarrier: string;
        fallbackCarrier: string;
        maxFreightFen: number;
        knownRefundedOrderIds?: string[];
      };
    }
  | {
      type: "P0_VERIFY_AND_SUBMIT_DISPATCH";
      payload: {
        armedByMode: "confirm_countdown" | "full_auto";
        targetOrderIds: string[];
        weaverNo: string;
        primaryCarrier: string;
        fallbackCarrier: string;
        maxFreightFen: number;
        knownRefundedOrderIds?: string[];
      };
    }
  | { type: "P0_SCRAPE_SHIPPED_WAYBILLS" }
  | { type: "P0_SCRAPE_ORDERS_DOM"; payload?: { filterTab?: "pending_ship" | "all"; maxPages?: number } }
  | { type: "P0_SCRAPE_AFTERSALES_DOM"; payload?: { maxPages?: number; lookbackDays?: number } }
  | { type: "P0_SCRAPE_PARCEL_CENTER_DOM"; payload?: { maxPages?: number; lookbackDays?: number } }
  | { type: "P0_SCRAPE_SHIPPING_BILLS_DOM"; payload?: { maxPages?: number; lookbackDays?: number } }
  | { type: "P1_SCAN_CONTEXT_ORDER_IDS" }
  | { type: "P1_AUDIT_SHOP_SWITCHES" }
  | { type: "P1_SCRAPE_GOODS_STOCK" }
  | { type: "P1_SCRAPE_ADDRESS_BOOK" }
  | {
      type: "P1_FILL_NEW_ADDRESS_MODAL";
      payload: {
        alias: string;
        contactPhone: string;
        province: string;
        city: string;
        district: string;
        detail: string;
        smartFillLine: string;
        autoOpenModal?: boolean;
      };
    }
  | {
      type: "P1_FILL_PRICE_INQUIRY";
      payload: {
        province: string;
        city: string;
        district: string;
      };
    };

/** Background RPC requests from Side-Panel. */
export type BackgroundRequest =
  | { type: "BG_GET_SETTINGS" }
  | { type: "BG_SAVE_SETTINGS"; payload: Partial<CopilotSettings> }
  | { type: "BG_GET_DAILY_PROGRESS" }
  | { type: "BG_SAVE_DAILY_PROGRESS"; payload: Partial<DailyProgressRecord> }
  | { type: "BG_GET_AUTOPILOT_STATE" }
  | { type: "BG_RUN_DISPATCH_WAVE"; payload?: { singleWeaverId?: string; overrideMaxFreightFen?: number } }
  | { type: "BG_STOP_AUTOPILOT" }
  | { type: "BG_CONFIRM_PENDING_DISPATCH"; payload: { decision: "submit" | "skip" } }
  | { type: "BG_RUN_AUTO_SYNC_ORDERS" }
  | { type: "BG_RUN_AUTO_RECONCILE"; payload?: { includeBills?: boolean } }
  | { type: "BG_RUN_AUTO_AUDIT" }
  | { type: "BG_RESOLVE_EXCEPTION"; payload: { exceptionId: string; resumeWave?: boolean } }
  | { type: "BG_ADMIN_LOGIN"; payload: { endpointUrl: string; passcode: string; operatorId?: string } }
  | { type: "BG_ADMIN_CALL"; payload: { action: string; params?: Record<string, unknown> } }
  | { type: "BG_GET_ACTIVE_TAB_SNAPSHOT" }
  | {
      type: "BG_ENSURE_DOUDIAN_PAGE";
      payload: { pageKind: SupportedDoudianPageKind; waitReadyMs?: number };
    }
  | { type: "BG_SEND_TAB_COMMAND"; payload: ContentCommand };
