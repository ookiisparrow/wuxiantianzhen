import type { CloudActionInput, SharedCloudActionName } from "@wxtz/shared";
import type { ActionPayloadSpec } from "./payloadValidatorTypes.ts";
import { E_AFTERSALE_STAGE, E_FLAG_COLOR, E_SHIP_MODE, EMPTY_SPEC, f, F_ADDR, F_TRACK, LIMIT_SPEC, N, objItem, PKG_REASON_SPEC, REQ_ITEMS, REQ_PKG, S, STR_ITEM, YARN_QTY_ITEM } from "./payloadValidatorSpecsClient.ts";

const REQ_USER = ["userId"] as const;
const REQ_EXT = ["externalOrderId"] as const;
const REQ_WEAVER = ["weaverId"] as const;
const REQ_BATCH = ["batchId"] as const;
const REQ_SKU = ["skuCode"] as const;
const REQ_ORDER_ROWS = ["orderRows"] as const;
const REQ_PKG_OUTCOME = ["packageId", "outcome"] as const;

const USER_ID_SPEC = { ...f("userId"), required: REQ_USER } as const;

const E_DEV_TYPE = ["win11_helper", "chrome_ext"] as const;
const E_POOL = ["live", "mp"] as const;
const E_ADDR_SYNC = ["pending_sync", "synced", "dirty_addr_changed", "cold_evicted", "retired"] as const;
const E_RISK_CLASS = ["core", "trial"] as const;
const E_SALE_TYPE = ["made_to_order", "ready_stock"] as const;
const E_SALE_MODE = ["presale", "spot"] as const;

const F_EXT = "externalOrderId parentExternalOrderId";
const F_COURIER = "courierName courierPhone stationPhone";
const F_CSV = "@orderRows @refundRows ?confirmZeroRefundsToday";
const F_STYLE = "skuCode name riskClass #standardMin patternId @yarnBom #wasteRateBp #extraAccessoryCostFen #yarnPoolAccrualFen #craftFeeFen #weaverShipShareFen #royaltyFen #creatorQcFeeFen #trafficCommissionBp ?requiresEnrollment doudianProductId ?autoSyncDoudianStock ?isZeroProfitSku #customCraftBonusFen";

const YARN_BOM_ITEM = objItem({ ...f("yarnCode #netWeightG slotKey"), required: ["yarnCode", "netWeightG"] });
const PATTERN_STEP_ITEM = objItem({ ...f("#rowNo text #stitchCount note imageFileId videoId"), required: ["rowNo", "text"] });

const ORDER_ROW_ITEM = objItem({
  ...f(`${F_EXT} skuCode #qty #paidFen province city maskedName maskedPhone doudianShopId trackingNo #pickedUpAtMs #signedAtMs @anomalyTypes #shippingCostFen #promisedShipDeadlineAt saleMode #parentTotalSkuCount aftersaleHoldStage @doudianRiskTags buyerNote ${F_COURIER}`, "anomalyTypes doudianRiskTags"),
  required: ["externalOrderId", "skuCode", "qty", "paidFen", "province", "city", "maskedName", "maskedPhone"],
  enums: { saleMode: E_SALE_MODE, aftersaleHoldStage: E_AFTERSALE_STAGE },
});

const REFUND_ROW_ITEM = objItem({
  ...f(`${F_EXT} refundStatus stage returnTrackingNo reason`),
  required: ["externalOrderId", "refundStatus"],
  enums: { refundStatus: ["refunding", "refunded"], stage: E_AFTERSALE_STAGE },
});

const LOGISTICS_ROW_ITEM = objItem({
  ...f(`${F_EXT} ${F_TRACK} ${F_COURIER} #pickedUpAtMs #signedAtMs @anomalyTypes #shippingCostFen`, "anomalyTypes"),
  required: REQ_EXT,
});

const BILL_ROW_ITEM = objItem({ ...f("trackingNo #totalCostFen billKey"), required: ["trackingNo", "totalCostFen"] });
const CLOSED_REFUND_ITEM = objItem({ ...f(F_EXT), required: REQ_EXT });
const SEND_ADDR_SPEC = { ...f(F_ADDR), required: ["province", "city", "detail"] } as const;
const SHIP_MODE_SPEC = { ...f("kind #hours #days"), required: ["kind"], enums: { kind: E_SALE_MODE } } as const;

