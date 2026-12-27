import type {
  AdminCloudAction,
  AdminOverviewCoolingOrderView,
  AdminWeaverListItemView,
  ClientSafeReviewerView,
  CloudActionOutput,
  CloudCallWithOptsArgs,
  DeadLetterItemView,
  DoudianDispatchGroupItem,
  DouyinLogisticsCsvRow,
  DouyinOrderCsvRow,
  DouyinRefundCsvRow,
  DouyinShippingBillInputRow,
  OrderFulfillmentCard,
  ParsedClosedRefundEntry,
  RefundDoc,
  SettlementBatchDoc,
  TicketDoc,
} from "@wxtz/shared";

export type DbMode = "local" | "prod";
export type AdminEnvStage = "" | DbMode;
export type WorkstationRuntimeMode = "dev_sim" | "test_shop" | "prod";
export type AutopilotUiMode = "assist" | "confirm" | "full";
export type SettingsSection = "auto" | "weaver" | "money" | "device" | "more";

export interface AdminLogEntry {
  t: string;
  txt: string;
}

export interface ReviewPhotoItem {
  label: string;
  url: string;
  cap: string;
  refTitle: string;
  refCap: string;
}

export interface AdminInboxTaskRaw {
  _id?: string;
  packageId?: string;
  batchId?: string;
  userId?: string;
  stage?: string;
  aftersaleState?: string;
  status?: string;
  externalOrderIds?: string[];
  skuSummary?: string;
  trackingNo?: string;
  weaverNo?: string;
  weaverName?: string;
  realName?: string;
  nickname?: string;
  doudianAddressAlias?: string;
  doudianAddrSyncState?: string;
  smartFillLine?: string;
  address?: {
    contactName?: string;
    contactPhone?: string;
    province?: string;
    city?: string;
    district?: string;
    detail?: string;
  } | null;
  amountFen?: number;
  reason?: string;
  orderIds?: string[];
  aftersaleNote?: string;
  aftersaleReturnTrackingNo?: string;
  courierName?: string;
  courierPhone?: string;
  stationPhone?: string;
  safeProofText?: string;
  craftFeeFen?: number;
  duplicateFlag?: boolean;
  skuName?: string;
  skuCode?: string;
  sampleTrackingNo?: string;
  sampleShippingMode?: string;
  doudianShopId?: string;
  orderId?: string;
  externalOrderId?: string;
  manualHoldReason?: string;
  preferJdUrgentRelay?: boolean;
  promisedShipDeadlineAt?: number;
  doudianRiskTags?: string[];
  scheduledPickupAt?: number;
  pickupWindowText?: string;
  bagQrCode?: string;
  pickedUpAt?: number;
  itemsSnapshot?: Array<{ skuCode?: string; qty?: number }>;
  title?: string;
  content?: string;
  reply?: string;
  adminReply?: string;
  relatedId?: string;
  alertSeverity?: string;
  createdAt?: number;
  updatedAt?: number;
  senderName?: string;
  summary?: string;
  messages?: Array<{ text?: string }>;
}

export interface AdminInboxTask {
  id: string;
  kind: string;
  title: string;
  sub: string;
  primaryLabel: string;
  secondaryLabel: string;
  raw: AdminInboxTaskRaw;
  done: boolean;
  doneText: string;
  photos?: ReviewPhotoItem[];
  rejectChips?: string[];
  hasRetakeBtn?: boolean;
  addrSmartText?: string;
  hasStationReturnBtn?: boolean;
  missingSendAddr?: boolean;
  pickupChoice?: string;
  batchId?: string;
}

export type AdminDispatchPackage = Partial<DoudianDispatchGroupItem["packages"][number]> & {
  _id?: string;
  status?: string;
  packageStatus?: string;
  externalOrderId?: string;
  orderId?: string;
  orderIds?: string[];
  weaverNo?: string;
  manualHoldReason?: string;
  scheduledPickupAt?: number;
  pickupWindowText?: string;
  pickedUpAt?: number;
  itemsSnapshot?: Array<{ skuCode?: string; qty?: number }>;
};

export type AdminDispatchGroup = Partial<Omit<DoudianDispatchGroupItem, "packages">> & {
  riskTags?: string[];
  packages?: AdminDispatchPackage[];
  scheduledPickupPackages?: AdminDispatchPackage[];
};

