import type {
  DouyinClosedRefundEntry,
  DouyinOrderRow,
  DouyinParcelLogisticsRow,
  DouyinRefundRow,
  DouyinShippingBillRow,
} from "./douyinCsvParse.d.ts";

export type DbMode = "local" | "staging" | "prod";
export type AdminEnvStage = "" | DbMode;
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
    contactPhone?: string;
    province?: string;
    city?: string;
    district?: string;
    detail?: string;
    [key: string]: unknown;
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
  [key: string]: unknown;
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

export interface AdminDispatchPackage {
  _id?: string;
  packageId?: string;
  status?: string;
  packageStatus?: string;
  shipmentStatus?: string;
  trackingNo?: string;
  externalOrderId?: string;
  externalOrderIds?: string[];
  orderId?: string;
  orderIds?: string[];
  skuSummary?: string;
  weaverNo?: string;
  manualHoldReason?: string;
  preferJdUrgentRelay?: boolean;
  promisedShipDeadlineAt?: number;
  doudianRiskTags?: string[];
  scheduledPickupAt?: number;
  pickupWindowText?: string;
  bagQrCode?: string;
  pickedUpAt?: number;
  itemsSnapshot?: Array<{ skuCode?: string; qty?: number }>;
  [key: string]: unknown;
}

export interface AdminDispatchGroup {
  weaverId?: string;
  weaverNo?: string;
  doudianAddressAlias?: string;
  unscheduledPackageCount?: number;
  packageCount?: number;
  unscheduledCommaOrderIds?: string;
  commaOrderIds?: string;
  riskLevel?: string;
  preferJdUrgentRelay?: boolean;
  urgentPackageCount?: number;
  earliestDeadlineAt?: number;
  riskTags?: string[];
  blockedReason?: string;
  packages?: AdminDispatchPackage[];
  scheduledPickupPackages?: AdminDispatchPackage[];
  [key: string]: unknown;
}

export interface AdminCoolingOrder {
  packageId: string;
  externalOrderIds?: string[];
  skuSummary?: string;
  channel?: string;
  remainMin: number;
  [key: string]: unknown;
}

export interface AdminSettlementItem {
  weaverId: string;
  weaverNo?: string;
  realName?: string;
  amountFen?: number;
}

export interface AdminSettlementBatch {
  _id?: string;
  batchId?: string;
  status?: string;
  totalAmountFen?: number;
  payeeCount?: number;
  items?: AdminSettlementItem[];
  [key: string]: unknown;
}

export interface AdminReturnStationItem {
  _id: string;
  packageId?: string;
  skuCode?: string;
  returnAdvanceFen?: number;
  returnBalanceFen?: number;
  returnStationStatus?: string;
  [key: string]: unknown;
}

export interface AdminCourierClaim {
  _id: string;
  packageId?: string;
  [key: string]: unknown;
}

export interface AdminPendingRefund {
  _id: string;
  orderId?: string;
  packageId?: string;
  trigger?: string;
  amountFen?: number;
  reason?: string;
  [key: string]: unknown;
}

export interface AdminReconcileStatus {
  ok?: boolean;
  mismatchCount?: number;
  mismatches?: unknown[];
  checkedAt?: number;
  [key: string]: unknown;
}

export interface AdminTaxPolicy {
  monthlyRevenueTaxAlertFen?: number;
  taxBrakeFen?: number;
  solePropMonthlyCeilingFen?: number;
}

export interface AdminOverview {
  envStage?: AdminEnvStage;
  d1SlotsUsed?: number;
  d2SlotsUsed?: number;
  currentMonthSalesFen?: number;
  taxPolicy?: AdminTaxPolicy;
  coolingOrders?: AdminCoolingOrder[];
  doudianDispatchGroups?: AdminDispatchGroup[];
  manualHoldPackages?: AdminDispatchPackage[];
  inTransitPackages?: AdminDispatchPackage[];
  readyPackages?: AdminDispatchPackage[];
  aftersaleCases?: AdminInboxTaskRaw[];
  returnStationItems?: AdminReturnStationItem[];
  pendingCourierClaims?: AdminCourierClaim[];
  pendingRefunds?: AdminPendingRefund[];
  escalatedReviews?: AdminInboxTaskRaw[];
  doudianAddressTodos?: AdminInboxTaskRaw[];
  funnelCandidates?: AdminInboxTaskRaw[];
  pendingStarterKits?: AdminInboxTaskRaw[];
  openSettlementBatches?: AdminSettlementBatch[];
  settledBatches?: AdminSettlementBatch[];
  openTickets?: AdminTicket[];
  latestReconcileStatus?: AdminReconcileStatus;
  [key: string]: unknown;
}