const SETTINGS_SECTIONS = {
  doudian: { ...f("driver shipPolicy #presaleCoolMin #spotCoolMin"), enums: { driver: ["ego_cdp", "doudian_openapi"], shipPolicy: ["dual", "single", "manual"] } },
  dispatch: f("dispatchStart dispatchEnd #reviewSlaHours #miniappHorizonDays #douyinHorizonDays #cancelFreeHours #stallPingHours #stallReclaimHours #stockClearDays"),
  yarn: f("#skeinRedeemUnitFen #minShipSkeins #shippingFeeFen #shippingFeeInProvFen #shippingFeeCrossProvFen"),
  settlementPolicy: f("#douyinReturnAdvanceBp"),
  finance: f("legalEntityId #monthlyRevenueTaxAlertFen #taxBrakeFen #solePropMonthlyCeilingFen"),
  payment: f("mchId oldMchId newMchId #selfShipReimbFen"),
  authMigration: f("?allowOpenidRebind ?allowUnionidRebind"),
  warehouse: f(`${F_ADDR} fullAddress returnAddr`),
  legal: f("contractVersion contractTitle contractSummary contractBody"),
} as const;

type AdminAction = Extract<SharedCloudActionName, `admin.${string}`>;

export const ADMIN_ACTION_PAYLOAD_SPECS = {
  "admin.login": {
    ...f("passcode operatorId ?issueRefreshToken ?persistDevice ?replaceExisting deviceLabel deviceName deviceType"),
    required: ["passcode"],
    enums: { deviceType: E_DEV_TYPE },
  },
  "admin.refreshSession": { ...f("deviceId refreshToken"), required: ["deviceId", "refreshToken"] },
  "admin.issueDeviceSession": { ...f("deviceLabel deviceType ?replaceExisting"), enums: { deviceType: E_DEV_TYPE } },
  "admin.listDeviceSessions": EMPTY_SPEC,
  "admin.revokeDeviceSession": f("deviceId ?revokeAll keepDeviceId"),
  "admin.overview": EMPTY_SPEC,
  "admin.shipStarterKit": { ...f("userId trackingNo carrier #costFen"), required: ["userId", "trackingNo"] },
  "admin.funnelPassPortfolio": { ...f("userId examSampleCode"), required: REQ_USER },
  "admin.funnelApproveContract": { ...f("userId weaverNo contractVersion #dailyCapacityMin"), required: REQ_USER },
  "admin.funnelSampleInspect": { ...f("userId trackingNo ?passed shippingModeConfirmed"), required: ["userId", "trackingNo", "passed"], enums: { shippingModeConfirmed: E_SHIP_MODE } },
  "admin.funnelReleaseWaitCapacity": USER_ID_SPEC,
  "admin.funnelPassTrialPhotos": USER_ID_SPEC,
  "admin.arbitratePhotoReview": { ...f("reviewId ?approve @rejectPartTags rejectReason", "rejectPartTags"), required: ["reviewId", "approve"] },
  "admin.upsertReviewer": { ...f("username displayName password status boundUserId"), required: ["username", "displayName"], enums: { status: ["active", "disabled"] } },
  "admin.listReviewers": LIMIT_SPEC,
  "admin.reassignManualHold": { ...f("packageId targetWeaverId"), required: REQ_PKG },
  "admin.releaseManualHold": PKG_REASON_SPEC,
  "admin.listTickets": { ...f("status userId role #limit"), enums: { status: ["open", "processing", "resolved"], role: ["buyer", "weaver"] } },
  "admin.resolveTicket": { ...f("ticketId reply nextStatus"), required: ["ticketId", "reply"], enums: { nextStatus: ["processing", "resolved"] } },
  "admin.setConfig": { ...f("key $value"), required: ["key", "value"] },
  "admin.getConfig": { ...f("key"), required: ["key"] },
  "admin.getSettingsSnapshot": EMPTY_SPEC,
  "admin.updateSettings": { ...f("$doudian $dispatch $yarn $settlementPolicy $finance $payment $authMigration $warehouse $legal"), nestedObjects: SETTINGS_SECTIONS },
  "admin.generateBagStickers": { ...f("weaverId batchId @codes #qty", "codes"), required: REQ_WEAVER },
  "admin.listWeaverUnusedBagStickers": { ...f("weaverId #limit"), required: REQ_WEAVER },
  "admin.recordBagStickerReplenish": { ...f("weaverId mode #qty note batchId idempotencyKey"), required: ["weaverId", "mode"], enums: { mode: ["solo", "yarn"] } },
  "admin.confirmPackageSigned": { ...f("packageId #signedAtMs"), required: REQ_PKG },
  "admin.upsertWeaverProfile": {
    ...f("userId phone realName nickname weaverNo regionCode pool doudianShopId doudianAddrSyncState shippingMode ?acceptingOrders #dailyCapacityMin #creditScore bankName bankCardNo @tags $sendAddress $stockBySku", "tags"),
    required: ["phone", "realName", "weaverNo", "sendAddress"],
    enums: { regionCode: ["jzh", "north", "sw_ygc", "nw", "south_central"], pool: E_POOL, doudianAddrSyncState: E_ADDR_SYNC, shippingMode: E_SHIP_MODE },
    nestedObjects: { sendAddress: SEND_ADDR_SPEC },
    mapValues: { stockBySku: "number" },
  },
  "admin.manageWeaverStatus": { ...f("userId ?clearPenaltyPause #penaltyPauseUntil #creditScore ?acceptingOrders"), required: REQ_USER },
  "admin.liveSafeStockPlan": { ...f("#horizonDays doudianShopId $shareWeights"), mapValues: { shareWeights: N } },
  "admin.previewDouyinCsv": { ...f(F_CSV), required: REQ_ORDER_ROWS, arrayItems: { orderRows: ORDER_ROW_ITEM, refundRows: REFUND_ROW_ITEM } },
  "admin.commitDouyinCsv": {
    ...f(`${F_CSV} ?autoDispatchNow ?skipCoolingOff #dispatchableAtMs saleMode @closedRefundExternalIds @closedRefundEntries #maxSingleCustomerMin doudianShopId ?enableEarlyMakeRefundChoice`),
    required: REQ_ORDER_ROWS,
    enums: { saleMode: E_SALE_MODE },
    arrayItems: { orderRows: ORDER_ROW_ITEM, refundRows: REFUND_ROW_ITEM, closedRefundExternalIds: STR_ITEM, closedRefundEntries: CLOSED_REFUND_ITEM },
  },
  "admin.holdPackage": PKG_REASON_SPEC,
  "admin.setAlertWebhook": f("url ?enabled"),
  "admin.releaseCoolingPackage": { ...f("packageId"), required: REQ_PKG },
  "admin.promoteWeaverPool": { ...f("userId pool doudianShopId ?markSynced"), required: ["userId", "pool"], enums: { pool: E_POOL } },
  "admin.syncWeaverDoudianAddress": { ...f("userId state doudianShopId fallbackCarrierTag ?markAddressDeleted"), required: ["userId", "state"], enums: { state: E_ADDR_SYNC } },
  "admin.listDoudianDispatchQueue": f("doudianShopId ?onlyEligibleNow"),
  "admin.getCopilotStateSnapshot": f("doudianShopId"),
  "admin.recordAutoReship": { ...f(`packageId failedCarrierCode newTrackingNo newCarrierCode ${F_COURIER}`), required: ["packageId", "newTrackingNo"] },
  "admin.recordAutoReshipCancelOnly": { ...f("packageId failedCarrierCode expectedTrackingNo reason"), required: REQ_PKG },
  "admin.recordSyncedDoudianFlags": {
    ...f("@items"),
    required: REQ_ITEMS,
    arrayItems: { items: objItem({ ...f("packageId flagColor"), required: ["packageId", "flagColor"], enums: { flagColor: E_FLAG_COLOR } }) },
  },
  "admin.reconcileDouyinShippingBills": { ...f("@bills ?tolerateNegativeNet"), required: ["bills"], arrayItems: { bills: BILL_ROW_ITEM } },
  "admin.lookupOrderFulfillmentCard": { ...f("externalOrderId"), required: REQ_EXT },
  "admin.batchLookupOrderFulfillmentCards": f("@externalOrderIds", "externalOrderIds"),
  "admin.reportDoudianAnomalies": {
    ...f("@items"),
    required: REQ_ITEMS,
    arrayItems: { items: objItem({ ...f(`${F_EXT} ${F_TRACK} @anomalyTypes anomalyDesc`, "anomalyTypes"), required: ["externalOrderId", "anomalyTypes"] }) },
  },
  "admin.importDouyinLogistics": { ...f("@rows"), arrayItems: { rows: LOGISTICS_ROW_ITEM } },
  "admin.resetCancelledDouyinPickup": f("packageId trackingNo reason"),
  "admin.checkWeaverAddressDeletePreflight": f("userId weaverNo doudianShopId ?allowDirtyAddressReplace"),
  "admin.exportSupplierYarnCsv": { ...f("weekKey"), required: ["weekKey"] },
  "admin.redownloadSupplierYarnCsv": { ...f("exportBatchId"), required: ["exportBatchId"] },
  "admin.exportBankPayoutCsv": f("?excelSafeBankCard"),
  "admin.redownloadBankPayoutCsv": { ...f("batchId ?excelSafeBankCard"), required: REQ_BATCH },
  "admin.voidSettlementBatch": { ...f("batchId reason"), required: ["batchId", "reason"] },
  "admin.confirmBankPayoutPaid": { ...f("batchId @failedWeaverIds $failReasons", "failedWeaverIds"), required: REQ_BATCH, mapValues: { failReasons: S } },
  "admin.resolveRefund": { ...f("refundId ?approve"), required: ["refundId", "approve"] },
  "admin.recordDouyinReturnAtStation": { ...f("packageId #advanceRatioBp #advanceFen reason"), required: REQ_PKG },
  "admin.completeReturnStationResale": { ...f("refundId resaleOrderId #resalePriceFen correctFromResaleOrderId reason"), required: ["refundId", "resaleOrderId"] },
  "admin.recordPackageLogisticsLoss": { ...f("packageId #buyerRefundFen reason"), required: REQ_PKG },
  "admin.recordCourierClaimRecovery": { ...f("refundId #claimedFen claimRefNo ?writeOff"), required: ["refundId"] },
  "admin.releaseAftersaleHold": { ...f("packageId reason ?resetScheduledWaybill"), required: REQ_PKG },
  "admin.confirmDouyinPickupCancelled": { ...f("packageId outcome reason"), required: REQ_PKG_OUTCOME, enums: { outcome: ["cancelled", "already_picked_up", "cancel_failed"] } },
  "admin.resolveInTransitReturn": {
    ...f("packageId outcome #interceptFeeFen returnTrackingNo #advanceRatioBp #advanceFen reason"),
    required: REQ_PKG_OUTCOME,
    enums: { outcome: ["return_to_weaver_stock", "return_to_station", "failed_to_signed_return"] },
  },
  "admin.confirmPendingAftersaleRefund": { ...f("packageId @confirmedExternalOrderIds @resolvedRealRefundIds reason", "confirmedExternalOrderIds resolvedRealRefundIds"), required: REQ_PKG },
  "admin.updateAftersaleReturnTracking": { ...f("packageId returnTrackingNo note"), required: ["packageId", "returnTrackingNo"] },
  "admin.upsertYarn": {
    ...f("_id name brand itemType ?isBase12 ?isMaterialPack @packItems #unitWeightG #unitCostFen supplierId supplierSkuCode status"),
    required: ["_id", "name", "itemType", "unitWeightG", "unitCostFen", "supplierSkuCode"],
    enums: { itemType: ["yarn", "accessory_kit", "material_pack"], status: ["active", "out_of_stock", "archived"] },
    arrayItems: { packItems: YARN_QTY_ITEM },
  },
  "admin.upsertPatternModule": {
    ...f("_id name category #standardMin @yarnBom #extraAccessoryCostFen @steps authorUserId status"),
    required: ["_id", "name", "category", "standardMin", "yarnBom", "steps"],
    enums: { category: ["body", "head", "outfit", "accessory", "joint"], status: ["draft", "approved", "archived"] },
    arrayItems: { yarnBom: YARN_BOM_ITEM, steps: PATTERN_STEP_ITEM },
  },
  "admin.upsertPattern": {
    ...f("_id skuCode #version @sourceModuleIds @parts $colorSlotOverridesByModule authorUserId copyrightDocId status"),
    required: REQ_SKU,
    enums: { status: ["draft", "approved"] },
    arrayItems: {
      sourceModuleIds: STR_ITEM,
      parts: objItem({ ...f("partName moduleId @steps"), required: ["partName", "steps"], arrayItems: { steps: PATTERN_STEP_ITEM } }),
    },
    mapValues: { colorSlotOverridesByModule: { kind: "map", valueSpec: S } },
  },
  "admin.upsertStyle": {
    ...f(`${F_STYLE} _id ownerType creatorUserId tutorialVideoUrl qcOwner #enrollmentQuota #enrollmentMinOrderCount licenseDocId status`),
    required: ["name", "standardMin", "patternId", "yarnBom", "yarnPoolAccrualFen", "craftFeeFen"],
    enums: { riskClass: E_RISK_CLASS, ownerType: ["platform", "creator"], qcOwner: ["reviewer_or_admin", "creator_led"], status: ["draft", "active", "archived"] },
    arrayItems: { yarnBom: YARN_BOM_ITEM },
  },
  "admin.bindStyleDoudianProduct": { ...f("skuCode doudianProductId ?autoSyncDoudianStock"), required: REQ_SKU },
  "admin.upsertProduct": {
    ...f("_id skuCode saleType title @coverFileIds @detailFileIds #priceFen #buyerShipFeeFen etaText #sortOrder ?isOnSale", "coverFileIds detailFileIds"),
    required: ["skuCode", "title", "priceFen"],
    enums: { saleType: E_SALE_TYPE },
  },
  "admin.listCatalogStudioAssets": EMPTY_SPEC,
  "admin.publishUnifiedCatalogItem": {
    ...f(`${F_STYLE} title #platformOverheadFen #priceFen #doudianPriceFen #buyerShipFeeFen saleType $shipMode ?enableCustomEmbroiderySku #customEmbroideryExtraFen @coverFileIds @detailFileIds @mainImagePaths @detailImagePaths etaText #sortOrder ?isOnSale productId templateProductId leafCategoryId publishAction ?isCreatorCollab creatorName applicableAge #horizonDays doudianShopId`),
    required: ["skuCode", "title", "patternId", "craftFeeFen", "yarnPoolAccrualFen", "priceFen"],
    enums: { saleType: E_SALE_TYPE, publishAction: ["save_draft", "pause_before_publish", "submit_publish"], riskClass: E_RISK_CLASS },
    nestedObjects: { shipMode: SHIP_MODE_SPEC },
    arrayItems: { yarnBom: YARN_BOM_ITEM, coverFileIds: STR_ITEM, detailFileIds: STR_ITEM, mainImagePaths: STR_ITEM, detailImagePaths: STR_ITEM },
  },
  "admin.listWeavers": EMPTY_SPEC,
  "admin.toggleStyleEnrollment": { ...f("weaverId skuCode ?certified"), required: ["weaverId", "skuCode", "certified"] },
  "admin.getRecruitAdminState": EMPTY_SPEC,
  "admin.getAnalyticsSummary": f("?refresh"),
  "admin.systemHealthCheck": EMPTY_SPEC,
  "admin.workstationHeartbeat": f("shopId phase ?autopilotEnabled ?running ?riskPaused #riskPausedAt riskReason criticalHaltReason #criticalHaltSinceAt ?hasAlertWebhook #pendingHumanConfirmCount #pendingHumanConfirmOldestAt ?alertDeliveryFailed alertDeliveryError"),
  "admin.listDeadLetters": LIMIT_SPEC,
  "admin.resolveDeadLetter": { ...f("id note"), required: ["id"] },
} as const satisfies { readonly [A in AdminAction]: ActionPayloadSpec<CloudActionInput<A>> };