export type AdminCoolingOrder = Pick<AdminOverviewCoolingOrderView, "packageId" | "remainMin"> &
  Partial<Pick<AdminOverviewCoolingOrderView, "externalOrderIds" | "skuSummary">> & { channel?: string };

export type AdminSettlementItem = Partial<SettlementBatchDoc["items"][number]> & { weaverId: string };

export type AdminSettlementBatch = Partial<Omit<SettlementBatchDoc, "items" | "status">> & {
  batchId?: string;
  status?: string;
  items?: AdminSettlementItem[];
};

export type AdminReturnStationItem = Partial<Omit<RefundDoc, "_id" | "packageId" | "returnStationStatus">> & {
  _id: string;
  packageId?: string;
  skuCode?: string;
  returnStationStatus?: string;
};

export type AdminCourierClaim = Pick<RefundDoc, "_id"> & { packageId?: string };

export type AdminPendingRefund = Pick<RefundDoc, "_id"> &
  Partial<Pick<RefundDoc, "orderId" | "packageId" | "trigger" | "amountFen" | "reason">>;

export interface AdminReconcileStatus {
  ok?: boolean;
  mismatchCount?: number;
  mismatches?: unknown[];
  checkedAt?: number;
  [key: string]: unknown;
}

export type AdminOverview = CloudActionOutput<"admin.overview">;

export type AdminTaxPolicy = Partial<AdminOverview["taxPolicy"]>;

export type AdminAlertWebhookStatus = Partial<Omit<CloudActionOutput<"admin.setAlertWebhook">, "source">> & {
  source?: CloudActionOutput<"admin.setAlertWebhook">["source"] | string;
};

export type AdminAuthorizedDevice = Partial<Omit<CloudActionOutput<"admin.listDeviceSessions">[number], "deviceId" | "deviceType">> & {
  deviceId: string;
  deviceType?: string;
};

export type AdminBagStickersSummary = Partial<Omit<AdminSettings["bagStickers"], "weavers" | "lowStockQueue">> & {
  weavers?: Array<Partial<AdminSettings["bagStickers"]["weavers"][number]> & { weaverId: string; name?: string }>;
  lowStockQueue?: Array<
    Partial<Omit<AdminSettings["bagStickers"]["lowStockQueue"][number], "weaverId" | "status">> & {
      weaverId: string;
      name?: string;
      status?: string;
      unusedCount?: number;
    }
  >;
};

export type AdminSettings = CloudActionOutput<"admin.getSettingsSnapshot">;

export type SystemHealthReport = CloudActionOutput<"admin.systemHealthCheck">;

export type DeadLetterItem = Partial<Omit<DeadLetterItemView, "id" | "status">> & {
  id: string;
  status?: string;
};

export type StudioAssets = Omit<
  CloudActionOutput<"admin.listCatalogStudioAssets">,
  "patternModules" | "goldenTemplate"
> & Partial<Pick<CloudActionOutput<"admin.listCatalogStudioAssets">, "patternModules" | "goldenTemplate">>;

export type StudioStyleItem = StudioAssets["styles"][number];

export type AdminWeaver = Pick<AdminWeaverListItemView, "userId" | "weaverNo" | "creditScore"> &
  Partial<Omit<AdminWeaverListItemView, "userId" | "weaverNo" | "creditScore" | "pool" | "shippingMode" | "doudianAddrSyncState">> & {
    pool?: string;
    shippingMode?: string;
    doudianAddrSyncState?: string;
  };

export type AdminReviewer = Pick<ClientSafeReviewerView, "_id" | "displayName" | "username"> &
  Partial<Pick<ClientSafeReviewerView, "boundUserId">> & { status?: string };

export type RecruitAdminState = CloudActionOutput<"admin.getRecruitAdminState">;

export type AnalyticsSummary = CloudActionOutput<"admin.getAnalyticsSummary">;

export type AdminTicket = Partial<Omit<TicketDoc, "_id" | "status" | "type" | "role">> & {
  _id: string;
  status?: string;
  type?: string;
  role?: string;
  title?: string;
  adminReply?: string;
  orderId?: string;
  externalOrderId?: string;
  senderName?: string;
  weaverName?: string;
  summary?: string;
  messages?: Array<{ text?: string }>;
};

export type LookupOrderCard = OrderFulfillmentCard;