export interface AdminAlertWebhookStatus {
  source?: "env" | "db" | "none" | string;
  enabled?: boolean;
  hasUrl?: boolean;
  maskedUrl?: string;
}

export interface AdminAuthorizedDevice {
  deviceId: string;
  name?: string;
  deviceType?: string;
  active?: boolean;
  revoked?: boolean;
  expiresAt?: number;
}

export interface AdminBagStickersSummary {
  bagStockTotal?: number;
  lowStockThreshold?: number;
  weavers?: Array<{
    weaverId: string;
    weaverNo?: string;
    name?: string;
    realName?: string;
    unusedCount?: number;
    [key: string]: unknown;
  }>;
  lowStockQueue?: Array<{
    weaverId: string;
    weaverNo?: string;
    name?: string;
    realName?: string;
    status?: string;
    remainingCount?: number;
    unusedCount?: number;
    [key: string]: unknown;
  }>;
}

export interface AdminSettings {
  doudian?: {
    driver?: string;
    shipPolicy?: string;
    presaleCoolMin?: number;
    spotCoolMin?: number;
    [key: string]: unknown;
  };
  dispatch?: {
    dispatchStart?: string;
    dispatchEnd?: string;
    reviewSlaHours?: number;
    miniappHorizonDays?: number;
    douyinHorizonDays?: number;
    cancelFreeHours?: number;
    stallPingHours?: number;
    stallReclaimHours?: number;
    stockClearDays?: number;
    [key: string]: unknown;
  };
  yarn?: {
    skeinRedeemUnitFen?: number;
    minShipSkeins?: number;
    shippingFeeInProvFen?: number;
    shippingFeeCrossProvFen?: number;
    [key: string]: unknown;
  };
  settlementPolicy?: {
    douyinReturnAdvanceBp?: number;
    [key: string]: unknown;
  };
  entity?: {
    legalEntityId?: string;
    activeMchId?: string;
    oldMchId?: string;
    newMchId?: string;
    selfShipReimbFen?: number;
    monthlyRevenueTaxAlertFen?: number;
    taxBrakeFen?: number;
    solePropMonthlyCeilingFen?: number;
    currentMonthSalesFen?: number;
    d1SlotsUsed?: number;
    d2SlotsUsed?: number;
    doudianSlotLimit?: number;
    allowOpenidRebind?: boolean;
    allowUnionidRebind?: boolean;
    [key: string]: unknown;
  };
  warehouse?: {
    returnAddr?: string;
    [key: string]: unknown;
  };
  legal?: {
    contractVersion?: string;
    contractTitle?: string;
    contractSummary?: string;
    contractBody?: string;
    [key: string]: unknown;
  };
  alertWebhook?: AdminAlertWebhookStatus | null;
  devices?: AdminAuthorizedDevice[];
  bagStickers?: AdminBagStickersSummary;
  [key: string]: unknown;
}

