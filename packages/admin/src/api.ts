export interface AdminClientOptions {
  endpointUrl: string;
  getToken: () => string | undefined;
  fetchImpl?: typeof fetch;
}

type ApiEnvelope<T> = { ok?: boolean; data?: T; code?: string; message?: string };
type DouyinCsvParams = { orderRows: unknown[]; refundRows?: unknown[]; closedRefundExternalIds?: string[]; confirmZeroRefundsToday?: boolean };
type ReviewerParams = { username: string; displayName: string; password?: string; status?: "active" | "disabled"; boundUserId?: string };
type SampleInspectParams = { userId: string; trackingNo: string; passed: boolean; shippingModeConfirmed?: "auto_pickup" | "self_dropoff" };
type TicketFilter = { status?: "open" | "processing" | "resolved"; userId?: string; role?: "buyer" | "weaver" };

export function createAdminApiClient(opts: AdminClientOptions) {
  const fetcher = opts.fetchImpl ?? fetch;

  async function invoke<T = any>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
    const adminToken = opts.getToken();
    const res = await fetcher(opts.endpointUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}) },
      body: JSON.stringify({ action, adminToken, payload }),
    });
    let body: ApiEnvelope<T>;
    if (typeof res.text === "function") {
      const raw = await res.text();
      try { body = raw ? (JSON.parse(raw) as ApiEnvelope<T>) : {}; }
      catch { throw new Error(`[HTTP_${res.status ?? "ERROR"}] 后台返回非 JSON 响应：${raw.slice(0, 160)}`); }
    } else {
      body = (await res.json()) as ApiEnvelope<T>;
    }
    if (res.ok === false && !body?.code) throw new Error(`[HTTP_${res.status}] ${body?.message ?? "后台请求失败"}`);
    if (!body.ok) throw new Error(`[${body.code ?? "ERROR"}] ${body.message ?? "后台请求失败"}`);
    return body.data as T;
  }

  return {
    invoke,
    login: (passcode: string, operatorId?: string, opts?: { persistDevice?: boolean }) =>
      invoke<{ token: string; expiresAt: number; sub: string }>("admin.login", {
        passcode,
        persistDevice: opts?.persistDevice ?? false,
        ...(operatorId ? { operatorId } : {}),
      }),
    getOverview: () => invoke("admin.overview"),
    previewDouyinCsv: (p: DouyinCsvParams) => invoke("admin.previewDouyinCsv", p),
    commitDouyinCsv: (p: DouyinCsvParams & { doudianShopId?: string; dispatchableAtMs?: number; autoDispatchNow?: boolean; skipCoolingOff?: boolean }) =>
      invoke("admin.commitDouyinCsv", p),
    holdPackage: (p: { packageId: string; reason?: string }) => invoke("admin.holdPackage", p),
    releaseManualHold: (p: { packageId: string; reason?: string }) => invoke("admin.releaseManualHold", p),
    setAlertWebhook: (p: { url?: string; enabled?: boolean; clear?: boolean }) =>
      invoke("admin.setAlertWebhook", {
        ...(p.clear ? { url: "" } : p.url !== undefined ? { url: p.url } : {}),
        ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
      }),
    upsertReviewer: (p: ReviewerParams) => invoke("admin.upsertReviewer", p),
    listReviewers: () => invoke("admin.listReviewers"),
    funnelPassPortfolio: (p: { userId: string }) => invoke("admin.funnelPassPortfolio", p),
    funnelPassTrialPhotos: (p: { userId: string }) => invoke("admin.funnelPassTrialPhotos", p),
    funnelSampleInspect: (p: SampleInspectParams) => invoke("admin.funnelSampleInspect", p),
    setConfig: (p: { key: string; value: Record<string, unknown> }) => invoke("admin.setConfig", p),
    getConfig: (key: string) => invoke("admin.getConfig", { key }),
    getSettingsSnapshot: () => invoke("admin.getSettingsSnapshot"),
    updateSettings: (p: Record<string, unknown>) => invoke("admin.updateSettings", p),
    listDeviceSessions: () => invoke("admin.listDeviceSessions"),
    issueDeviceSession: (p?: { deviceLabel?: string; deviceType?: "win11_helper" | "chrome_ext"; replaceExisting?: boolean }) =>
      invoke("admin.issueDeviceSession", p ?? {}),
    revokeDeviceSession: (p: string | { deviceId?: string; revokeAll?: boolean; keepDeviceId?: string }) =>
      invoke("admin.revokeDeviceSession", typeof p === "string" ? { deviceId: p } : p),
    generateBagStickers: (p: { weaverId: string; qty?: number; batchId?: string; codes?: string[] }) => invoke("admin.generateBagStickers", p),
    recordBagStickerReplenish: (p: { weaverId: string; mode: "solo" | "yarn"; qty?: number; note?: string }) => invoke("admin.recordBagStickerReplenish", p),
    listTickets: (p: TicketFilter = {}) => invoke("admin.listTickets", p),
    listCatalogStudioAssets: () => invoke("admin.listCatalogStudioAssets"),
    publishUnifiedCatalogItem: (p: Record<string, unknown>) => invoke("admin.publishUnifiedCatalogItem", p),
    listWeavers: () => invoke("admin.listWeavers"),
    toggleStyleEnrollment: (p: { weaverId: string; skuCode: string; certified: boolean }) => invoke("admin.toggleStyleEnrollment", p),
    getRecruitAdminState: () => invoke("admin.getRecruitAdminState"),
    getAnalyticsSummary: () => invoke("admin.getAnalyticsSummary"),
    systemHealthCheck: () => invoke("admin.systemHealthCheck"),
    listDeadLetters: (p: { status?: "open" | "resolved"; limit?: number } = {}) => invoke("admin.listDeadLetters", p),
    resolveDeadLetter: (p: { id: string; note?: string }) => invoke("admin.resolveDeadLetter", p),
  };
}