export interface SelfCheckItem {
  layer: string;
  label: string;
  status: "pass" | "warn" | "fail" | "skip" | string;
  durationMs?: number;
  summary?: string;
  detail?: string;
  hint?: string;
}

export interface SelfCheckDryRunReadback {
  orderId: string;
  weaverNo: string;
  selectedAddressText?: string;
  selectedCarrierText?: string;
  estimatedFreightFen: number | null;
  maxFreightFen: number;
  resetDone: boolean;
  allGatesGreen: boolean;
  submitted: boolean;
  blockingReasons?: string[];
}

export interface SelfCheckReport {
  mode?: "light" | "full" | string;
  status?: "green" | "yellow" | "red" | string;
  fromCache?: boolean;
  summaryText?: string;
  durationMs?: number;
  checkedAt?: number;
  items?: SelfCheckItem[];
  dryRunReadback?: SelfCheckDryRunReadback | null;
  [key: string]: unknown;
}

export interface WorkstationExceptionCard {
  id?: string;
  kind: string;
  severity?: string;
  title?: string;
  detail?: string;
  evidenceCopy?: string;
  weaverId?: string;
  weaverNo?: string;
  suggestedFreightFen?: number;
  externalOrderId?: string;
  orderIds?: string[];
  checkpointKey?: string;
  sourcePhase?: string;
  skuCode?: string;
  [key: string]: unknown;
}

export interface WorkstationConfig {
  cloudEndpointUrl?: string;
  doudianShopId?: string;
  prodEndpointLocked?: boolean;
  hasDeviceRefreshToken?: boolean;
  deviceId?: string;
  syncMode?: string;
  autopilotMode?: string;
  autopilotEnabled?: boolean;
  enableAutoStockCruise?: boolean;
  autoCancelUnpickedRefunds?: boolean;
  autoSkipBadAddress?: boolean;
  autoResumeAfterVerify?: boolean;
  autoReconcileDaily?: boolean;
  desktopNotifyEnabled?: boolean;
  alertWebhookEnabled?: boolean;
  hasAlertWebhook?: boolean;
  alertWebhookMasked?: string;
  primaryCarrier?: string;
  fallbackCarrier?: string;
  maxFreightFen?: number;
  reconcileTimeCst?: string;
  morningDispatchTimeCst?: string;
  dispatchTimeCst?: string;
  [key: string]: unknown;
}

export interface WorkstationRiskPaused {
  source?: string;
  kind?: string;
  reason?: string;
  exportPageUrl?: string;
  [key: string]: unknown;
}

export interface DualEnvState {
  kind: string;
  webMode: DbMode | string;
  wsOnline: boolean;
  wsStage: AdminEnvStage | string;
  wsEndpointUrl: string;
  wsEndpointShort: string;
  runtimeMode: WorkstationRuntimeMode;
  activeShopLabel: string;
  prodLocked: boolean;
  hasProdRefresh: boolean;
  heartbeatStale: boolean;
  heartbeatAgeMin: number;
}

export interface WorkstationActiveShopProfile {
  logicalShopId?: string;
  role?: "sim" | "test_shop" | "prod_shop" | string;
  label?: string;
  platformShopIdBound?: boolean;
  templateProductId?: string;
  leafCategoryId?: string;
}

export interface WorkstationShopProfileItem {
  logicalShopId?: string;
  role?: "sim" | "test_shop" | "prod_shop" | string;
  platformShopId?: string;
  templateProductId?: string;
  leafCategoryId?: string;
  label?: string;
}

export interface FleverDrillResult {
  kind: string;
  ok: boolean;
  title: string;
  summary: string;
  detail?: string;
  at: number;
}

