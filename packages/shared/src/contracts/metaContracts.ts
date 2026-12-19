import type { EnvStage } from "../envStage.ts";
import type { Fen } from "../money.ts";
import type { ShipmentDoc } from "../schemas.ts";
import type { OrderPackageStatus, RefundStatus, ShipmentStatus } from "../status.ts";
import type { CloudEmptyPayload, DispatchPoolTickResultView } from "./sharedContractTypes.ts";

export type CloudActionDomain =
  | "auth"
  | "weaver"
  | "reviewer"
  | "buyer"
  | "admin"
  | "system"
  | "webhook"
  | "cron";

export interface CloudActionMeta {
  readonly domain: CloudActionDomain;
  readonly readOnly: boolean;
}

export const CLOUD_ACTION_META = {
  "auth.login": { domain: "auth", readOnly: false },

  "weaver.funnelStep1": { domain: "weaver", readOnly: false },
  "weaver.unlockExamSample": { domain: "weaver", readOnly: false },
  "weaver.submitTrialPhotos": { domain: "weaver", readOnly: false },
  "weaver.scheduleSampleShipment": { domain: "weaver", readOnly: false },
  "weaver.signContract": { domain: "weaver", readOnly: false },
  "weaver.confirmStarterKitReceived": { domain: "weaver", readOnly: false },
  "weaver.dashboard": { domain: "weaver", readOnly: true },
  "weaver.saveBankCard": { domain: "weaver", readOnly: false },
  "weaver.saveAddress": { domain: "weaver", readOnly: false },
  "weaver.reportTrackingNo": { domain: "weaver", readOnly: false },
  "weaver.verifyWaybillByTrackingNo": { domain: "weaver", readOnly: false },
  "weaver.reportCourierNoShow": { domain: "weaver", readOnly: false },
  "weaver.resolveEarlyRefundChoice": { domain: "weaver", readOnly: false },
  "weaver.respondOffer": { domain: "weaver", readOnly: false },
  "weaver.getHeadPattern": { domain: "weaver", readOnly: true },
  "weaver.getPatternSignedUrl": { domain: "weaver", readOnly: true },
  "weaver.releaseOrder": { domain: "weaver", readOnly: false },
  "weaver.submitFinishedWork": { domain: "weaver", readOnly: false },
  "weaver.sealAndSubmit": { domain: "weaver", readOnly: false },
  "weaver.saveYarnDraft": { domain: "weaver", readOnly: false },
  "weaver.submitYarnClaim": { domain: "weaver", readOnly: false },
  "weaver.cancelYarnClaim": { domain: "weaver", readOnly: false },
  "weaver.confirmYarnReceived": { domain: "weaver", readOnly: false },
  "weaver.setAcceptingOrders": { domain: "weaver", readOnly: false },
  "weaver.requestExit": { domain: "weaver", readOnly: false },
  "weaver.submitTicket": { domain: "weaver", readOnly: false },
  "weaver.myTickets": { domain: "weaver", readOnly: true },

  "reviewer.login": { domain: "reviewer", readOnly: false },
  "reviewer.listPending": { domain: "reviewer", readOnly: true },
  "reviewer.getCard": { domain: "reviewer", readOnly: true },
  "reviewer.decide": { domain: "reviewer", readOnly: false },
  "reviewer.listHistory": { domain: "reviewer", readOnly: true },

  "buyer.listCatalog": { domain: "buyer", readOnly: true },
  "buyer.saveAddress": { domain: "buyer", readOnly: false },
  "buyer.checkSellability": { domain: "buyer", readOnly: true },
  "buyer.createOrder": { domain: "buyer", readOnly: false },
  "buyer.listOrders": { domain: "buyer", readOnly: true },
  "buyer.confirmReceipt": { domain: "buyer", readOnly: false },
  "buyer.requestRefund": { domain: "buyer", readOnly: false },
  "buyer.subscribeRestock": { domain: "buyer", readOnly: false },
  "buyer.submitTicket": { domain: "buyer", readOnly: false },
  "buyer.myTickets": { domain: "buyer", readOnly: true },

  "admin.login": { domain: "admin", readOnly: false },
  "admin.refreshSession": { domain: "admin", readOnly: false },
  "admin.issueDeviceSession": { domain: "admin", readOnly: false },
  "admin.listDeviceSessions": { domain: "admin", readOnly: true },
  "admin.revokeDeviceSession": { domain: "admin", readOnly: false },
  "admin.overview": { domain: "admin", readOnly: true },
  "admin.shipStarterKit": { domain: "admin", readOnly: false },
  "admin.funnelPassPortfolio": { domain: "admin", readOnly: false },
  "admin.funnelApproveContract": { domain: "admin", readOnly: false },
  "admin.funnelSampleInspect": { domain: "admin", readOnly: false },
  "admin.funnelReleaseWaitCapacity": { domain: "admin", readOnly: false },
  "admin.funnelPassTrialPhotos": { domain: "admin", readOnly: false },
  "admin.arbitratePhotoReview": { domain: "admin", readOnly: false },
  "admin.upsertReviewer": { domain: "admin", readOnly: false },
  "admin.listReviewers": { domain: "admin", readOnly: true },
  "admin.reassignManualHold": { domain: "admin", readOnly: false },
  "admin.releaseManualHold": { domain: "admin", readOnly: false },
  "admin.listTickets": { domain: "admin", readOnly: true },
  "admin.resolveTicket": { domain: "admin", readOnly: false },
  "admin.setConfig": { domain: "admin", readOnly: false },
  "admin.getConfig": { domain: "admin", readOnly: true },
  "admin.getSettingsSnapshot": { domain: "admin", readOnly: true },
  "admin.updateSettings": { domain: "admin", readOnly: false },
  "admin.generateBagStickers": { domain: "admin", readOnly: false },
  "admin.listWeaverUnusedBagStickers": { domain: "admin", readOnly: true },
  "admin.recordBagStickerReplenish": { domain: "admin", readOnly: false },
  "admin.confirmPackageSigned": { domain: "admin", readOnly: false },
  "admin.upsertWeaverProfile": { domain: "admin", readOnly: false },
  "admin.manageWeaverStatus": { domain: "admin", readOnly: false },
  "admin.liveSafeStockPlan": { domain: "admin", readOnly: true },
  "admin.previewDouyinCsv": { domain: "admin", readOnly: true },
  "admin.commitDouyinCsv": { domain: "admin", readOnly: false },
  "admin.holdPackage": { domain: "admin", readOnly: false },
  "admin.setAlertWebhook": { domain: "admin", readOnly: false },
  "admin.releaseCoolingPackage": { domain: "admin", readOnly: false },
  "admin.promoteWeaverPool": { domain: "admin", readOnly: false },
  "admin.syncWeaverDoudianAddress": { domain: "admin", readOnly: false },
  "admin.listDoudianDispatchQueue": { domain: "admin", readOnly: true },
  "admin.getCopilotStateSnapshot": { domain: "admin", readOnly: true },
  "admin.recordAutoReship": { domain: "admin", readOnly: false },
  "admin.recordAutoReshipCancelOnly": { domain: "admin", readOnly: false },
  "admin.recordSyncedDoudianFlags": { domain: "admin", readOnly: false },
  "admin.reconcileDouyinShippingBills": { domain: "admin", readOnly: false },
  "admin.lookupOrderFulfillmentCard": { domain: "admin", readOnly: true },
  "admin.batchLookupOrderFulfillmentCards": { domain: "admin", readOnly: true },
  "admin.reportDoudianAnomalies": { domain: "admin", readOnly: false },
  "admin.importDouyinLogistics": { domain: "admin", readOnly: false },
  "admin.resetCancelledDouyinPickup": { domain: "admin", readOnly: false },
  "admin.checkWeaverAddressDeletePreflight": { domain: "admin", readOnly: true },
  "admin.exportSupplierYarnCsv": { domain: "admin", readOnly: false },
  "admin.redownloadSupplierYarnCsv": { domain: "admin", readOnly: false },
  "admin.exportBankPayoutCsv": { domain: "admin", readOnly: false },
  "admin.redownloadBankPayoutCsv": { domain: "admin", readOnly: false },
  "admin.voidSettlementBatch": { domain: "admin", readOnly: false },
  "admin.confirmBankPayoutPaid": { domain: "admin", readOnly: false },
  "admin.resolveRefund": { domain: "admin", readOnly: false },
  "admin.recordDouyinReturnAtStation": { domain: "admin", readOnly: false },
  "admin.completeReturnStationResale": { domain: "admin", readOnly: false },
  "admin.recordPackageLogisticsLoss": { domain: "admin", readOnly: false },
  "admin.recordCourierClaimRecovery": { domain: "admin", readOnly: false },
  "admin.releaseAftersaleHold": { domain: "admin", readOnly: false },
  "admin.confirmDouyinPickupCancelled": { domain: "admin", readOnly: false },
  "admin.resolveInTransitReturn": { domain: "admin", readOnly: false },
  "admin.confirmPendingAftersaleRefund": { domain: "admin", readOnly: false },
  "admin.updateAftersaleReturnTracking": { domain: "admin", readOnly: false },
  "admin.upsertYarn": { domain: "admin", readOnly: false },
  "admin.upsertPatternModule": { domain: "admin", readOnly: false },
  "admin.upsertPattern": { domain: "admin", readOnly: false },
  "admin.upsertStyle": { domain: "admin", readOnly: false },
  "admin.bindStyleDoudianProduct": { domain: "admin", readOnly: false },
  "admin.upsertProduct": { domain: "admin", readOnly: false },
  "admin.listCatalogStudioAssets": { domain: "admin", readOnly: true },
  "admin.publishUnifiedCatalogItem": { domain: "admin", readOnly: false },
  "admin.listWeavers": { domain: "admin", readOnly: true },
  "admin.toggleStyleEnrollment": { domain: "admin", readOnly: false },
  "admin.getRecruitAdminState": { domain: "admin", readOnly: true },
  "admin.getAnalyticsSummary": { domain: "admin", readOnly: true },
  "admin.systemHealthCheck": { domain: "admin", readOnly: true },
  "admin.workstationHeartbeat": { domain: "admin", readOnly: false },
  "admin.listDeadLetters": { domain: "admin", readOnly: true },
  "admin.resolveDeadLetter": { domain: "admin", readOnly: false },

  "system.health": { domain: "system", readOnly: true },
  "webhook.wxpay": { domain: "webhook", readOnly: false },
  "webhook.kuaidi100": { domain: "webhook", readOnly: false },
  "cron.dispatchTick": { domain: "cron", readOnly: false },
  "cron.fiveMinuteWatchdog": { domain: "cron", readOnly: false },
  "cron.dailySettleAndReconcile": { domain: "cron", readOnly: false },
  "cron.dailyDueAndStockAlert": { domain: "cron", readOnly: false },
  "cron.weeklyGovernance": { domain: "cron", readOnly: false },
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
