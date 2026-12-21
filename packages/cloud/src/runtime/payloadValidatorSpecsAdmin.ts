import type { CloudActionInput, SharedCloudActionName } from "@wxtz/shared";
import type { ActionPayloadSpec } from "./payloadValidatorTypes.ts";
import { E_AFTERSALE_STAGE, E_FLAG_COLOR, E_SHIP_MODE, EMPTY_SPEC, STR_ITEM, YARN_QTY_ITEM } from "./payloadValidatorSpecsClient.ts";

const E_DEV_TYPE = ["win11_helper", "chrome_ext"] as const;
const E_POOL = ["live", "mp"] as const;
const E_ADDR_SYNC = ["pending_sync", "synced", "dirty_addr_changed", "cold_evicted", "retired"] as const;
const E_RISK_CLASS = ["core", "trial"] as const;
const E_SALE_TYPE = ["made_to_order", "ready_stock"] as const;
const E_SALE_MODE = ["presale", "spot"] as const;

const YARN_BOM_ITEM = {
  kind: "object",
  objectSpec: { fields: { yarnCode: "string", netWeightG: "number", slotKey: "string" }, required: ["yarnCode", "netWeightG"] },
} as const;

const PATTERN_STEP_ITEM = {
  kind: "object",
  objectSpec: { fields: { rowNo: "number", text: "string", stitchCount: "number", note: "string", imageFileId: "string", videoId: "string" }, required: ["rowNo", "text"] },
} as const;

const ORDER_ROW_ITEM = {
  kind: "object",
  objectSpec: {
    fields: {
      externalOrderId: "string", parentExternalOrderId: "string", skuCode: "string", qty: "number", paidFen: "number",
      province: "string", city: "string", maskedName: "string", maskedPhone: "string", doudianShopId: "string",
      trackingNo: "string", pickedUpAtMs: "number", signedAtMs: "number", anomalyTypes: "array", shippingCostFen: "number",
      promisedShipDeadlineAt: "number", saleMode: "string", parentTotalSkuCount: "number", aftersaleHoldStage: "string",
      doudianRiskTags: "array", buyerNote: "string", courierName: "string", courierPhone: "string", stationPhone: "string",
    },
    required: ["externalOrderId", "skuCode", "qty", "paidFen", "province", "city", "maskedName", "maskedPhone"],
    enums: { saleMode: E_SALE_MODE, aftersaleHoldStage: E_AFTERSALE_STAGE },
    arrayItems: { anomalyTypes: STR_ITEM, doudianRiskTags: STR_ITEM },
  },
} as const;

const REFUND_ROW_ITEM = {
  kind: "object",
  objectSpec: {
    fields: { externalOrderId: "string", parentExternalOrderId: "string", refundStatus: "string", stage: "string", returnTrackingNo: "string", reason: "string" },
    required: ["externalOrderId", "refundStatus"],
    enums: { refundStatus: ["refunding", "refunded"], stage: E_AFTERSALE_STAGE },
  },
} as const;

const LOGISTICS_ROW_ITEM = {
  kind: "object",
  objectSpec: {
    fields: { externalOrderId: "string", parentExternalOrderId: "string", trackingNo: "string", carrierCode: "string", courierName: "string", courierPhone: "string", stationPhone: "string", pickedUpAtMs: "number", signedAtMs: "number", anomalyTypes: "array", shippingCostFen: "number" },
    required: ["externalOrderId"],
    arrayItems: { anomalyTypes: STR_ITEM },
  },
} as const;

const BILL_ROW_ITEM = {
  kind: "object",
  objectSpec: { fields: { trackingNo: "string", totalCostFen: "number", billKey: "string" }, required: ["trackingNo", "totalCostFen"] },
} as const;

const CLOSED_REFUND_ITEM = {
  kind: "object",
  objectSpec: { fields: { externalOrderId: "string", parentExternalOrderId: "string" }, required: ["externalOrderId"] },
} as const;

const SEND_ADDR_SPEC = {
  fields: { contactName: "string", contactPhone: "string", province: "string", city: "string", district: "string", detail: "string" },
  required: ["province", "city", "detail"],
} as const;

const SHIP_MODE_SPEC = {
  fields: { kind: "string", hours: "number", days: "number" },
  required: ["kind"],
  enums: { kind: E_SALE_MODE },
} as const;

