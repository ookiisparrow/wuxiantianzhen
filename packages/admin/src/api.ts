export interface AdminClientOptions {
  endpointUrl: string;
  getToken: () => string | undefined;
  fetchImpl?: typeof fetch;
}

type ApiEnvelope<T> = { ok?: boolean; data?: T; code?: string; message?: string };
type DouyinCsvParams = {
  orderRows: unknown[];
  refundRows?: unknown[];
  closedRefundExternalIds?: string[];
  confirmZeroRefundsToday?: boolean;
};
type ReviewerParams = {
  username: string;
  displayName: string;
  password?: string;
  status?: "active" | "disabled";
  boundUserId?: string;
};
type SampleInspectParams = {
  userId: string;
  trackingNo: string;
  passed: boolean;
  shippingModeConfirmed?: "auto_pickup" | "self_dropoff";
};
type TicketFilter = { status?: "open" | "processing" | "resolved"; userId?: string; role?: "buyer" | "weaver" };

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
      body: JSON.stringify({ action, adminToken, payload }),
    });
    let body: ApiEnvelope<T>;
    if (typeof res.text === "function") {
      const raw = await res.text();
      try {
        body = raw ? (JSON.parse(raw) as ApiEnvelope<T>) : {};
      } catch {
        throw new Error(`[HTTP_${res.status ?? "ERROR"}] 后台返回非 JSON 响应：${raw.slice(0, 160)}`);
      }
    } else {
      body = (await res.json()) as ApiEnvelope<T>;
    }
    if (res.ok === false && !body?.code) throw new Error(`[HTTP_${res.status}] ${body?.message ?? "后台请求失败"}`);
    if (!body.ok) throw new Error(`[${body.code ?? "ERROR"}] ${body.message ?? "后台请求失败"}`);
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
    previewDouyinCsv: (params: DouyinCsvParams) => invoke("admin.previewDouyinCsv", params),
    commitDouyinCsv: (params: DouyinCsvParams & { doudianShopId?: string; dispatchableAtMs?: number; autoDispatchNow?: boolean }) =>
      invoke("admin.commitDouyinCsv", params),
    upsertReviewer: (params: ReviewerParams) => invoke("admin.upsertReviewer", params),
    listReviewers: () => invoke("admin.listReviewers"),
    funnelPassPortfolio: (params: { userId: string }) => invoke("admin.funnelPassPortfolio", params),
    funnelPassTrialPhotos: (params: { userId: string }) => invoke("admin.funnelPassTrialPhotos", params),
    funnelSampleInspect: (params: SampleInspectParams) => invoke("admin.funnelSampleInspect", params),
    setConfig: (params: { key: string; value: Record<string, unknown> }) => invoke("admin.setConfig", params),
    getConfig: (key: string) => invoke("admin.getConfig", { key }),
    getSettingsSnapshot: () => invoke("admin.getSettingsSnapshot"),
    updateSettings: (params: Record<string, unknown>) => invoke("admin.updateSettings", params),
    listDeviceSessions: () => invoke("admin.listDeviceSessions"),
    issueDeviceSession: (params?: { deviceLabel?: string; deviceType?: "win11_helper" | "chrome_ext" }) =>
      invoke("admin.issueDeviceSession", params ?? {}),
    revokeDeviceSession: (deviceId: string) => invoke("admin.revokeDeviceSession", { deviceId }),
    generateBagStickers: (params: { weaverId: string; qty?: number; batchId?: string; codes?: string[] }) =>
      invoke("admin.generateBagStickers", params),
    recordBagStickerReplenish: (params: { weaverId: string; mode: "solo" | "yarn"; qty?: number; note?: string }) =>
      invoke("admin.recordBagStickerReplenish", params),
    listTickets: (params: TicketFilter = {}) => invoke("admin.listTickets", params),
    listCatalogStudioAssets: () => invoke("admin.listCatalogStudioAssets"),
    publishUnifiedCatalogItem: (params: Record<string, unknown>) => invoke("admin.publishUnifiedCatalogItem", params),
    listWeavers: () => invoke("admin.listWeavers"),
    toggleStyleEnrollment: (params: { weaverId: string; skuCode: string; certified: boolean }) =>
      invoke("admin.toggleStyleEnrollment", params),
    getRecruitAdminState: () => invoke("admin.getRecruitAdminState"),
    getAnalyticsSummary: () => invoke("admin.getAnalyticsSummary"),
    systemHealthCheck: () => invoke("admin.systemHealthCheck"),
    listDeadLetters: (params: { status?: "open" | "resolved"; limit?: number } = {}) =>
      invoke("admin.listDeadLetters", params),
    resolveDeadLetter: (params: { id: string; note?: string }) =>
      invoke("admin.resolveDeadLetter", params),
  };
}
