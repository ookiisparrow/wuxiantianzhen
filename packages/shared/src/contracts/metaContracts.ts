import type { EnvStage } from "../envStage.ts";
import { AppError, ERROR_CODES } from "../errors.ts";
import type { Fen } from "../money.ts";
import type { ShipmentDoc } from "../schemas.ts";
import type { OrderPackageStatus, RefundStatus, ShipmentStatus } from "../status.ts";
import type { CloudEmptyPayload, DispatchPoolTickResultView } from "./sharedContractTypes.ts";

export const CONTRACT_EPOCH = 3 as const;
export const MIN_SUPPORTED_CONTRACT_EPOCH = 1 as const;
export const MAX_CONTRACT_COMPAT_WINDOW = 2 as const;

export type ClientAppKind = "mp-weaver" | "mp-buyer" | "admin" | "workstation" | "unknown";

export interface ClientProtocolMeta {
  readonly epoch: number;
  readonly clientApp?: ClientAppKind;
  readonly appVersion?: string;
}

export interface ServerProtocolMeta {
  readonly epoch: number;
  readonly minSupportedEpoch: number;
  readonly upgradeRecommended?: boolean;
}

const VALID_CLIENT_APPS = new Set<string>(["mp-weaver", "mp-buyer", "admin", "workstation", "unknown"]);
const FORBIDDEN_META_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function parseClientProtocolMeta(raw: unknown): ClientProtocolMeta | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "clientMeta 必须是对象");
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "clientMeta 必须是纯对象");
  }
  const rec = raw as Record<string, unknown>;
  for (const k of Object.getOwnPropertyNames(rec)) {
    if (FORBIDDEN_META_KEYS.has(k)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `clientMeta 禁止字段：${k}`);
    }
  }
  const epoch = rec.epoch;
  if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "clientMeta.epoch 必须是非负整数");
  }
  const rawApp = rec.clientApp;
  const clientApp: ClientAppKind | undefined =
    typeof rawApp === "string" && VALID_CLIENT_APPS.has(rawApp) ? (rawApp as ClientAppKind) : undefined;
  const appVersion = typeof rec.appVersion === "string" && rec.appVersion.trim() ? rec.appVersion.trim().slice(0, 32) : undefined;
  return {
    epoch,
    ...(clientApp ? { clientApp } : {}),
    ...(appVersion ? { appVersion } : {}),
  };
}

export function buildServerProtocolMeta(clientEpoch?: number): ServerProtocolMeta {
  const upgradeRecommended = typeof clientEpoch === "number" && clientEpoch < CONTRACT_EPOCH;
  return {
    epoch: CONTRACT_EPOCH,
    minSupportedEpoch: MIN_SUPPORTED_CONTRACT_EPOCH,
    ...(upgradeRecommended ? { upgradeRecommended: true } : {}),
  };
}

export type CloudActionDomain =
  | "auth"
  | "weaver"
  | "reviewer"
  | "buyer"
  | "admin"
  | "system"
  | "webhook"
  | "cron";

export type CloudActionAuthLevel =
  | "public"
  | "buyer"
  | "weaver"
  | "reviewer"
  | "admin_or_workstation"
  | "admin_only"
  | "webhook"
  | "cron";

export interface CloudActionMeta {
  readonly domain: CloudActionDomain;
  readonly readOnly: boolean;
  readonly authLevel: CloudActionAuthLevel;
}

export const BUYER_REFUND_TRIGGERS = Object.freeze(["buyer_pre_dispatch", "buyer_in_making", "in_transit_intercept", "buyer_return_7d", "quality_defect"] as const);
export type BuyerRefundTrigger = (typeof BUYER_REFUND_TRIGGERS)[number];

const mkMeta = <D extends CloudActionDomain, R extends boolean, A extends CloudActionAuthLevel>(
  domain: D,
  readOnly: R,
  authLevel: A,
) => ({ domain, readOnly, authLevel }) as const;