export interface WorkstationSnapshot {
  cloudEnvStage?: AdminEnvStage | string;
  runtimeMode?: WorkstationRuntimeMode | string;
  activeShopProfile?: WorkstationActiveShopProfile | null;
  shopProfiles?: Record<string, WorkstationShopProfileItem>;
  phase?: string;
  running?: boolean;
  config?: WorkstationConfig;
  prodSwitchStatus?: {
    prodEndpointLocked?: boolean;
    hasProdDeviceRefreshToken?: boolean;
    [key: string]: unknown;
  };
  frontierStatus?: {
    installed?: boolean;
    wsReadyState?: number;
    [key: string]: unknown;
  };
  riskPaused?: WorkstationRiskPaused | null;
  exceptions?: WorkstationExceptionCard[];
  lastSelfCheck?: SelfCheckReport | null;
  lastDispatch?: {
    dispatchedWeavers?: number;
    details?: Array<{
      outcome?: string;
      weaverId?: string;
      weaverNo?: string;
      reason?: string;
    }>;
    [key: string]: unknown;
  } | null;
  lastOrderPull?: {
    at?: number;
    ordersCount?: number;
    importedOrders?: number;
    importedRefunds?: number;
    status?: string;
    summary?: string;
    overflowWarning?: {
      overflow?: boolean;
      utilizationPct?: number;
    };
    [key: string]: unknown;
  } | null;
  lastStockSync?: {
    details?: Array<{
      skuCode?: string;
      currentShelfStock?: number;
      previousStock?: number;
      afterStock?: number;
      shelfStock?: number;
    }>;
    [key: string]: unknown;
  } | null;
  lastReadonlySweep?: {
    products?: Array<{
      skuCode?: string;
      stockNum?: number;
      stock?: number;
      shelfStock?: number;
      currentShelfStock?: number;
      skus?: Array<{ code?: string; stockNum?: number }>;
    }>;
    [key: string]: unknown;
  } | null;
  recentLogs?: Array<{ at?: number; ts?: number; msg?: string; text?: string; level?: string; t?: string; txt?: string }>;
  [key: string]: unknown;
}

export interface ProdDraftRound {
  r: string;
  text: string;
  sts: number;
  note: string;
  videoId: string;
}

export interface ProdDraftPart {
  name: string;
  rounds: ProdDraftRound[];
}

export interface ProdDraft {
  title: string;
  skuCode: string;
  patternId: string;
  shipMode: string;
  standardMin: number;
  priceYuan: number;
  craftFeeYuan: number;
  yarnPoolYuan: number;
  wasteRateBp: number;
  shipShareYuan: number;
  accessoryYuan: number;
  enableCustom: boolean;
  customExtraYuan: number;
  customCraftBonusYuan: number;
  isZeroProfitSku: boolean;
  autoSyncDoudianStock: boolean;
  isCreatorCollab: boolean;
  creatorName: string;
  royaltyYuan: number;
  trafficPct: number;
  qcOwner: string;
  douyinTemplateId: string;
  leafCategoryId: string;
  publishMode: string;
  selectedYarns: Record<string, number>;
  activePartIdx: number;
  curPreviewRound: number;
  parts: ProdDraftPart[];
}

export interface LastUndoAction {
  kind: "round_delete" | string;
  partIdx: number;
  idx: number;
  round: ProdDraftRound;
}

export interface IssuedDeviceBanner {
  deviceId: string;
  pairingCode: string;
  label: string;
}

export interface DeletePreflightResult {
  weaverNo: string;
  ok: boolean;
  summary: string;
}

export interface BagStickerItem {
  code: string;
  batchId?: string;
}

export interface BagStickerModalState {
  weaverId?: string;
  weaverNo?: string;
  unusedCount?: number;
  selectedCode?: string;
  items?: BagStickerItem[];
}

export interface VideoPickTarget {
  partIdx: number;
  roundIdx: number;
}

export type SafeStockPlanEntry = Pick<
  CloudActionOutput<"admin.liveSafeStockPlan">[string],
  "totalSafeQty" | "readyStock" | "craftCapacity"
> & {
  [key: string]: unknown;
};

export interface SafeStockState {
  horizonDays: number;
  sasaWeightPct: number;
  plan: Record<string, SafeStockPlanEntry> | null;
  pushedSummary: string;
}

export interface WorkstationRiskIncident {
  incidentId?: string;
  id?: string;
  at?: number;
  triggeredAt?: number;
  createdAt?: number;
  resolvedAt?: number;
  triggerPath?: string;
  triggerPhase?: string;
  kind?: string;
  summary?: string;
  resolved?: boolean;
  stats?: { reqLast60s?: number; [key: string]: unknown };
  [key: string]: unknown;
}

