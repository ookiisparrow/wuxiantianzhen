import {
  AppError,
  ERROR_CODES,
  type CloudActionInput,
  type SharedCloudActionName,
} from "@wxtz/shared";

export type PayloadFieldKind = "string" | "number" | "boolean" | "object" | "array" | "any";

type ExplicitReqKeys<T> = string extends keyof T ? never : keyof T & string;

export interface ActionPayloadSpec<T extends object = object> {
  readonly fields: Readonly<Record<ExplicitReqKeys<T>, PayloadFieldKind>>;
  readonly allowUnknownKeysReason?: string;
}

type ActionPayloadRegistry = {
  readonly [A in SharedCloudActionName]: ActionPayloadSpec<CloudActionInput<A>>;
};

const EMPTY_SPEC = { fields: {} } as const;
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ADDRESS_FIELDS = {
  addressId: "string",
  contactName: "string",
  contactPhone: "string",
  province: "string",
  city: "string",
  district: "string",
  detail: "string",
  isDefault: "boolean",
} as const;

const TICKET_SUBMIT_FIELDS = {
  type: "string",
  relatedId: "string",
  content: "string",
  photoFileIds: "array",
  voiceFileId: "string",
} as const;

export const ACTION_PAYLOAD_SPECS: ActionPayloadRegistry = {
  "auth.login": { fields: { phoneCode: "string", phone: "string", nickname: "string" } },

  "weaver.funnelStep1": {
    fields: {
      province: "string",
      city: "string",
      ageConfirmed: "boolean",
      quizCorrectCount: "number",
      portfolioPhotoFileIds: "array",
    },
  },
  "weaver.unlockExamSample": EMPTY_SPEC,
  "weaver.submitTrialPhotos": {
    fields: { frontPhotoFileId: "string", sidePhotoFileId: "string" },
  },
  "weaver.scheduleSampleShipment": {
    fields: {
      mode: "string",
      pickupWindow: "string",
      trackingNo: "string",
      addressId: "string",
      contactName: "string",
      contactPhone: "string",
      province: "string",
      city: "string",
      district: "string",
      detail: "string",
    },
  },
  "weaver.signContract": {
    fields: { contractVersion: "string", dailyCapacityMin: "number" },
  },
  "weaver.confirmStarterKitReceived": EMPTY_SPEC,
  "weaver.dashboard": EMPTY_SPEC,
  "weaver.saveBankCard": {
    fields: { realName: "string", bankName: "string", bankCardNo: "string" },
  },
  "weaver.saveAddress": { fields: ADDRESS_FIELDS },
  "weaver.reportTrackingNo": {
    fields: { packageId: "string", trackingNo: "string", carrierCode: "string" },
  },
  "weaver.verifyWaybillByTrackingNo": {
    fields: { trackingNo: "string", carrierCode: "string" },
  },
  "weaver.reportCourierNoShow": {
    fields: { packageId: "string", reason: "string" },
  },
  "weaver.resolveEarlyRefundChoice": {
    fields: { packageId: "string", choice: "string" },
  },
  "weaver.respondOffer": {
    fields: { packageId: "string", decision: "string" },
  },
  "weaver.getHeadPattern": {
    fields: { packageId: "string", skuCode: "string" },
  },
  "weaver.getPatternSignedUrl": {
    fields: { packageId: "string", skuCode: "string" },
  },
  "weaver.releaseOrder": {
    fields: { packageId: "string", reason: "string" },
  },
  "weaver.submitFinishedWork": {
    fields: {
      packageId: "string",
      photoSlots: "object",
      sealedPhotoFileId: "string",
      imageHashes: "array",
      bagStickerCode: "string",
      pickupWindow: "string",
      selfDropoffTrackingNo: "string",
      selfDropoffCarrierCode: "string",
    },
  },
  "weaver.sealAndSubmit": {
    fields: {
      packageId: "string",
      bagStickerCode: "string",
      sealedPhotoFileId: "string",
      pickupWindow: "string",
      selfDropoffTrackingNo: "string",
      selfDropoffCarrierCode: "string",
    },
  },
  "weaver.saveYarnDraft": { fields: { items: "array" } },
  "weaver.submitYarnClaim": { fields: { sendAddrId: "string", items: "array" } },
  "weaver.cancelYarnClaim": { fields: { claimId: "string" } },
  "weaver.confirmYarnReceived": {
    fields: { claimId: "string", confirmPhotoFileId: "string" },
  },
  "weaver.setAcceptingOrders": {
    fields: { acceptingOrders: "boolean", pauseUntil: "number", restDays: "array" },
  },
  "weaver.requestExit": EMPTY_SPEC,
  "weaver.submitTicket": { fields: TICKET_SUBMIT_FIELDS },
  "weaver.myTickets": { fields: { limit: "number" } },

  "reviewer.login": { fields: { username: "string", password: "string" } },
  "reviewer.listPending": { fields: { limit: "number", reviewerToken: "string" } },
  "reviewer.getCard": { fields: { reviewId: "string", reviewerToken: "string" } },
  "reviewer.decide": {
    fields: {
      reviewId: "string",
      verdict: "string",
      partTags: "array",
      dwellMs: "number",
      reviewerToken: "string",
    },
  },
  "reviewer.listHistory": { fields: { limit: "number", reviewerToken: "string" } },

  "buyer.listCatalog": { fields: { includeSellability: "boolean" } },
  "buyer.saveAddress": { fields: ADDRESS_FIELDS },
  "buyer.checkSellability": { fields: { productId: "string", qty: "number" } },
  "buyer.createOrder": {
    fields: {
      productId: "string",
      receiverAddrId: "string",
      qty: "number",
      referrerCreatorId: "string",
      idempotencyKey: "string",
    },
  },
  "buyer.listOrders": { fields: { limit: "number" } },
  "buyer.confirmReceipt": { fields: { packageId: "string", orderId: "string" } },
  "buyer.requestRefund": {
    fields: { orderId: "string", reason: "string", trigger: "string" },
  },
  "buyer.subscribeRestock": { fields: { productId: "string" } },
  "buyer.submitTicket": { fields: TICKET_SUBMIT_FIELDS },
  "buyer.myTickets": { fields: { limit: "number" } },

  "admin.login": {
    fields: {
      passcode: "string",
      operatorId: "string",
      issueRefreshToken: "boolean",
      persistDevice: "boolean",
      replaceExisting: "boolean",
      deviceLabel: "string",
      deviceName: "string",
      deviceType: "string",
    },
  },
  "admin.refreshSession": { fields: { deviceId: "string", refreshToken: "string" } },
  "admin.issueDeviceSession": {
    fields: { deviceLabel: "string", deviceType: "string", replaceExisting: "boolean" },
  },
  "admin.listDeviceSessions": EMPTY_SPEC,
  "admin.revokeDeviceSession": {
    fields: { deviceId: "string", revokeAll: "boolean", keepDeviceId: "string" },
  },
  "admin.overview": EMPTY_SPEC,
  "admin.shipStarterKit": {
    fields: { userId: "string", trackingNo: "string", carrier: "string", costFen: "number" },
  },
  "admin.funnelPassPortfolio": { fields: { userId: "string", examSampleCode: "string" } },
  "admin.funnelApproveContract": {
    fields: {
      userId: "string",
      weaverNo: "string",
      contractVersion: "string",
      dailyCapacityMin: "number",
    },
  },
  "admin.funnelSampleInspect": {
    fields: {
      userId: "string",
      trackingNo: "string",
      passed: "boolean",
      shippingModeConfirmed: "string",
    },
  },
  "admin.funnelReleaseWaitCapacity": { fields: { userId: "string" } },
  "admin.funnelPassTrialPhotos": { fields: { userId: "string" } },
  "admin.arbitratePhotoReview": {
    fields: {
      reviewId: "string",
      approve: "boolean",
      rejectPartTags: "array",
      rejectReason: "string",
    },
  },
  "admin.upsertReviewer": {
    fields: {
      username: "string",
      displayName: "string",
      password: "string",
      status: "string",
      boundUserId: "string",
    },
  },
  "admin.listReviewers": { fields: { limit: "number" } },
  "admin.reassignManualHold": { fields: { packageId: "string", targetWeaverId: "string" } },
  "admin.releaseManualHold": { fields: { packageId: "string", reason: "string" } },
  "admin.listTickets": {
    fields: { status: "string", userId: "string", role: "string", limit: "number" },
  },
  "admin.resolveTicket": {
    fields: { ticketId: "string", reply: "string", nextStatus: "string" },
  },
  "admin.setConfig": { fields: { key: "string", value: "object" } },
  "admin.getConfig": { fields: { key: "string" } },
  "admin.getSettingsSnapshot": EMPTY_SPEC,
  "admin.updateSettings": {
    fields: {
      doudian: "object",
      dispatch: "object",
      yarn: "object",
      settlementPolicy: "object",
      finance: "object",
      payment: "object",
      authMigration: "object",
      warehouse: "object",
      legal: "object",
    },
  },
  "admin.generateBagStickers": {
    fields: { weaverId: "string", batchId: "string", codes: "array", qty: "number" },
  },
  "admin.listWeaverUnusedBagStickers": { fields: { weaverId: "string", limit: "number" } },
  "admin.recordBagStickerReplenish": {
    fields: {
      weaverId: "string",
      mode: "string",
      qty: "number",
      note: "string",
      batchId: "string",
      idempotencyKey: "string",
    },
  },
  "admin.confirmPackageSigned": { fields: { packageId: "string", signedAtMs: "number" } },
  "admin.upsertWeaverProfile": {
    fields: {
      userId: "string",
      phone: "string",
      realName: "string",
      nickname: "string",
      weaverNo: "string",
      regionCode: "string",
      pool: "string",
      doudianShopId: "string",
      doudianAddrSyncState: "string",
      shippingMode: "string",
      acceptingOrders: "boolean",
      dailyCapacityMin: "number",
      creditScore: "number",
      bankName: "string",
      bankCardNo: "string",
      tags: "array",
      sendAddress: "object",
      stockBySku: "object",
    },
  },
  "admin.manageWeaverStatus": {
    fields: {
      userId: "string",
      clearPenaltyPause: "boolean",
      penaltyPauseUntil: "number",
      creditScore: "number",
      acceptingOrders: "boolean",
    },
  },
  "admin.liveSafeStockPlan": {
    fields: { horizonDays: "number", doudianShopId: "string", shareWeights: "object" },
  },
  "admin.previewDouyinCsv": {
    fields: {
      orderRows: "array",
      refundRows: "array",
      confirmZeroRefundsToday: "boolean",
    },
  },
  "admin.commitDouyinCsv": {
    fields: {
      orderRows: "array",
      refundRows: "array",
      confirmZeroRefundsToday: "boolean",
      autoDispatchNow: "boolean",
      skipCoolingOff: "boolean",
      dispatchableAtMs: "number",
      saleMode: "string",
      closedRefundExternalIds: "array",
      closedRefundEntries: "array",
      maxSingleCustomerMin: "number",
      doudianShopId: "string",
      enableEarlyMakeRefundChoice: "boolean",
    },
  },
  "admin.holdPackage": { fields: { packageId: "string", reason: "string" } },
  "admin.setAlertWebhook": { fields: { url: "string", enabled: "boolean" } },
  "admin.releaseCoolingPackage": { fields: { packageId: "string" } },
  "admin.promoteWeaverPool": {
    fields: { userId: "string", pool: "string", doudianShopId: "string", markSynced: "boolean" },
  },
  "admin.syncWeaverDoudianAddress": {
    fields: {
      userId: "string",
      state: "string",
      doudianShopId: "string",
      fallbackCarrierTag: "string",
      markAddressDeleted: "boolean",
    },
  },
  "admin.listDoudianDispatchQueue": {
    fields: { doudianShopId: "string", onlyEligibleNow: "boolean" },
  },
  "admin.getCopilotStateSnapshot": { fields: { doudianShopId: "string" } },
  "admin.recordAutoReship": {
    fields: {
      packageId: "string",
      failedCarrierCode: "string",
      newTrackingNo: "string",
      newCarrierCode: "string",
      courierName: "string",
      courierPhone: "string",
      stationPhone: "string",
    },
  },
  "admin.recordAutoReshipCancelOnly": {
    fields: {
      packageId: "string",
      failedCarrierCode: "string",
      expectedTrackingNo: "string",
      reason: "string",
    },
  },
  "admin.recordSyncedDoudianFlags": { fields: { items: "array" } },
  "admin.reconcileDouyinShippingBills": {
    fields: { bills: "array", tolerateNegativeNet: "boolean" },
  },
  "admin.lookupOrderFulfillmentCard": { fields: { externalOrderId: "string" } },
  "admin.batchLookupOrderFulfillmentCards": { fields: { externalOrderIds: "array" } },
  "admin.reportDoudianAnomalies": { fields: { items: "array" } },
  "admin.importDouyinLogistics": { fields: { rows: "array" } },
  "admin.resetCancelledDouyinPickup": {
    fields: { packageId: "string", trackingNo: "string", reason: "string" },
  },
  "admin.checkWeaverAddressDeletePreflight": {
    fields: {
      userId: "string",
      weaverNo: "string",
      doudianShopId: "string",
      allowDirtyAddressReplace: "boolean",
    },
  },
  "admin.exportSupplierYarnCsv": { fields: { weekKey: "string" } },
  "admin.redownloadSupplierYarnCsv": { fields: { exportBatchId: "string" } },
  "admin.exportBankPayoutCsv": { fields: { excelSafeBankCard: "boolean" } },
  "admin.redownloadBankPayoutCsv": {
    fields: { batchId: "string", excelSafeBankCard: "boolean" },
  },
  "admin.voidSettlementBatch": { fields: { batchId: "string", reason: "string" } },
  "admin.confirmBankPayoutPaid": {
    fields: { batchId: "string", failedWeaverIds: "array", failReasons: "object" },
  },
  "admin.resolveRefund": { fields: { refundId: "string", approve: "boolean" } },
  "admin.recordDouyinReturnAtStation": {
    fields: {
      packageId: "string",
      advanceRatioBp: "number",
      advanceFen: "number",
      reason: "string",
    },
  },
  "admin.completeReturnStationResale": {
    fields: { refundId: "string", resaleOrderId: "string", resalePriceFen: "number" },
  },
  "admin.recordPackageLogisticsLoss": {
    fields: { packageId: "string", buyerRefundFen: "number", reason: "string" },
  },
  "admin.recordCourierClaimRecovery": {
    fields: {
      refundId: "string",
      claimedFen: "number",
      claimRefNo: "string",
      writeOff: "boolean",
    },
  },
  "admin.releaseAftersaleHold": {
    fields: { packageId: "string", reason: "string", resetScheduledWaybill: "boolean" },
  },
  "admin.confirmDouyinPickupCancelled": {
    fields: { packageId: "string", outcome: "string", reason: "string" },
  },
  "admin.resolveInTransitReturn": {
    fields: {
      packageId: "string",
      outcome: "string",
      interceptFeeFen: "number",
      returnTrackingNo: "string",
      advanceRatioBp: "number",
      advanceFen: "number",
      reason: "string",
    },
  },
  "admin.confirmPendingAftersaleRefund": {
    fields: {
      packageId: "string",
      confirmedExternalOrderIds: "array",
      resolvedRealRefundIds: "array",
      reason: "string",
    },
  },
  "admin.updateAftersaleReturnTracking": {
    fields: { packageId: "string", returnTrackingNo: "string", note: "string" },
  },
  "admin.upsertYarn": {
    fields: {
      _id: "string",
      name: "string",
      brand: "string",
      itemType: "string",
      isBase12: "boolean",
      isMaterialPack: "boolean",
      packItems: "array",
      unitWeightG: "number",
      unitCostFen: "number",
      supplierId: "string",
      supplierSkuCode: "string",
      status: "string",
    },
  },
  "admin.upsertPatternModule": {
    fields: {
      _id: "string",
      name: "string",
      category: "string",
      standardMin: "number",
      yarnBom: "array",
      extraAccessoryCostFen: "number",
      steps: "array",
      authorUserId: "string",
      status: "string",
    },
  },
  "admin.upsertPattern": {
    fields: {
      _id: "string",
      skuCode: "string",
      version: "number",
      sourceModuleIds: "array",
      parts: "array",
      colorSlotOverridesByModule: "object",
      authorUserId: "string",
      copyrightDocId: "string",
      status: "string",
    },
  },
  "admin.upsertStyle": {
    fields: {
      _id: "string",
      skuCode: "string",
      name: "string",
      riskClass: "string",
      standardMin: "number",
      patternId: "string",
      yarnBom: "array",
      wasteRateBp: "number",
      extraAccessoryCostFen: "number",
      yarnPoolAccrualFen: "number",
      craftFeeFen: "number",
      weaverShipShareFen: "number",
      ownerType: "string",
      creatorUserId: "string",
      tutorialVideoUrl: "string",
      qcOwner: "string",
      royaltyFen: "number",
      creatorQcFeeFen: "number",
      trafficCommissionBp: "number",
      requiresEnrollment: "boolean",
      enrollmentQuota: "number",
      enrollmentMinOrderCount: "number",
      licenseDocId: "string",
      doudianProductId: "string",
      autoSyncDoudianStock: "boolean",
      isZeroProfitSku: "boolean",
      customCraftBonusFen: "number",
      status: "string",
    },
  },
  "admin.bindStyleDoudianProduct": {
    fields: {
      skuCode: "string",
      doudianProductId: "string",
      autoSyncDoudianStock: "boolean",
    },
  },
  "admin.upsertProduct": {
    fields: {
      _id: "string",
      skuCode: "string",
      saleType: "string",
      title: "string",
      coverFileIds: "array",
      detailFileIds: "array",
      priceFen: "number",
      buyerShipFeeFen: "number",
      etaText: "string",
      sortOrder: "number",
      isOnSale: "boolean",
    },
  },
  "admin.listCatalogStudioAssets": EMPTY_SPEC,
  "admin.publishUnifiedCatalogItem": {
    fields: {
      skuCode: "string",
      name: "string",
      title: "string",
      patternId: "string",
      standardMin: "number",
      yarnBom: "array",
      wasteRateBp: "number",
      extraAccessoryCostFen: "number",
      craftFeeFen: "number",
      yarnPoolAccrualFen: "number",
      weaverShipShareFen: "number",
      platformOverheadFen: "number",
      priceFen: "number",
      buyerShipFeeFen: "number",
      saleType: "string",
      shipMode: "object",
      enableCustomEmbroiderySku: "boolean",
      customEmbroideryExtraFen: "number",
      coverFileIds: "array",
      detailFileIds: "array",
      mainImagePaths: "array",
      detailImagePaths: "array",
      etaText: "string",
      sortOrder: "number",
      isOnSale: "boolean",
      productId: "string",
      templateProductId: "string",
      leafCategoryId: "string",
      publishAction: "string",
      riskClass: "string",
      requiresEnrollment: "boolean",
      doudianProductId: "string",
      autoSyncDoudianStock: "boolean",
      isZeroProfitSku: "boolean",
      customCraftBonusFen: "number",
      isCreatorCollab: "boolean",
      creatorName: "string",
      royaltyFen: "number",
      trafficCommissionBp: "number",
      horizonDays: "number",
      doudianShopId: "string",
    },
  },
  "admin.listWeavers": EMPTY_SPEC,
  "admin.toggleStyleEnrollment": {
    fields: { weaverId: "string", skuCode: "string", certified: "boolean" },
  },
  "admin.getRecruitAdminState": EMPTY_SPEC,
  "admin.getAnalyticsSummary": { fields: { refresh: "boolean" } },
  "admin.systemHealthCheck": EMPTY_SPEC,
  "admin.workstationHeartbeat": {
    fields: {
      shopId: "string",
      phase: "string",
      autopilotEnabled: "boolean",
      running: "boolean",
      riskPaused: "boolean",
      riskPausedAt: "number",
      riskReason: "string",
      criticalHaltReason: "string",
      criticalHaltSinceAt: "number",
      hasAlertWebhook: "boolean",
      pendingHumanConfirmCount: "number",
      pendingHumanConfirmOldestAt: "number",
      alertDeliveryFailed: "boolean",
      alertDeliveryError: "string",
    },
  },
  "admin.listDeadLetters": { fields: { limit: "number" } },
  "admin.resolveDeadLetter": { fields: { id: "string", note: "string" } },

  "system.health": EMPTY_SPEC,
  "webhook.wxpay": {
    fields: {
      headers: "object",
      rawBody: "string",
      orderId: "string",
      wxTransactionId: "string",
    },
  },
  "webhook.kuaidi100": {
    fields: {
      paramRaw: "string",
      param: "string",
      sign: "string",
      packageId: "string",
      thirdOrderId: "string",
      taskId: "string",
      orderId: "string",
      state: "string",
      trackingNo: "string",
      carrierCode: "string",
      courierName: "string",
      courierPhone: "string",
      pickupCode: "string",
      shippingCostFen: "number",
    },
  },
  "cron.dispatchTick": { fields: { maxWaitingPerTick: "number" } },
  "cron.fiveMinuteWatchdog": EMPTY_SPEC,
  "cron.dailySettleAndReconcile": { fields: { forceFullScan: "boolean" } },
  "cron.dailyDueAndStockAlert": EMPTY_SPEC,
  "cron.weeklyGovernance": EMPTY_SPEC,
};

function matchesFieldKind(value: unknown, kind: PayloadFieldKind): boolean {
  switch (kind) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "any":
      return true;
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export function validateCloudActionPayload(
  action: SharedCloudActionName,
  payload: Record<string, unknown>,
): void {
  const spec = ACTION_PAYLOAD_SPECS[action] as ActionPayloadSpec<Record<string, unknown>>;
  const fields = spec.fields as Readonly<Record<string, PayloadFieldKind>>;
  for (const key of Object.keys(payload)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `接口 ${action} 禁止传入非法字段：${key}`);
    }
    if (!Object.hasOwn(fields, key)) {
      if (spec.allowUnknownKeysReason) continue;
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `接口 ${action} 不支持未知参数：${key}`);
    }
    const val = payload[key];
    if (val === undefined || val === null) continue;
    const expected = fields[key]!;
    if (!matchesFieldKind(val, expected)) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `接口 ${action} 参数 ${key} 类型错误，期望 ${expected}`,
      );
    }
  }
}