const WV_W = mkMeta("weaver", false, "weaver");
const WV_R = mkMeta("weaver", true, "weaver");
const RV_R = mkMeta("reviewer", true, "reviewer");
const BY_P = mkMeta("buyer", true, "public");
const BY_W = mkMeta("buyer", false, "buyer");
const BY_R = mkMeta("buyer", true, "buyer");
const AD_P = mkMeta("admin", false, "public");
const AO_W = mkMeta("admin", false, "admin_only");
const AO_R = mkMeta("admin", true, "admin_only");
const AW_W = mkMeta("admin", false, "admin_or_workstation");
const AW_R = mkMeta("admin", true, "admin_or_workstation");
const WH_W = mkMeta("webhook", false, "webhook");
const CR_W = mkMeta("cron", false, "cron");

export const CLOUD_ACTION_META = {
  "auth.login": mkMeta("auth", false, "public"),

  "weaver.funnelStep1": WV_W,
  "weaver.unlockExamSample": WV_W,
  "weaver.submitTrialPhotos": WV_W,
  "weaver.scheduleSampleShipment": WV_W,
  "weaver.signContract": WV_W,
  "weaver.confirmStarterKitReceived": WV_W,
  "weaver.dashboard": WV_R,
  "weaver.saveBankCard": WV_W,
  "weaver.saveAddress": WV_W,
  "weaver.reportTrackingNo": WV_W,
  "weaver.verifyWaybillByTrackingNo": WV_W,
  "weaver.reportCourierNoShow": WV_W,
  "weaver.resolveEarlyRefundChoice": WV_W,
  "weaver.respondOffer": WV_W,
  "weaver.getHeadPattern": WV_R,
  "weaver.getPatternSignedUrl": WV_R,
  "weaver.releaseOrder": WV_W,
  "weaver.submitFinishedWork": WV_W,
  "weaver.sealAndSubmit": WV_W,
  "weaver.saveYarnDraft": WV_W,
  "weaver.submitYarnClaim": WV_W,
  "weaver.cancelYarnClaim": WV_W,
  "weaver.confirmYarnReceived": WV_W,
  "weaver.setAcceptingOrders": WV_W,
  "weaver.requestExit": WV_W,
  "weaver.submitTicket": WV_W,
  "weaver.myTickets": WV_R,

  "reviewer.login": mkMeta("reviewer", false, "public"),
  "reviewer.listPending": RV_R,
  "reviewer.getCard": RV_R,
  "reviewer.decide": mkMeta("reviewer", false, "reviewer"),
  "reviewer.listHistory": RV_R,

  "buyer.listCatalog": BY_P,
  "buyer.saveAddress": BY_W,
  "buyer.checkSellability": BY_P,
  "buyer.createOrder": BY_W,
  "buyer.listOrders": BY_R,
  "buyer.confirmReceipt": BY_W,
  "buyer.requestRefund": BY_W,
  "buyer.subscribeRestock": BY_W,
  "buyer.submitTicket": BY_W,
  "buyer.myTickets": BY_R,
  "buyer.claimPassport": { domain: "buyer", readOnly: false, authLevel: "buyer" },

  "admin.login": AD_P,
  "admin.refreshSession": AD_P,
  "admin.issueDeviceSession": AO_W,
  "admin.listDeviceSessions": AO_R,
  "admin.revokeDeviceSession": AO_W,
  "admin.overview": AW_R,
  "admin.shipStarterKit": AO_W,
  "admin.funnelPassPortfolio": AO_W,
  "admin.funnelApproveContract": AO_W,
  "admin.funnelSampleInspect": AO_W,
  "admin.funnelReleaseWaitCapacity": AO_W,
  "admin.funnelPassTrialPhotos": AO_W,
  "admin.arbitratePhotoReview": AO_W,
  "admin.upsertReviewer": AO_W,
  "admin.listReviewers": AO_R,
  "admin.reassignManualHold": AO_W,
  "admin.releaseManualHold": AO_W,
  "admin.listTickets": AO_R,
  "admin.resolveTicket": AO_W,
  "admin.setConfig": AO_W,
  "admin.getConfig": AO_R,
  "admin.getSettingsSnapshot": AW_R,
  "admin.updateSettings": AO_W,
  "admin.generateBagStickers": AO_W,
  "admin.listWeaverUnusedBagStickers": AO_R,
  "admin.recordBagStickerReplenish": AO_W,
  "admin.confirmPackageSigned": AO_W,
  "admin.upsertWeaverProfile": AO_W,
  "admin.manageWeaverStatus": AO_W,
  "admin.liveSafeStockPlan": AW_R,
  "admin.previewDouyinCsv": AW_R,
  "admin.commitDouyinCsv": AW_W,
  "admin.holdPackage": AO_W,
  "admin.setAlertWebhook": AW_W,
  "admin.releaseCoolingPackage": AO_W,
  "admin.promoteWeaverPool": AO_W,
  "admin.syncWeaverDoudianAddress": AW_W,
  "admin.listDoudianDispatchQueue": AW_R,
  "admin.getCopilotStateSnapshot": AW_R,
  "admin.recordAutoReship": AW_W,
  "admin.recordAutoReshipCancelOnly": AW_W,
  "admin.recordSyncedDoudianFlags": AW_W,
  "admin.reconcileDouyinShippingBills": AW_W,
  "admin.lookupOrderFulfillmentCard": AW_R,
  "admin.batchLookupOrderFulfillmentCards": AW_R,
  "admin.reportDoudianAnomalies": AW_W,
  "admin.importDouyinLogistics": AW_W,
  "admin.resetCancelledDouyinPickup": AW_W,
  "admin.checkWeaverAddressDeletePreflight": AW_R,
  "admin.exportSupplierYarnCsv": AO_W,
  "admin.redownloadSupplierYarnCsv": AO_W,
  "admin.exportBankPayoutCsv": AO_W,
  "admin.redownloadBankPayoutCsv": AO_W,
  "admin.voidSettlementBatch": AO_W,
  "admin.confirmBankPayoutPaid": AO_W,
  "admin.resolveRefund": AO_W,
  "admin.recordDouyinReturnAtStation": AO_W,
  "admin.completeReturnStationResale": AO_W,
  "admin.recordPackageLogisticsLoss": AO_W,
  "admin.recordCourierClaimRecovery": AO_W,
  "admin.releaseAftersaleHold": AO_W,
  "admin.confirmDouyinPickupCancelled": AW_W,
  "admin.resolveInTransitReturn": AO_W,
  "admin.confirmPendingAftersaleRefund": AO_W,
  "admin.updateAftersaleReturnTracking": AO_W,
  "admin.upsertYarn": AO_W,
  "admin.upsertPatternModule": AO_W,
  "admin.upsertPattern": AO_W,
  "admin.upsertStyle": AO_W,
  "admin.bindStyleDoudianProduct": AW_W,
  "admin.upsertProduct": AO_W,
  "admin.listCatalogStudioAssets": AW_R,
  "admin.publishUnifiedCatalogItem": AO_W,
  "admin.listWeavers": AO_R,
  "admin.toggleStyleEnrollment": AO_W,
  "admin.getRecruitAdminState": AO_R,
  "admin.getAnalyticsSummary": AO_R,
  "admin.systemHealthCheck": AW_R,
  "admin.workstationHeartbeat": AW_W,
  "admin.listDeadLetters": AO_R,
  "admin.resolveDeadLetter": AO_W,

  "system.health": mkMeta("system", true, "public"),
  "webhook.wxpay": WH_W,
  "webhook.kuaidi100": WH_W,
  "cron.dispatchTick": CR_W,
  "cron.fiveMinuteWatchdog": CR_W,
  "cron.dailySettleAndReconcile": CR_W,
  "cron.dailyDueAndStockAlert": CR_W,
  "cron.weeklyGovernance": CR_W,
} as const satisfies Readonly<Record<string, CloudActionMeta>>;