const SETTINGS_SECTIONS = {
  doudian: {
    fields: { driver: "string", shipPolicy: "string", presaleCoolMin: "number", spotCoolMin: "number" },
    enums: { driver: ["ego_cdp", "doudian_openapi"], shipPolicy: ["dual", "single", "manual"] },
  },
  dispatch: {
    fields: { dispatchStart: "string", dispatchEnd: "string", reviewSlaHours: "number", miniappHorizonDays: "number", douyinHorizonDays: "number", cancelFreeHours: "number", stallPingHours: "number", stallReclaimHours: "number", stockClearDays: "number" },
  },
  yarn: {
    fields: { skeinRedeemUnitFen: "number", minShipSkeins: "number", shippingFeeFen: "number", shippingFeeInProvFen: "number", shippingFeeCrossProvFen: "number" },
  },
  settlementPolicy: { fields: { douyinReturnAdvanceBp: "number" } },
  finance: { fields: { legalEntityId: "string", monthlyRevenueTaxAlertFen: "number", taxBrakeFen: "number", solePropMonthlyCeilingFen: "number" } },
  payment: { fields: { mchId: "string", oldMchId: "string", newMchId: "string", selfShipReimbFen: "number" } },
  authMigration: { fields: { allowOpenidRebind: "boolean", allowUnionidRebind: "boolean" } },
  warehouse: { fields: { contactName: "string", contactPhone: "string", province: "string", city: "string", district: "string", detail: "string", fullAddress: "string", returnAddr: "string" } },
  legal: { fields: { contractVersion: "string", contractTitle: "string", contractSummary: "string", contractBody: "string" } },
} as const;

type AdminAction = Extract<SharedCloudActionName, `admin.${string}`>;