export interface AdminState {
  adminToken: string;
  adminUser: string;
  serverEnvStage: AdminEnvStage;
  overview: AdminOverview | null;
  settings: AdminSettings | null;
  health: SystemHealthReport | null;
  deadLetters: DeadLetterItem[];
  studioAssets: StudioAssets;
  weavers: AdminWeaver[];
  d1SlotsUsed: number;
  d2SlotsUsed: number;
  reviewers: AdminReviewer[];
  recruitState: RecruitAdminState;
  analytics: AnalyticsSummary;
  tickets: AdminTicket[];
  tasks: AdminInboxTask[];
  resolvedToday: AdminInboxTask[];
  selectedId: string;
  kitTrackingById: Record<string, string>;
  kitTrackErrorById: Record<string, string>;
  csSelectedId: string;
  csDraft: string;
  csLookupQuery: string;
  csLookupCard: LookupOrderCard | null;
  activeSettleBatchId: string;
  csvOrderRows: DouyinOrderCsvRow[];
  csvRefundRows: DouyinRefundCsvRow[] | undefined;
  csvClosedRefundExternalIds: string[];
  csvClosedRefundEntries: ParsedClosedRefundEntry[];
  csvOrderFileName: string;
  csvRefundFileName: string;
  csvStep12Summary: string;
  csvLogRows: DouyinLogisticsCsvRow[];
  csvLogFileName: string;
  csvStep3Summary: string;
  csvBills: DouyinShippingBillInputRow[];
  csvBillFileName: string;
  csvStep4Summary: string;
  issuedDeviceBanner: IssuedDeviceBanner | null;
  lastDeletePreflight: DeletePreflightResult | null;
  bagStickerModal: BagStickerModalState | null;
  wsRiskIncidents: WorkstationRiskIncident[];
  wsRiskIncidentsLoading: boolean;
  logs: AdminLogEntry[];
  endpointUrl: string;
  localDevApiUrl: string;
  localDevAdminToken: string;
  localDevIsolated: boolean;
  prodApiUrl: string;
  workstationToken: string;
  authEpoch: number;
  tab: string;
  busy: boolean;
  wsOnline: boolean;
  wsSnapshot: WorkstationSnapshot | null;
  selfCheckRunning: boolean;
  selfCheckReport: SelfCheckReport | null;
  selfCheckError: string;
  autoSelfCheckTriggered: boolean;
  showWeaverRows: boolean;
  mode: AutopilotUiMode | string;
  inboxFilter: string;
  manualMenuOpen: boolean;
  lastUndo: LastUndoAction | null;
  rejectChips: Set<string>;
  pickupChoices: Map<string, string>;
  settleFailedMap: Map<string, boolean>;
  spotlightQuery: string;
  spotlightLookupCard: LookupOrderCard | null;
  activeDrawerWeaverId: string;
  settingsSection: SettingsSection | string;
  prodNameError: string;
  prodDraftSavedAt: number;
  prodDraftRestored: boolean;
  csViewMode: string;
  aftersaleFilter: string;
  csFilter: string;
  activeProdKey: string;
  previewRole: "weaver" | "buyer" | string;
  prod: ProdDraft;
  vidPickTarget: VideoPickTarget | null;
  peopleSearch: string;
  peoplePoolFilter: string;
  peoplePage: number;
  peoplePageSize: number;
  editingReviewerId: string | null;
  yarnWeekKey: string;
  csvZeroRefund: boolean;
  csvAutoDispatchNow: boolean;
  safeStock: SafeStockState;
  offlineShipWeaverId: string;
  newDeviceType: string;
  newDeviceName: string;
  bagBindWeaver: string;
  bagBindQty: number;
  showLegalEditor: boolean;
  showAllLowBagQueue: boolean;
  showWeaverRecruitFold: boolean;
  lbTaskId: string;
  lbPhotoIdx: number;
  lbCompareRef: boolean;
  wsSyncWarning: string;
  healthError: string;
  envPopoverOpen: boolean;
  envSwitching: boolean;
  envSwitchStepText: string;
  envRecoveredBannerText: string;
  authIssue30dDevice: boolean;
  authInlineError: string;
  pendingProdSwitchAfterLogin: boolean;
  fleverDrillRunning: string;
  fleverDrillResult: FleverDrillResult | null;
}

export interface AdminControlFields {
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  type?: string;
  open?: boolean;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  showModal?: () => void;
  close?: () => void;
  setSelectionRange?: (start: number, end: number) => void;
  files?: { readonly length: number; [index: number]: unknown } | null;
}

export interface CallAdminOptions {
  skipAuth?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CallAdminFn {
  <A extends AdminCloudAction>(
    action: A,
    ...args: CloudCallWithOptsArgs<A, CallAdminOptions>
  ): Promise<CloudActionOutput<A>>;
}