export type SharedCloudActionName = keyof typeof CLOUD_ACTION_META;
export type WeaverCloudAction = "auth.login" | Extract<SharedCloudActionName, `weaver.${string}`>;
export type ReviewerCloudAction = Extract<SharedCloudActionName, `reviewer.${string}`>;
export type BuyerCloudAction = "auth.login" | Extract<SharedCloudActionName, `buyer.${string}`>;
export type AdminCloudAction = Extract<SharedCloudActionName, `admin.${string}`>;

export type ReadOnlyWeaverAction = {
  [K in SharedCloudActionName]: (typeof CLOUD_ACTION_META)[K] extends { readonly domain: "weaver"; readonly readOnly: true }
    ? K
    : never;
}[SharedCloudActionName];

export const READ_ONLY_WEAVER_ACTIONS: readonly ReadOnlyWeaverAction[] = Object.freeze(
  (Object.keys(CLOUD_ACTION_META) as SharedCloudActionName[]).filter(
    (action): action is ReadOnlyWeaverAction =>
      CLOUD_ACTION_META[action].domain === "weaver" && CLOUD_ACTION_META[action].readOnly,
  ),
);

export interface DailySettleAndReconcileResponse {
  settledReadyCount: number;
  failedCount: number;
  failedPackages: Array<{ packageId: string; error: string }>;
  skippedOpenRefundCount: number;
  reconciledWeavers: number;
  mismatches: string[];
  analyticsError?: string;
  alertNotificationId?: string;
  alertSmsSent?: boolean;
  alertWebhookSent?: boolean;
}