export const ADMIN_ACTION_PAYLOAD_SPECS = {
  "admin.login": {
    fields: { passcode: "string", operatorId: "string", issueRefreshToken: "boolean", persistDevice: "boolean", replaceExisting: "boolean", deviceLabel: "string", deviceName: "string", deviceType: "string" },
    required: ["passcode"],
    enums: { deviceType: E_DEV_TYPE },
  },
  "admin.refreshSession": { fields: { deviceId: "string", refreshToken: "string" }, required: ["deviceId", "refreshToken"] },
  "admin.issueDeviceSession": { fields: { deviceLabel: "string", deviceType: "string", replaceExisting: "boolean" }, enums: { deviceType: E_DEV_TYPE } },
  "admin.listDeviceSessions": EMPTY_SPEC,
  "admin.revokeDeviceSession": { fields: { deviceId: "string", revokeAll: "boolean", keepDeviceId: "string" } },
  "admin.overview": EMPTY_SPEC,
  "admin.shipStarterKit": { fields: { userId: "string", trackingNo: "string", carrier: "string", costFen: "number" }, required: ["userId", "trackingNo"] },
  "admin.funnelPassPortfolio": { fields: { userId: "string", examSampleCode: "string" }, required: ["userId"] },
  "admin.funnelApproveContract": { fields: { userId: "string", weaverNo: "string", contractVersion: "string", dailyCapacityMin: "number" }, required: ["userId"] },
  "admin.funnelSampleInspect": {
    fields: { userId: "string", trackingNo: "string", passed: "boolean", shippingModeConfirmed: "string" },
    required: ["userId", "trackingNo", "passed"],
    enums: { shippingModeConfirmed: E_SHIP_MODE },
  },
  "admin.funnelReleaseWaitCapacity": { fields: { userId: "string" }, required: ["userId"] },
  "admin.funnelPassTrialPhotos": { fields: { userId: "string" }, required: ["userId"] },
  "admin.arbitratePhotoReview": {
    fields: { reviewId: "string", approve: "boolean", rejectPartTags: "array", rejectReason: "string" },
    required: ["reviewId", "approve"],
    arrayItems: { rejectPartTags: STR_ITEM },
  },
  "admin.upsertReviewer": {
    fields: { username: "string", displayName: "string", password: "string", status: "string", boundUserId: "string" },
    required: ["username", "displayName"],
    enums: { status: ["active", "disabled"] },
  },
  "admin.listReviewers": { fields: { limit: "number" } },
  "admin.reassignManualHold": { fields: { packageId: "string", targetWeaverId: "string" }, required: ["packageId"] },
  "admin.releaseManualHold": { fields: { packageId: "string", reason: "string" }, required: ["packageId"] },
  "admin.listTickets": {
    fields: { status: "string", userId: "string", role: "string", limit: "number" },
    enums: { status: ["open", "processing", "resolved"], role: ["buyer", "weaver"] },
  },
  "admin.resolveTicket": {
    fields: { ticketId: "string", reply: "string", nextStatus: "string" },
    required: ["ticketId", "reply"],
    enums: { nextStatus: ["processing", "resolved"] },
  },
  "admin.setConfig": { fields: { key: "string", value: "object" }, required: ["key", "value"] },
  "admin.getConfig": { fields: { key: "string" }, required: ["key"] },
  "admin.getSettingsSnapshot": EMPTY_SPEC,
  "admin.updateSettings": {
    fields: { doudian: "object", dispatch: "object", yarn: "object", settlementPolicy: "object", finance: "object", payment: "object", authMigration: "object", warehouse: "object", legal: "object" },
    nestedObjects: SETTINGS_SECTIONS,
  },
  "admin.generateBagStickers": {
    fields: { weaverId: "string", batchId: "string", codes: "array", qty: "number" },
    required: ["weaverId"],
    arrayItems: { codes: STR_ITEM },
  },
  "admin.listWeaverUnusedBagStickers": { fields: { weaverId: "string", limit: "number" }, required: ["weaverId"] },
  "admin.recordBagStickerReplenish": {
    fields: { weaverId: "string", mode: "string", qty: "number", note: "string", batchId: "string", idempotencyKey: "string" },
    required: ["weaverId", "mode"],
    enums: { mode: ["solo", "yarn"] },
  },
  "admin.confirmPackageSigned": { fields: { packageId: "string", signedAtMs: "number" }, required: ["packageId"] },
  "admin.upsertWeaverProfile": {
    fields: { userId: "string", phone: "string", realName: "string", nickname: "string", weaverNo: "string", regionCode: "string", pool: "string", doudianShopId: "string", doudianAddrSyncState: "string", shippingMode: "string", acceptingOrders: "boolean", dailyCapacityMin: "number", creditScore: "number", bankName: "string", bankCardNo: "string", tags: "array", sendAddress: "object", stockBySku: "object" },
    required: ["phone", "realName", "weaverNo", "sendAddress"],
    enums: { regionCode: ["jzh", "north", "sw_ygc", "nw", "south_central"], pool: E_POOL, doudianAddrSyncState: E_ADDR_SYNC, shippingMode: E_SHIP_MODE },
    nestedObjects: { sendAddress: SEND_ADDR_SPEC },
    arrayItems: { tags: STR_ITEM },
    mapValues: { stockBySku: "number" },
  },
  "admin.manageWeaverStatus": {
    fields: { userId: "string", clearPenaltyPause: "boolean", penaltyPauseUntil: "number", creditScore: "number", acceptingOrders: "boolean" },
    required: ["userId"],
  },
  "admin.liveSafeStockPlan": { fields: { horizonDays: "number", doudianShopId: "string", shareWeights: "object" }, mapValues: { shareWeights: "number" } },
  "admin.previewDouyinCsv": {
    fields: { orderRows: "array", refundRows: "array", confirmZeroRefundsToday: "boolean" },
    required: ["orderRows"],
    arrayItems: { orderRows: ORDER_ROW_ITEM, refundRows: REFUND_ROW_ITEM },
  },
  "admin.commitDouyinCsv": {
    fields: { orderRows: "array", refundRows: "array", confirmZeroRefundsToday: "boolean", autoDispatchNow: "boolean", skipCoolingOff: "boolean", dispatchableAtMs: "number", saleMode: "string", closedRefundExternalIds: "array", closedRefundEntries: "array", maxSingleCustomerMin: "number", doudianShopId: "string", enableEarlyMakeRefundChoice: "boolean" },
    required: ["orderRows"],
    enums: { saleMode: E_SALE_MODE },
    arrayItems: { orderRows: ORDER_ROW_ITEM, refundRows: REFUND_ROW_ITEM, closedRefundExternalIds: STR_ITEM, closedRefundEntries: CLOSED_REFUND_ITEM },
  },
  "admin.holdPackage": { fields: { packageId: "string", reason: "string" }, required: ["packageId"] },
  "admin.setAlertWebhook": { fields: { url: "string", enabled: "boolean" } },
  "admin.releaseCoolingPackage": { fields: { packageId: "string" }, required: ["packageId"] },
  "admin.promoteWeaverPool": {
    fields: { userId: "string", pool: "string", doudianShopId: "string", markSynced: "boolean" },
    required: ["userId", "pool"],
    enums: { pool: E_POOL },
  },
  "admin.syncWeaverDoudianAddress": {
    fields: { userId: "string", state: "string", doudianShopId: "string", fallbackCarrierTag: "string", markAddressDeleted: "boolean" },
    required: ["userId", "state"],
    enums: { state: E_ADDR_SYNC },
  },
  "admin.listDoudianDispatchQueue": { fields: { doudianShopId: "string", onlyEligibleNow: "boolean" } },
  "admin.getCopilotStateSnapshot": { fields: { doudianShopId: "string" } },
  "admin.recordAutoReship": {
    fields: { packageId: "string", failedCarrierCode: "string", newTrackingNo: "string", newCarrierCode: "string", courierName: "string", courierPhone: "string", stationPhone: "string" },
    required: ["packageId", "newTrackingNo"],
  },
  "admin.recordAutoReshipCancelOnly": {
    fields: { packageId: "string", failedCarrierCode: "string", expectedTrackingNo: "string", reason: "string" },
    required: ["packageId"],
  },
  "admin.recordSyncedDoudianFlags": {
    fields: { items: "array" },
    required: ["items"],
    arrayItems: { items: { kind: "object", objectSpec: { fields: { packageId: "string", flagColor: "string" }, required: ["packageId", "flagColor"], enums: { flagColor: E_FLAG_COLOR } } } },
  },
  "admin.reconcileDouyinShippingBills": {
    fields: { bills: "array", tolerateNegativeNet: "boolean" },
    required: ["bills"],
    arrayItems: { bills: BILL_ROW_ITEM },
  },
  "admin.lookupOrderFulfillmentCard": { fields: { externalOrderId: "string" }, required: ["externalOrderId"] },
  "admin.batchLookupOrderFulfillmentCards": { fields: { externalOrderIds: "array" }, arrayItems: { externalOrderIds: STR_ITEM } },
  "admin.reportDoudianAnomalies": {
    fields: { items: "array" },
    required: ["items"],
    arrayItems: {
      items: {
        kind: "object",
        objectSpec: {
          fields: { externalOrderId: "string", parentExternalOrderId: "string", trackingNo: "string", carrierCode: "string", anomalyTypes: "array", anomalyDesc: "string" },
          required: ["externalOrderId", "anomalyTypes"],
          arrayItems: { anomalyTypes: STR_ITEM },
        },
      },
    },
  },
  "admin.importDouyinLogistics": { fields: { rows: "array" }, arrayItems: { rows: LOGISTICS_ROW_ITEM } },
  "admin.resetCancelledDouyinPickup": { fields: { packageId: "string", trackingNo: "string", reason: "string" } },
  "admin.checkWeaverAddressDeletePreflight": { fields: { userId: "string", weaverNo: "string", doudianShopId: "string", allowDirtyAddressReplace: "boolean" } },
  "admin.exportSupplierYarnCsv": { fields: { weekKey: "string" }, required: ["weekKey"] },
  "admin.redownloadSupplierYarnCsv": { fields: { exportBatchId: "string" }, required: ["exportBatchId"] },
  "admin.exportBankPayoutCsv": { fields: { excelSafeBankCard: "boolean" } },
  "admin.redownloadBankPayoutCsv": { fields: { batchId: "string", excelSafeBankCard: "boolean" }, required: ["batchId"] },
  "admin.voidSettlementBatch": { fields: { batchId: "string", reason: "string" }, required: ["batchId", "reason"] },
  "admin.confirmBankPayoutPaid": {
    fields: { batchId: "string", failedWeaverIds: "array", failReasons: "object" },
    required: ["batchId"],
    arrayItems: { failedWeaverIds: STR_ITEM },
    mapValues: { failReasons: "string" },
  },
  "admin.resolveRefund": { fields: { refundId: "string", approve: "boolean" }, required: ["refundId", "approve"] },
  "admin.recordDouyinReturnAtStation": { fields: { packageId: "string", advanceRatioBp: "number", advanceFen: "number", reason: "string" }, required: ["packageId"] },
  "admin.completeReturnStationResale": { fields: { refundId: "string", resaleOrderId: "string", resalePriceFen: "number" }, required: ["refundId", "resaleOrderId"] },
  "admin.recordPackageLogisticsLoss": { fields: { packageId: "string", buyerRefundFen: "number", reason: "string" }, required: ["packageId"] },
  "admin.recordCourierClaimRecovery": { fields: { refundId: "string", claimedFen: "number", claimRefNo: "string", writeOff: "boolean" }, required: ["refundId"] },
  "admin.releaseAftersaleHold": { fields: { packageId: "string", reason: "string", resetScheduledWaybill: "boolean" }, required: ["packageId"] },
  "admin.confirmDouyinPickupCancelled": {
    fields: { packageId: "string", outcome: "string", reason: "string" },
    required: ["packageId", "outcome"],
    enums: { outcome: ["cancelled", "already_picked_up", "cancel_failed"] },
  },
  "admin.resolveInTransitReturn": {
    fields: { packageId: "string", outcome: "string", interceptFeeFen: "number", returnTrackingNo: "string", advanceRatioBp: "number", advanceFen: "number", reason: "string" },
    required: ["packageId", "outcome"],
    enums: { outcome: ["return_to_weaver_stock", "return_to_station", "failed_to_signed_return"] },
  },
  "admin.confirmPendingAftersaleRefund": {
    fields: { packageId: "string", confirmedExternalOrderIds: "array", resolvedRealRefundIds: "array", reason: "string" },
    required: ["packageId"],
    arrayItems: { confirmedExternalOrderIds: STR_ITEM, resolvedRealRefundIds: STR_ITEM },
  },
  "admin.updateAftersaleReturnTracking": { fields: { packageId: "string", returnTrackingNo: "string", note: "string" }, required: ["packageId", "returnTrackingNo"] },
  "admin.upsertYarn": {
    fields: { _id: "string", name: "string", brand: "string", itemType: "string", isBase12: "boolean", isMaterialPack: "boolean", packItems: "array", unitWeightG: "number", unitCostFen: "number", supplierId: "string", supplierSkuCode: "string", status: "string" },
    required: ["_id", "name", "itemType", "unitWeightG", "unitCostFen", "supplierSkuCode"],
    enums: { itemType: ["yarn", "accessory_kit", "material_pack"], status: ["active", "out_of_stock", "archived"] },
    arrayItems: { packItems: YARN_QTY_ITEM },
  },
  "admin.upsertPatternModule": {
    fields: { _id: "string", name: "string", category: "string", standardMin: "number", yarnBom: "array", extraAccessoryCostFen: "number", steps: "array", authorUserId: "string", status: "string" },
    required: ["_id", "name", "category", "standardMin", "yarnBom", "steps"],
    enums: { category: ["body", "head", "outfit", "accessory", "joint"], status: ["draft", "approved", "archived"] },
    arrayItems: { yarnBom: YARN_BOM_ITEM, steps: PATTERN_STEP_ITEM },
  },
  "admin.upsertPattern": {
    fields: { _id: "string", skuCode: "string", version: "number", sourceModuleIds: "array", parts: "array", colorSlotOverridesByModule: "object", authorUserId: "string", copyrightDocId: "string", status: "string" },
    required: ["skuCode"],
    enums: { status: ["draft", "approved"] },
    arrayItems: {
      sourceModuleIds: STR_ITEM,
      parts: { kind: "object", objectSpec: { fields: { partName: "string", moduleId: "string", steps: "array" }, required: ["partName", "steps"], arrayItems: { steps: PATTERN_STEP_ITEM } } },
    },
    mapValues: { colorSlotOverridesByModule: { kind: "map", valueSpec: "string" } },
  },
  "admin.upsertStyle": {
    fields: { _id: "string", skuCode: "string", name: "string", riskClass: "string", standardMin: "number", patternId: "string", yarnBom: "array", wasteRateBp: "number", extraAccessoryCostFen: "number", yarnPoolAccrualFen: "number", craftFeeFen: "number", weaverShipShareFen: "number", ownerType: "string", creatorUserId: "string", tutorialVideoUrl: "string", qcOwner: "string", royaltyFen: "number", creatorQcFeeFen: "number", trafficCommissionBp: "number", requiresEnrollment: "boolean", enrollmentQuota: "number", enrollmentMinOrderCount: "number", licenseDocId: "string", doudianProductId: "string", autoSyncDoudianStock: "boolean", isZeroProfitSku: "boolean", customCraftBonusFen: "number", status: "string" },
    required: ["name", "standardMin", "patternId", "yarnBom", "yarnPoolAccrualFen", "craftFeeFen"],
    enums: { riskClass: E_RISK_CLASS, ownerType: ["platform", "creator"], qcOwner: ["reviewer_or_admin", "creator_led"], status: ["draft", "active", "archived"] },
    arrayItems: { yarnBom: YARN_BOM_ITEM },
  },
  "admin.bindStyleDoudianProduct": { fields: { skuCode: "string", doudianProductId: "string", autoSyncDoudianStock: "boolean" }, required: ["skuCode"] },
  "admin.upsertProduct": {
    fields: { _id: "string", skuCode: "string", saleType: "string", title: "string", coverFileIds: "array", detailFileIds: "array", priceFen: "number", buyerShipFeeFen: "number", etaText: "string", sortOrder: "number", isOnSale: "boolean" },
    required: ["skuCode", "title", "priceFen"],
    enums: { saleType: E_SALE_TYPE },
    arrayItems: { coverFileIds: STR_ITEM, detailFileIds: STR_ITEM },
  },
  "admin.listCatalogStudioAssets": EMPTY_SPEC,
  "admin.publishUnifiedCatalogItem": {
    fields: { skuCode: "string", name: "string", title: "string", patternId: "string", standardMin: "number", yarnBom: "array", wasteRateBp: "number", extraAccessoryCostFen: "number", craftFeeFen: "number", yarnPoolAccrualFen: "number", weaverShipShareFen: "number", platformOverheadFen: "number", priceFen: "number", doudianPriceFen: "number", buyerShipFeeFen: "number", saleType: "string", shipMode: "object", enableCustomEmbroiderySku: "boolean", customEmbroideryExtraFen: "number", coverFileIds: "array", detailFileIds: "array", mainImagePaths: "array", detailImagePaths: "array", etaText: "string", sortOrder: "number", isOnSale: "boolean", productId: "string", templateProductId: "string", leafCategoryId: "string", publishAction: "string", riskClass: "string", requiresEnrollment: "boolean", doudianProductId: "string", autoSyncDoudianStock: "boolean", isZeroProfitSku: "boolean", customCraftBonusFen: "number", isCreatorCollab: "boolean", creatorName: "string", royaltyFen: "number", creatorQcFeeFen: "number", trafficCommissionBp: "number", applicableAge: "string", horizonDays: "number", doudianShopId: "string" },
    required: ["skuCode", "title", "patternId", "craftFeeFen", "yarnPoolAccrualFen", "priceFen"],
    enums: { saleType: E_SALE_TYPE, publishAction: ["save_draft", "pause_before_publish", "submit_publish"], riskClass: E_RISK_CLASS },
    nestedObjects: { shipMode: SHIP_MODE_SPEC },
    arrayItems: { yarnBom: YARN_BOM_ITEM, coverFileIds: STR_ITEM, detailFileIds: STR_ITEM, mainImagePaths: STR_ITEM, detailImagePaths: STR_ITEM },
  },
  "admin.listWeavers": EMPTY_SPEC,
  "admin.toggleStyleEnrollment": { fields: { weaverId: "string", skuCode: "string", certified: "boolean" }, required: ["weaverId", "skuCode", "certified"] },
  "admin.getRecruitAdminState": EMPTY_SPEC,
  "admin.getAnalyticsSummary": { fields: { refresh: "boolean" } },
  "admin.systemHealthCheck": EMPTY_SPEC,
  "admin.workstationHeartbeat": {
    fields: { shopId: "string", phase: "string", autopilotEnabled: "boolean", running: "boolean", riskPaused: "boolean", riskPausedAt: "number", riskReason: "string", criticalHaltReason: "string", criticalHaltSinceAt: "number", hasAlertWebhook: "boolean", pendingHumanConfirmCount: "number", pendingHumanConfirmOldestAt: "number", alertDeliveryFailed: "boolean", alertDeliveryError: "string" },
  },
  "admin.listDeadLetters": { fields: { limit: "number" } },
  "admin.resolveDeadLetter": { fields: { id: "string", note: "string" }, required: ["id"] },
} as const satisfies { readonly [A in AdminAction]: ActionPayloadSpec<CloudActionInput<A>> };
