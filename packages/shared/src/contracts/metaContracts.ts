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

export const CLOUD_ACTION_META = {
  "auth.login": { domain: "auth", readOnly: false, authLevel: "public" },

  "weaver.funnelStep1": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.unlockExamSample": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.submitTrialPhotos": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.scheduleSampleShipment": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.signContract": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.confirmStarterKitReceived": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.dashboard": { domain: "weaver", readOnly: true, authLevel: "weaver" },
  "weaver.saveBankCard": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.saveAddress": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.reportTrackingNo": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.verifyWaybillByTrackingNo": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.reportCourierNoShow": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.resolveEarlyRefundChoice": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.respondOffer": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.getHeadPattern": { domain: "weaver", readOnly: true, authLevel: "weaver" },
  "weaver.getPatternSignedUrl": { domain: "weaver", readOnly: true, authLevel: "weaver" },
  "weaver.releaseOrder": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.submitFinishedWork": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.sealAndSubmit": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.saveYarnDraft": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.submitYarnClaim": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.cancelYarnClaim": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.confirmYarnReceived": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.setAcceptingOrders": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.requestExit": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.submitTicket": { domain: "weaver", readOnly: false, authLevel: "weaver" },
  "weaver.myTickets": { domain: "weaver", readOnly: true, authLevel: "weaver" },

  "reviewer.login": { domain: "reviewer", readOnly: false, authLevel: "public" },
  "reviewer.listPending": { domain: "reviewer", readOnly: true, authLevel: "reviewer" },
  "reviewer.getCard": { domain: "reviewer", readOnly: true, authLevel: "reviewer" },
  "reviewer.decide": { domain: "reviewer", readOnly: false, authLevel: "reviewer" },
  "reviewer.listHistory": { domain: "reviewer", readOnly: true, authLevel: "reviewer" },

  "buyer.listCatalog": { domain: "buyer", readOnly: true, authLevel: "public" },
  "buyer.saveAddress": { domain: "buyer", readOnly: false, authLevel: "buyer" },
  "buyer.checkSellability": { domain: "buyer", readOnly: true, authLevel: "public" },
  "buyer.createOrder": { domain: "buyer", readOnly: false, authLevel: "buyer" },
  "buyer.listOrders": { domain: "buyer", readOnly: true, authLevel: "buyer" },
  "buyer.confirmReceipt": { domain: "buyer", readOnly: false, authLevel: "buyer" },
  "buyer.requestRefund": { domain: "buyer", readOnly: false, authLevel: "buyer" },
  "buyer.subscribeRestock": { domain: "buyer", readOnly: false, authLevel: "buyer" },
  "buyer.submitTicket": { domain: "buyer", readOnly: false, authLevel: "buyer" },
  "buyer.myTickets": { domain: "buyer", readOnly: true, authLevel: "buyer" },
  "buyer.claimPassport": { domain: "buyer", readOnly: false, authLevel: "buyer" },

  "admin.login": { domain: "admin", readOnly: false, authLevel: "public" },
  "admin.refreshSession": { domain: "admin", readOnly: false, authLevel: "public" },
  "admin.issueDeviceSession": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.listDeviceSessions": { domain: "admin", readOnly: true, authLevel: "admin_only" },
  "admin.revokeDeviceSession": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.overview": { domain: "admin", readOnly: true, authLevel: "admin_or_workstation" },
  "admin.shipStarterKit": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.funnelPassPortfolio": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.funnelApproveContract": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.funnelSampleInspect": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.funnelReleaseWaitCapacity": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.funnelPassTrialPhotos": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.arbitratePhotoReview": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.upsertReviewer": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.listReviewers": { domain: "admin", readOnly: true, authLevel: "admin_only" },
  "admin.reassignManualHold": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.releaseManualHold": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.listTickets": { domain: "admin", readOnly: true, authLevel: "admin_only" },
  "admin.resolveTicket": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.setConfig": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.getConfig": { domain: "admin", readOnly: true, authLevel: "admin_only" },
  "admin.getSettingsSnapshot": { domain: "admin", readOnly: true, authLevel: "admin_or_workstation" },
  "admin.updateSettings": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.generateBagStickers": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.listWeaverUnusedBagStickers": { domain: "admin", readOnly: true, authLevel: "admin_only" },
  "admin.recordBagStickerReplenish": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.confirmPackageSigned": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.upsertWeaverProfile": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.manageWeaverStatus": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.liveSafeStockPlan": { domain: "admin", readOnly: true, authLevel: "admin_or_workstation" },
  "admin.previewDouyinCsv": { domain: "admin", readOnly: true, authLevel: "admin_or_workstation" },
  "admin.commitDouyinCsv": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.holdPackage": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.setAlertWebhook": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.releaseCoolingPackage": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.promoteWeaverPool": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.syncWeaverDoudianAddress": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.listDoudianDispatchQueue": { domain: "admin", readOnly: true, authLevel: "admin_or_workstation" },
  "admin.getCopilotStateSnapshot": { domain: "admin", readOnly: true, authLevel: "admin_or_workstation" },
  "admin.recordAutoReship": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.recordAutoReshipCancelOnly": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.recordSyncedDoudianFlags": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.reconcileDouyinShippingBills": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.lookupOrderFulfillmentCard": { domain: "admin", readOnly: true, authLevel: "admin_or_workstation" },
  "admin.batchLookupOrderFulfillmentCards": { domain: "admin", readOnly: true, authLevel: "admin_or_workstation" },
  "admin.reportDoudianAnomalies": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.importDouyinLogistics": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.resetCancelledDouyinPickup": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.checkWeaverAddressDeletePreflight": { domain: "admin", readOnly: true, authLevel: "admin_or_workstation" },
  "admin.exportSupplierYarnCsv": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.redownloadSupplierYarnCsv": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.exportBankPayoutCsv": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.redownloadBankPayoutCsv": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.voidSettlementBatch": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.confirmBankPayoutPaid": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.resolveRefund": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.recordDouyinReturnAtStation": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.completeReturnStationResale": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.recordPackageLogisticsLoss": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.recordCourierClaimRecovery": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.releaseAftersaleHold": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.confirmDouyinPickupCancelled": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.resolveInTransitReturn": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.confirmPendingAftersaleRefund": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.updateAftersaleReturnTracking": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.upsertYarn": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.upsertPatternModule": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.upsertPattern": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.upsertStyle": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.bindStyleDoudianProduct": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.upsertProduct": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.listCatalogStudioAssets": { domain: "admin", readOnly: true, authLevel: "admin_or_workstation" },
  "admin.publishUnifiedCatalogItem": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.listWeavers": { domain: "admin", readOnly: true, authLevel: "admin_only" },
  "admin.toggleStyleEnrollment": { domain: "admin", readOnly: false, authLevel: "admin_only" },
  "admin.getRecruitAdminState": { domain: "admin", readOnly: true, authLevel: "admin_only" },
  "admin.getAnalyticsSummary": { domain: "admin", readOnly: true, authLevel: "admin_only" },
  "admin.systemHealthCheck": { domain: "admin", readOnly: true, authLevel: "admin_or_workstation" },
  "admin.workstationHeartbeat": { domain: "admin", readOnly: false, authLevel: "admin_or_workstation" },
  "admin.listDeadLetters": { domain: "admin", readOnly: true, authLevel: "admin_only" },
  "admin.resolveDeadLetter": { domain: "admin", readOnly: false, authLevel: "admin_only" },

  "system.health": { domain: "system", readOnly: true, authLevel: "public" },
  "webhook.wxpay": { domain: "webhook", readOnly: false, authLevel: "webhook" },
  "webhook.kuaidi100": { domain: "webhook", readOnly: false, authLevel: "webhook" },
  "cron.dispatchTick": { domain: "cron", readOnly: false, authLevel: "cron" },
  "cron.fiveMinuteWatchdog": { domain: "cron", readOnly: false, authLevel: "cron" },
  "cron.dailySettleAndReconcile": { domain: "cron", readOnly: false, authLevel: "cron" },
  "cron.dailyDueAndStockAlert": { domain: "cron", readOnly: false, authLevel: "cron" },
  "cron.weeklyGovernance": { domain: "cron", readOnly: false, authLevel: "cron" },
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