export type WatchdogSubtaskOutcome<T> = T | { error: string };

export interface WatchdogWorkstationHeartbeatOutcome {
  checked: boolean; stale: boolean; neverSeen?: boolean; criticalHalt?: boolean; riskPaused?: boolean;
  pausedMin?: number; ageMin?: number; alerted: boolean; deduped?: boolean; smsSent?: boolean; webhookSent?: boolean;
}

export interface FiveMinuteWatchdogResponse {
  offers?: WatchdogSubtaskOutcome<{ timedOutOffers: number; promptedStalls: number; reclaimedStalls: number; awaitingSealAlerts: number }>;
  stock?: WatchdogSubtaskOutcome<{ releasedUnits: number; touchedDocs: number }>;
  sla?: WatchdogSubtaskOutcome<{ autoApproved: number; escalatedToAdmin: number; autoClosedCancelled?: number }>;
  unpaidOrders?: WatchdogSubtaskOutcome<{ closedOrders: number; releasedStockUnits: number; healedPaidOrders: number; healFailedOrders?: number; queryFailedOrders?: number; healErrors?: string[] }>;
  smsReminders?: WatchdogSubtaskOutcome<{ smsSentCount: number; failedCount: number; skippedCount: number; logInsertFailedCount: number }>;
  pickupRetries?: WatchdogSubtaskOutcome<{ retriedCount: number; scheduledCount: number; escalatedToManualHold: number; errors: Array<{ packageId: string; error: string }> }>;
  overdueMpPickups?: WatchdogSubtaskOutcome<{ checkedCount: number; reshippedCount: number; escalatedCount: number; skippedCount: number }>;
  selfShipAutoConfirm?: WatchdogSubtaskOutcome<{ checkedCount: number; confirmedCount: number; skippedCount: number }>;
  wxShippingRetries?: WatchdogSubtaskOutcome<{ checkedCount: number; uploadedCount: number; failedCount: number }>;
  stuckRefunds?: WatchdogSubtaskOutcome<{ checked: number; completed: number; failed: number; stillProcessing: number; errors: Array<{ refundId: string; error: string }> }>;
  stateWatch?: WatchdogSubtaskOutcome<{
    staleAftersaleAlerted: number; staleManualHoldAlerted: number; staleShippedAlerted: number; overduePickupAlerted: number;
    staleSettlementBatchAlerted: number; staleNeedsAdminQcAlerted: number; staleReadyToShipAlerted: number; staleSettledReadyAlerted: number;
    staleSignedRefundAlerted: number; totalAlerted: number;
  }>;
  workstationHeartbeat?: WatchdogSubtaskOutcome<WatchdogWorkstationHeartbeatOutcome>;
  scheduledCronCatchup?: WatchdogSubtaskOutcome<{
    checked: number; caughtUp: string[]; failed?: Record<string, string>; exhausted?: string[]; skippedBackoff?: string[];
  }>;
  pendingAlertWebhooks?: WatchdogSubtaskOutcome<{
    checkedCount: number; retriedCount: number; deliveredCount: number; stillPendingCount: number; expiredCount?: number; backoffSkippedCount?: number;
  }>;
  criticalTicketAlerts?: WatchdogSubtaskOutcome<{
    scanned: number; pushed: number; failed: number; skippedNoWebhook?: boolean; batched?: boolean;
  }>;
  dlqWatch?: WatchdogSubtaskOutcome<{ scanned: number; alerted: number; smsEscalated: number }>;
  errors?: Record<string, string>;
}