export interface HealthCheckItem {
  status?: "green" | "yellow" | "red" | string;
  summary?: string;
  metrics?: {
    ageMin?: number;
    openCount?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface SystemHealthReport {
  status?: "green" | "yellow" | "red" | string;
  checkedAt?: number;
  checks?: {
    workstationHeartbeat?: HealthCheckItem;
    deadLetters?: HealthCheckItem;
    ledgerReconcile?: HealthCheckItem;
    [key: string]: HealthCheckItem | undefined;
  };
  [key: string]: unknown;
}

export interface DeadLetterItem {
  id: string;
  operation?: string;
  errorMessage?: string;
  [key: string]: unknown;
}

export interface StudioYarnItem {
  _id: string;
  supplierSkuCode?: string;
  name?: string;
  unitCostFen?: number;
  unitWeightG?: number;
  status?: string;
  [key: string]: unknown;
}

export interface StudioPatternRound {
  round?: string;
  r?: string;
  rowNo?: number;
  text?: string;
  instruction?: string;
  stitchCount?: number;
  sts?: number;
  note?: string;
  tip?: string;
  videoId?: string;
}

export interface StudioPatternPart {
  partName?: string;
  name?: string;
  steps?: StudioPatternRound[];
  rounds?: StudioPatternRound[];
}

export interface StudioPatternItem {
  _id: string;
  skuCode?: string;
  parts?: StudioPatternPart[];
  [key: string]: unknown;
}

export interface StudioStyleItem {
  _id: string;
  skuCode?: string;
  name?: string;
  patternId?: string;
  doudianProductId?: string;
  yarnBom?: Array<{ yarnCode: string; netWeightG: number }>;
  standardMin?: number;
  craftFeeFen?: number;
  yarnPoolAccrualFen?: number;
  wasteRateBp?: number;
  weaverShipShareFen?: number;
  extraAccessoryCostFen?: number;
  customCraftBonusFen?: number;
  isZeroProfitSku?: boolean;
  autoSyncDoudianStock?: boolean;
  ownerType?: string;
  creatorUserId?: string;
  royaltyFen?: number;
  trafficCommissionBp?: number;
  qcOwner?: string;
  [key: string]: unknown;
}

export interface StudioProductItem {
  _id?: string;
  skuCode?: string;
  title?: string;
  status?: string;
  saleType?: string;
  priceFen?: number;
  customizable?: boolean;
  skus?: Array<{
    skuCode?: string;
    customizable?: boolean;
    priceFen?: number;
  }>;
  [key: string]: unknown;
}

export interface StudioAssets {
  patterns: StudioPatternItem[];
  styles: StudioStyleItem[];
  products: StudioProductItem[];
  yarns: StudioYarnItem[];
}

export interface AdminWeaver {
  userId: string;
  weaverNo: string;
  name?: string;
  region?: string;
  pool?: string;
  shippingMode?: string;
  acceptingOrders?: boolean;
  doudianAddrSyncState?: string;
  doudianAddressAlias?: string;
  creditScore: number;
  completedCount?: number;
  inHandCount?: number;
  certifiedStyles?: string[];
  smartAddr?: string;
  [key: string]: unknown;
}

export interface AdminReviewer {
  _id: string;
  displayName: string;
  username: string;
  status?: string;
  boundUserId?: string;
  [key: string]: unknown;
}

export interface RecruitAdminState {
  passPercentile: number;
  quizBank: Array<Record<string, unknown>>;
  waitingByRegion: {
    jzh: Array<Record<string, unknown>>;
    south_central: Array<Record<string, unknown>>;
    national: Array<Record<string, unknown>>;
    [key: string]: Array<Record<string, unknown>>;
  };
  regionGates: Array<{ key: string; name: string; open: boolean }>;
  [key: string]: unknown;
}

export interface AnalyticsStyleMetric {
  skuCode: string;
  name?: string;
  soldQty: number;
  reworkRatePct: number;
  craftFeeFen: number;
  riskClass?: string;
}

export interface AnalyticsSummary {
  styleMetrics: AnalyticsStyleMetric[];
  excessStock: {
    weaverExcessQty: number;
    returnStationQty: number;
    totalQty: number;
  };
  auditLogs: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface AdminTicket {
  _id: string;
  status?: string;
  type?: string;
  role?: string;
  userId?: string;
  relatedId?: string;
  title?: string;
  content?: string;
  reply?: string;
  adminReply?: string;
  createdAt?: number;
  updatedAt?: number;
  orderId?: string;
  externalOrderId?: string;
  senderName?: string;
  weaverName?: string;
  summary?: string;
  messages?: Array<{ text?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

export interface LookupOrderCard {
  found: boolean;
  externalOrderId?: string;
  packageId?: string;
  packageStatus?: string;
  shipmentStatus?: string;
  weaverRegion?: string;
  weaverNo?: string;
  safeProofText?: string;
  [key: string]: unknown;
}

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
  prodLocked: boolean;
  hasProdRefresh: boolean;
  heartbeatStale: boolean;
  heartbeatAgeMin: number;
}

export interface WorkstationSnapshot {
  cloudEnvStage?: AdminEnvStage;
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

export interface SafeStockPlanEntry {
  totalSafeQty: number;
  readyStock: number;
  craftCapacity: number;
  [key: string]: unknown;
}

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
  csvOrderRows: DouyinOrderRow[];
  csvRefundRows: DouyinRefundRow[] | undefined;
  csvClosedRefundExternalIds: string[];
  csvClosedRefundEntries: DouyinClosedRefundEntry[];
  csvOrderFileName: string;
  csvRefundFileName: string;
  csvStep12Summary: string;
  csvLogRows: DouyinParcelLogisticsRow[];
  csvLogFileName: string;
  csvStep3Summary: string;
  csvBills: DouyinShippingBillRow[];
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
  stagingApiUrl: string;
  prodApiUrl: string;
  cloudApiUrl: string;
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

export interface AdminActionResultMap {
  "admin.overview": AdminOverview;
  "admin.getSettingsSnapshot": AdminSettings;
  "admin.listCatalogStudioAssets": Partial<StudioAssets>;
  "admin.listWeavers": { weavers?: AdminWeaver[]; d1SlotsUsed?: number; d2SlotsUsed?: number };
  "admin.listReviewers": AdminReviewer[];
  "admin.getRecruitAdminState": RecruitAdminState;
  "admin.getAnalyticsSummary": AnalyticsSummary;
  "admin.listTickets": AdminTicket[];
  "admin.systemHealthCheck": SystemHealthReport;
  "admin.listDeadLetters": DeadLetterItem[] | { items?: DeadLetterItem[] };
  "admin.lookupOrderFulfillmentCard": LookupOrderCard;
  "admin.liveSafeStockPlan": Record<string, SafeStockPlanEntry>;
  "admin.listWeaverUnusedBagStickers": BagStickerModalState;
  "admin.setAlertWebhook": AdminAlertWebhookStatus;
  "admin.issueDeviceSession": {
    deviceId: string;
    refreshToken: string;
    token?: string;
    expiresAt?: number;
    refreshExpiresAt?: number;
  };
  "admin.login": {
    token?: string;
    deviceId?: string;
    refreshToken?: string;
    expiresAt?: number;
    refreshExpiresAt?: number;
    [key: string]: unknown;
  };
  "admin.previewDouyinCsv": {
    valid?: boolean;
    blockingErrors?: string[];
    validOrderCount?: number;
    newOrderCount?: number;
    [key: string]: unknown;
  };
  "admin.updateSettings": {
    snapshot?: AdminSettings;
    [key: string]: unknown;
  };
  "admin.publishUnifiedCatalogItem": {
    initialSafeStock?: number;
    style?: { _id?: string; [key: string]: unknown };
    doudianDraftSpec?: Record<string, unknown>;
    [key: string]: unknown;
  };
  "admin.checkWeaverAddressDeletePreflight": {
    canDelete?: boolean;
    eligible?: boolean;
    blockingReasons?: string[];
    summary?: string;
    reason?: string;
    [key: string]: unknown;
  };
  "admin.redownloadBankPayoutCsv": {
    csvContent?: string;
    filename?: string;
    [key: string]: unknown;
  };
}

export interface CallAdminFn {
  <K extends keyof AdminActionResultMap>(
    action: K,
    payload?: Record<string, unknown>,
    opts?: CallAdminOptions,
  ): Promise<AdminActionResultMap[K]>;
  <T = Record<string, unknown>>(
    action: string,
    payload?: Record<string, unknown>,
    opts?: CallAdminOptions,
  ): Promise<T>;
}
