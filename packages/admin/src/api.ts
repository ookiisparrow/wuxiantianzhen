/**
 * Strongly-typed Admin Web Console client targeting CloudBase HTTP Access Service (`wxtz-api`)
 * with short-lived HMAC-SHA256 JWT (`Authorization` / `adminToken`, docs/07 §2.3).
 */
export interface AdminClientOptions {
  endpointUrl: string;
  getToken: () => string | undefined;
  fetchImpl?: typeof fetch;
}

export interface SafeStockEntry {
  readyStock: number;
  craftCapacity: number;
  totalSafeQty: number;
}

export function createAdminApiClient(opts: AdminClientOptions) {
  const fetcher = opts.fetchImpl ?? fetch;

  async function invoke<T = any>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
    const adminToken = opts.getToken();
    const res = await fetcher(opts.endpointUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify({
        action,
        adminToken,
        payload,
      }),
    });
    let body: { ok?: boolean; data?: T; code?: string; message?: string };
    if (typeof res.text === "function") {
      const raw = await res.text();
      try {
        body = raw ? (JSON.parse(raw) as { ok?: boolean; data?: T; code?: string; message?: string }) : {};
      } catch {
        throw new Error(`[HTTP_${res.status ?? "ERROR"}] 后台返回非 JSON 响应：${raw.slice(0, 160)}`);
      }
    } else {
      body = (await res.json()) as { ok?: boolean; data?: T; code?: string; message?: string };
    }
    if (res.ok === false && !body?.code) {
      throw new Error(`[HTTP_${res.status}] ${body?.message ?? "后台请求失败"}`);
    }
    if (!body.ok) {
      throw new Error(`[${body.code ?? "ERROR"}] ${body.message ?? "后台请求失败"}`);
    }
    return body.data as T;
  }

  return {
    invoke,
    login: (passcode: string, operatorId?: string) =>
      invoke<{ token: string; expiresAt: number; sub: string }>("admin.login", {
        passcode,
        ...(operatorId ? { operatorId } : {}),
      }),
    getOverview: () => invoke("admin.overview"),
    getLiveSafeStockPlan: (params: { horizonDays?: number; shareWeights?: Record<string, number> }) =>
      invoke<Record<string, SafeStockEntry>>("admin.liveSafeStockPlan", params),
    previewDouyinCsv: (params: {
      orderRows: unknown[];
      refundRows?: unknown[];
      confirmZeroRefundsToday?: boolean;
    }) => invoke("admin.previewDouyinCsv", params),
    commitDouyinCsv: (params: {
      orderRows: unknown[];
      refundRows?: unknown[];
      confirmZeroRefundsToday?: boolean;
      doudianShopId?: string;
      dispatchableAtMs?: number;
    }) => invoke("admin.commitDouyinCsv", params),
    arbitratePhotoReview: (params: { reviewId: string; approve: boolean }) =>
      invoke("admin.arbitratePhotoReview", params),
    upsertReviewer: (params: {
      username: string;
      displayName: string;
      password?: string;
      status?: "active" | "disabled";
      boundUserId?: string;
    }) => invoke("admin.upsertReviewer", params),
    listReviewers: () => invoke("admin.listReviewers"),
    funnelPassPortfolio: (params: { userId: string; examSampleCode?: string }) =>
      invoke("admin.funnelPassPortfolio", params),
    funnelPassTrialPhotos: (params: { userId: string }) =>
      invoke("admin.funnelPassTrialPhotos", params),
    funnelSampleInspect: (params: {
      userId: string;
      trackingNo: string;
      passed: boolean;
      shippingModeConfirmed?: "auto_pickup" | "self_dropoff" | "pickup";
    }) => invoke("admin.funnelSampleInspect", params),
    funnelReleaseWaitCapacity: (params: { userId: string }) =>
      invoke("admin.funnelReleaseWaitCapacity", params),
    funnelApproveContract: (params: {
      userId: string;
      weaverNo?: string;
      contractVersion?: string;
      dailyCapacityMin?: number;
    }) => invoke("admin.funnelApproveContract", params),
    shipStarterKit: (params: { userId: string; trackingNo: string; carrier?: string; costFen?: number }) =>
      invoke("admin.shipStarterKit", params),
    resolveRefund: (params: { refundId: string; approve: boolean }) =>
      invoke("admin.resolveRefund", params),
    recordDouyinReturnAtStation: (params: {
      packageId: string;
      advanceRatioBp?: number;
      advanceFen?: number;
      reason?: string;
    }) => invoke("admin.recordDouyinReturnAtStation", params),
    completeReturnStationResale: (params: {
      refundId: string;
      resaleOrderId: string;
      resalePriceFen?: number;
    }) => invoke("admin.completeReturnStationResale", params),
    recordPackageLogisticsLoss: (params: { packageId: string; buyerRefundFen?: number; reason?: string }) =>
      invoke("admin.recordPackageLogisticsLoss", params),
    recordCourierClaimRecovery: (params: {
      refundId: string;
      claimedFen?: number;
      claimRefNo?: string;
      writeOff?: boolean;
    }) => invoke("admin.recordCourierClaimRecovery", params),
    promoteWeaverPool: (params: { userId: string; pool: "mp" | "live"; doudianShopId?: string }) =>
      invoke("admin.promoteWeaverPool", params),
    syncWeaverDoudianAddress: (params: {
      userId: string;
      state: "pending_sync" | "synced" | "dirty_addr_changed" | "cold_evicted" | "retired";
      doudianShopId?: string;
      fallbackCarrierTag?: string;
    }) => invoke("admin.syncWeaverDoudianAddress", params),
    listDoudianDispatchQueue: (params: { doudianShopId?: string } = {}) =>
      invoke("admin.listDoudianDispatchQueue", params),
    exportSupplierYarnCsv: (weekKey: string) => invoke("admin.exportSupplierYarnCsv", { weekKey }),
    exportBankPayoutCsv: () => invoke("admin.exportBankPayoutCsv"),
    confirmBankPayoutPaid: (batchId: string) => invoke("admin.confirmBankPayoutPaid", { batchId }),
    importDouyinLogistics: (params: {
      rows: Array<{
        externalOrderId: string;
        trackingNo?: string;
        carrierCode?: string;
        pickedUpAtMs?: number;
        signedAtMs?: number;
        anomalyTypes?: string[];
        shippingCostFen?: number;
      }>;
    }) => invoke("admin.importDouyinLogistics", params),
    reconcileDouyinShippingBills: (params: {
      bills: Array<{ trackingNo: string; totalCostFen: number }>;
    }) => invoke("admin.reconcileDouyinShippingBills", params),
    lookupOrderFulfillmentCard: (params: { externalOrderId: string }) =>
      invoke("admin.lookupOrderFulfillmentCard", params),
    reportDoudianAnomalies: (params: {
      items: Array<{
        externalOrderId: string;
        trackingNo?: string;
        carrierCode?: string;
        anomalyTypes: string[];
        anomalyDesc?: string;
      }>;
    }) => invoke("admin.reportDoudianAnomalies", params),
    upsertYarn: (params: Record<string, unknown>) => invoke("admin.upsertYarn", params),
    upsertPatternModule: (params: Record<string, unknown>) => invoke("admin.upsertPatternModule", params),
    upsertPattern: (params: Record<string, unknown>) => invoke("admin.upsertPattern", params),
    upsertStyle: (params: Record<string, unknown>) => invoke("admin.upsertStyle", params),
    upsertProduct: (params: Record<string, unknown>) => invoke("admin.upsertProduct", params),
    generateBagStickers: (params: { weaverId: string; batchId: string; codes: string[] }) =>
      invoke("admin.generateBagStickers", params),
    setConfig: (params: { key: string; value: Record<string, unknown> }) => invoke("admin.setConfig", params),
    getConfig: (key: string) => invoke("admin.getConfig", { key }),
    reassignManualHold: (params: { packageId: string; targetWeaverId?: string }) =>
      invoke("admin.reassignManualHold", params),
    listTickets: (params: { status?: "open" | "processing" | "resolved"; userId?: string; role?: "buyer" | "weaver" } = {}) =>
      invoke("admin.listTickets", params),
    resolveTicket: (params: { ticketId: string; reply: string; nextStatus?: "processing" | "resolved" }) =>
      invoke("admin.resolveTicket", params),
  };
}