export interface DailyDueAndStockAlertResponse {
  nearDuePackageIds: string[]; staleStockDocIds: string[]; currentMonthSalesFen: Fen; legalEntityId?: string;
  taxAlertThresholdFen: Fen; solePropMonthlyCeilingFen: Fen; taxAlertTriggered: boolean;
  alertNotificationId?: string; taxAlertSmsSent?: boolean;
  restockWatch: { checkedCount: number; notifiedCount: number; skippedNoCapacityCount: number; failedCount: number; error?: string };
  alertWebhookSent?: boolean;
}

export interface WeeklyGovernanceResponse {
  activeWeaverCount: number; recent4WeekPackages: number; avgWeeklyOrdersPerWeaver: number;
  recommendOpenRecruitment: boolean; accruedPayableFen: Fen; unaccruedInFlightCraftFen: Fen; projected14dCashOutflowFen: Fen;
}

export interface SystemWebhookCronContractMap {
  "system.health": {
    req: CloudEmptyPayload;
    res: { ok: true; service: "wxtz-api"; envStage: EnvStage; envId?: string; collections: number };
  };
  "webhook.wxpay": {
    req: { headers?: Record<string, string | undefined>; rawBody?: string; orderId?: string; wxTransactionId?: string };
    res:
      | { ignoredEventType: string; refundHandled?: { refundId: string; refundStatus: RefundStatus } }
      | { ignoredTradeState: string }
      | { packageId: string; alreadyProcessed: boolean; manualHoldReason?: "ready_stock_expired_after_pay" | "late_pay_after_close" };
  };
  "webhook.kuaidi100": {
    req: {
      paramRaw?: string; param?: string; sign?: string; packageId?: string; thirdOrderId?: string; taskId?: string;
      orderId?: string; state?: string; trackingNo?: string; carrierCode?: string; courierName?: string;
      courierPhone?: string; pickupCode?: string; shippingCostFen?: number;
    };
    res: {
      packageId: string; shipmentStatus: ShipmentStatus; packageStatus: OrderPackageStatus;
      handled?: boolean; scene?: "shipment" | "funnel_sample"; funnelId?: string;
      retries?: number; movedToManualHold?: boolean; wxShippingSyncStatus?: ShipmentDoc["wxShippingSyncStatus"];
    };
  };
  "cron.dispatchTick": { req: { maxWaitingPerTick?: number }; res: DispatchPoolTickResultView };
  "cron.fiveMinuteWatchdog": { req: CloudEmptyPayload; res: FiveMinuteWatchdogResponse };
  "cron.dailySettleAndReconcile": { req: { forceFullScan?: boolean }; res: DailySettleAndReconcileResponse };
  "cron.dailyDueAndStockAlert": { req: CloudEmptyPayload; res: DailyDueAndStockAlertResponse };
  "cron.weeklyGovernance": { req: CloudEmptyPayload; res: WeeklyGovernanceResponse };
}
