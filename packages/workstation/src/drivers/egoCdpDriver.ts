import fs from "node:fs";
import {
  DOUDIAN_API_ENDPOINTS,
  classifyWorkstationFault,
  loadDoudianShopProfilesFromEnv,
  parseDoudianExternalOrderId,
  resolveDoudianShopRole,
  toOutboundDoudianOrderId,
  type DoudianDeltaProbeSnapshot,
  type DoudianDispatchGroupItem,
  type DoudianExportReportKind,
  type DoudianExportTriggerResult,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
  type DoudianOutboundOrderId,
  type DoudianShopProfile,
  type DispatchWaveResult,
  type EnvStage,
  type FrontierPushEvent,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type SalesChannelPort,
  type StockSyncResult,
  type StockSyncTarget,
  type WeaverAddressSyncAction,
  type WeaverAddressSyncResult,
} from "@wxtz/shared";
import { loadEffectiveLocators, type DoudianLocatorsConfig } from "../ariaHealer.ts";
import { BrowserSession, bindTransportBrowserSession, type BrowserLockToken } from "../browserSession.ts";
import type {
  BrowserRecoveryResult,
  CancelPickupExecutionResult,
  DeltaProbeOptions,
  DirectFetchEndpointKind,
  OnlinePostDomProbeResult,
  PassiveCaptureResult,
} from "../egoDriver.ts";
import {
  evaluateShopIdentityGuard,
  extractPlatformShopIdFromPayload,
  extractPlatformShopIdFromUrl,
  loadDoudianShopBindingsFromEnv,
  normalizeLogicalShopSlot,
  normalizePlatformShopId,
  type RiskForensicsStore,
} from "../ego/riskForensics.ts";
import { errMsg, isRecord } from "../fsUtils.ts";
import {
  mergeDoudianAddressBookResponses,
  mergeDoudianAftersaleResponses,
  type ParsedAftersaleRow,
  type ParsedDoudianAddressBook,
  type ParsedDoudianProduct,
} from "../jsonParsers.ts";
import { DEFAULT_FALLBACK_CARRIER, DEFAULT_MAX_FREIGHT_FEN, DEFAULT_PRIMARY_CARRIER } from "../rules/shipDefaults.ts";
import {
  DispatchWalStuckError,
  deriveDispatchCheckpointKey,
  hasSubmittingDispatchCheckpoint,
  loadPendingDispatchCheckpoints,
  type SyncCursorsState,
} from "../stateStore.ts";
import { runWeaverAddressSyncWriter } from "../writers/addressPrefillWriter.ts";
import { type WorkstationDispatchWaveOptions } from "../writers/dispatchWriter.ts";
import { runProductCloneWriter } from "../writers/productCloneWriter.ts";
import {
  cancelScheduledPickupOp,
  dryRunOnlinePostSingleOrderOp,
  executeAutoReshipTasksOp,
} from "./cdpAutoReshipOps.ts";
import {
  assertValidAftersaleCapture,
  fetchCurrentShelfProductsOp,
  pullOrdersAndAftersalesOp,
  reconcileParcelsAndBillsOp,
  runReadonlySixPageSweepOp,
  syncProductSafeStocksOp,
} from "./cdpCatalogAndPullOps.ts";
import { executeDispatchWaveOp } from "./cdpDispatchWaveOps.ts";
import {
  DIRECT_FETCH_KEYS,
  assertCaptureHealthy,
  assertMatchedJson,
  type AutoReshipResult,
  type CaptureEndpointOptions,
  type CdpDispatchConfig,
  type DryRunOnlinePostResult,
  type EgoCdpDriverOptions,
  type ReadonlyAuditSummary,
} from "./cdpDriverTypes.ts";
import { reconcilePendingDispatchWalCore } from "./dispatchWalReconciler.ts";

export type { EgoCdpDriverOptions, ReadonlyAuditSummary, WorkstationCloudClient } from "./cdpDriverTypes.ts";
export { batchLookupFulfillmentCards, isActiveHighRiskMakingCard } from "./cdpDispatchWaveOps.ts";
export { assertValidAftersaleCapture, assertValidOrderCapture } from "./cdpCatalogAndPullOps.ts";

export class DoudianEgoCdpDriver implements SalesChannelPort {
  readonly driverKind = "ego_cdp" as const;
  private readonly opts: EgoCdpDriverOptions;
  private readonly browserSession: BrowserSession;
  private locators: DoudianLocatorsConfig;
  private locatorsOverrideMtimeMs: number | null = null;
  private readonly learnedProductIdBySku = new Map<string, string>();
  private readonly unmatchedSkuUntil = new Map<string, number>();
  private syncCursors: SyncCursorsState;
  private completedInitialAftersalePull = false;
  private shouldAbortFn?: () => boolean;
  private shopProfiles: Record<string, DoudianShopProfile>;
  private shopBindings: Record<string, string>;
  private lastObservedShopId: string | undefined;
  private forensics?: RiskForensicsStore;
  private onShopBindingsChange?: (bindings: Record<string, string>) => void;
  private cloudEnvStageProvider?: () => EnvStage | undefined;

  constructor(opts: EgoCdpDriverOptions) {
    this.opts = opts;
    this.browserSession = opts.browserSession ?? new BrowserSession({ nowFn: opts.nowFn });
    if (opts.transport) {
      bindTransportBrowserSession(opts.transport, this.browserSession);
    }
    this.shouldAbortFn = opts.shouldAbort;
    this.locatorsOverrideMtimeMs = opts.overridePath ? this.readOverrideMtimeMs() : null;
    this.locators = this.buildEffectiveLocators();
    this.syncCursors = { ...(opts.initialSyncCursors ?? {}) };
    this.shopProfiles = loadDoudianShopProfilesFromEnv(process.env);
    this.shopBindings = loadDoudianShopBindingsFromEnv(process.env);
    for (const [k, v] of Object.entries(opts.initialLearnedProductIds ?? {})) {
      const sku = k.trim().toUpperCase(), pid = String(v ?? "").trim();
      if (sku && pid) this.learnedProductIdBySku.set(sku, pid);
    }
  }
  getBrowserSession(): BrowserSession { return this.browserSession; }

  private async withBrowserLock<T>(
    opName: string,
    providedToken: BrowserLockToken | undefined,
    fn: (lockToken: BrowserLockToken) => Promise<T>,
  ): Promise<T> {
    if (providedToken) {
      this.browserSession.assertOwnedLockToken(providedToken, opName);
      return fn(providedToken);
    }
    const ambientToken = this.browserSession.getCurrentLockToken();
    if (ambientToken) {
      return fn(ambientToken);
    }
    return this.browserSession.runExclusive(opName, fn);
  }

  private buildEffectiveLocators(): DoudianLocatorsConfig {
    if (!this.opts.locators) return loadEffectiveLocators(this.opts.overridePath);
    if (!this.opts.overridePath || this.readOverrideMtimeMs() === null) return this.opts.locators;
    const fromOverride = loadEffectiveLocators(this.opts.overridePath);
    const merged = structuredClone(this.opts.locators);
    for (const sec of ["productClone", "stockDrawer", "onlinePost", "addressModal"] as const) {
      Object.assign(merged.writers[sec], fromOverride.writers[sec]);
    }
    return merged;
  }

  private readOverrideMtimeMs(): number | null {
    const p = this.opts.overridePath?.trim();
    if (!p) return null;
    try {
      return fs.statSync(p).mtimeMs;
    } catch (err) {
      if (!(isRecord(err) && err.code === "ENOENT")) {
        console.warn(`[cdp] readOverrideMtimeMs failed for ${p}: ${errMsg(err)}`);
      }
      return null;
    }
  }

  getLocators(): DoudianLocatorsConfig {
    if (this.opts.overridePath) {
      const currentMtime = this.readOverrideMtimeMs();
      if (currentMtime !== this.locatorsOverrideMtimeMs) {
        this.locators = this.buildEffectiveLocators();
        this.locatorsOverrideMtimeMs = currentMtime;
      }
    }
    return this.locators;
  }

  setShouldAbort(fn: (() => boolean) | undefined): void { this.shouldAbortFn = fn; }
  getLearnedProductIds(): Record<string, string> { return Object.fromEntries(this.learnedProductIdBySku.entries()); }
  setLearnedProductIds(next?: Record<string, string>): void {
    this.learnedProductIdBySku.clear();
    this.unmatchedSkuUntil.clear();
    for (const [k, v] of Object.entries(next ?? {})) {
      const sku = k.trim().toUpperCase(), pid = String(v ?? "").trim();
      if (sku && pid) this.learnedProductIdBySku.set(sku, pid);
    }
  }
  getShopProfiles(): Record<string, DoudianShopProfile> { return { ...this.shopProfiles }; }
  setShopProfiles(next?: Readonly<Record<string, DoudianShopProfile>>): void {
    const activeSlot = normalizeLogicalShopSlot(this.getCurrentShopId());
    const prevProfile = this.shopProfiles[activeSlot];
    const prevActivePid = normalizePlatformShopId(prevProfile?.platformShopId ?? this.shopBindings[activeSlot]);
    const prevActiveRole = prevProfile?.role;
    const prevBindings = this.shopBindings;
    const clean: Record<string, DoudianShopProfile> = {};
    const mergedBindings: Record<string, string> = { ...prevBindings };
    for (const [k, profile] of Object.entries(next ?? {})) {
      if (!profile) continue;
      const slot = normalizeLogicalShopSlot(profile.logicalShopId || k);
      const pid = normalizePlatformShopId(profile.platformShopId);
      const { platformShopId: _omitPid, ...rest } = profile;
      clean[slot] = { ...rest, logicalShopId: slot, ...(pid ? { platformShopId: pid } : {}) };
      if (pid) mergedBindings[slot] = pid;
      else delete mergedBindings[slot];
    }
    this.shopProfiles = clean;
    this.shopBindings = mergedBindings;
    const nextProfile = this.shopProfiles[activeSlot];
    const nextActivePid = normalizePlatformShopId(nextProfile?.platformShopId ?? this.shopBindings[activeSlot]);
    const nextActiveRole = nextProfile?.role;
    if (prevActivePid !== nextActivePid || prevActiveRole !== nextActiveRole) {
      this.clearObservedShopId();
    }
    const bindingsChanged =
      Object.keys(prevBindings).length !== Object.keys(mergedBindings).length ||
      Object.entries(mergedBindings).some(([k, v]) => prevBindings[k] !== v);
    if (bindingsChanged) {
      this.onShopBindingsChange?.(this.getShopBindings());
    }
  }
  getObservedShopId(): string | undefined {
    return this.forensics?.getRecentObservedShopId() ?? this.lastObservedShopId;
  }
  clearObservedShopId(): void {
    this.lastObservedShopId = undefined;
    this.forensics?.clearObservedShopId();
  }
  getShopBindings(): Record<string, string> { return { ...this.shopBindings }; }
  setShopBindings(next?: Record<string, string>): void {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(next ?? {})) {
      const slot = normalizeLogicalShopSlot(k);
      const pid = normalizePlatformShopId(v);
      if (slot && pid) clean[slot] = pid;
    }
    this.shopBindings = clean;
  }
  bindShopPlatformId(logicalShopId: string, platformShopId: string): void {
    const slot = normalizeLogicalShopSlot(logicalShopId);
    const pid = normalizePlatformShopId(platformShopId);
    if (!pid) return;
    if (this.shopBindings[slot] !== pid) {
      this.shopBindings = { ...this.shopBindings, [slot]: pid };
      this.onShopBindingsChange?.(this.getShopBindings());
    }
  }
  setShopBindingsObserver(fn?: (bindings: Record<string, string>) => void): void {
    this.onShopBindingsChange = fn;
  }
  setForensics(forensics?: RiskForensicsStore): void {
    this.forensics = forensics;
  }
  setCloudEnvStageProvider(fn?: () => EnvStage | undefined): void {
    this.cloudEnvStageProvider = fn;
  }
  private getCurrentShopId(): string | undefined { return this.opts.getLiveConfig?.()?.doudianShopId?.trim() || this.opts.doudianShopId?.trim() || undefined; }
  private getCurrentEnvStage(): EnvStage | undefined { return this.opts.getCloudEnvStage?.() ?? this.cloudEnvStageProvider?.(); }

  private extractObservedShopIdFromCapture(cap: PassiveCaptureResult): string | undefined {
    const fromUrl = extractPlatformShopIdFromUrl(cap.finalUrl) ?? extractPlatformShopIdFromUrl(cap.pageUrl);
    if (fromUrl) return fromUrl;
    for (const r of cap.responses ?? []) {
      const hit = extractPlatformShopIdFromUrl(r.url) ?? extractPlatformShopIdFromPayload(r.body);
      if (hit) return hit;
    }
    return this.forensics?.getRecentObservedShopId();
  }

  private verifyObservedShopId(observedShopId: string | undefined, contextLabel: string): void {
    const normalized = normalizePlatformShopId(observedShopId);
    if (normalized) this.forensics?.recordObservedShopId(normalized);
    const envStage = this.getCurrentEnvStage();
    if (!normalized && envStage !== "prod") return;
    const verdict = evaluateShopIdentityGuard({
      logicalShopId: this.getCurrentShopId(),
      ...(normalized ? { observedShopId: normalized } : {}),
      bindings: this.shopBindings,
      contextLabel,
      ...(envStage ? { envStage } : {}),
      shopProfiles: this.shopProfiles,
    });
    if (!verdict.ok) {
      this.lastObservedShopId = undefined;
      throw new Error(verdict.message);
    }
    if (normalized) this.lastObservedShopId = normalized;
    if (verdict.learned) {
      this.shopBindings = { ...this.shopBindings, [verdict.learned.logicalShopId]: verdict.learned.platformShopId };
      this.onShopBindingsChange?.(this.getShopBindings());
    }
  }

  private verifyCaptureShopIdentity(cap: PassiveCaptureResult, contextLabel: string): void {
    if (cap.authRedirected || cap.captchaDetected) return;
    this.verifyObservedShopId(this.extractObservedShopIdFromCapture(cap), contextLabel);
  }

  async ensureActiveShopIdentity(contextLabel: string, lockToken?: BrowserLockToken): Promise<string | undefined> {
    const envStage = this.getCurrentEnvStage();
    if (envStage === "prod") {
      const preVerdict = evaluateShopIdentityGuard({
        logicalShopId: this.getCurrentShopId(),
        bindings: this.shopBindings,
        contextLabel,
        envStage,
        shopProfiles: this.shopProfiles,
      });
      if (!preVerdict.ok) {
        this.lastObservedShopId = undefined;
        throw new Error(preVerdict.message);
      }
    }
    const freshObserved = this.forensics?.getRecentObservedShopId();
    if (freshObserved) {
      this.verifyObservedShopId(freshObserved, contextLabel);
      return freshObserved;
    }
    const slot = normalizeLogicalShopSlot(this.getCurrentShopId());
    const slotRole = resolveDoudianShopRole(slot, this.shopProfiles);
    const hasConfiguredBinding = Object.entries(this.shopBindings).some(
      ([k, v]) => normalizeLogicalShopSlot(k) === slot && Boolean(normalizePlatformShopId(v)),
    ) || Boolean(normalizePlatformShopId(this.shopProfiles[slot]?.platformShopId));
    if ((hasConfiguredBinding || slotRole === "test_shop") && typeof this.opts.transport.runDeltaProbe === "function") {
      const snap = await this.runDeltaProbe(lockToken ? { lockToken } : undefined);
      if (snap && typeof snap.errorDetail === "string" && /SHOP_MISMATCH/.test(snap.errorDetail)) {
        throw new Error(snap.errorDetail);
      }
      return this.getObservedShopId();
    }
    this.verifyActiveShopIdentity(contextLabel);
    return this.getObservedShopId();
  }

  private getDispatchConfig(): CdpDispatchConfig {
    const live = this.opts.getLiveConfig?.();
    return {
      doudianShopId: this.getCurrentShopId(),
      primaryCarrier: live?.primaryCarrier ?? this.opts.primaryCarrier ?? DEFAULT_PRIMARY_CARRIER,
      fallbackCarrier: live?.fallbackCarrier ?? this.opts.fallbackCarrier ?? DEFAULT_FALLBACK_CARRIER,
      maxFreightFen: live?.maxFreightFen ?? this.opts.maxFreightFen ?? DEFAULT_MAX_FREIGHT_FEN,
      onlinePostDirectRpc: live?.onlinePostDirectRpc ?? true,
    };
  }

  hasPendingDispatchCheckpoint(): boolean {
    return hasSubmittingDispatchCheckpoint(this.opts.dispatchCheckpointPath);
  }

  private async rememberSkuProductIds(map?: Record<string, string>): Promise<void> {
    if (!map) return;
    const candidates: Array<{ skuCode: string; doudianProductId: string }> = [];
    const seen = new Set<string>();
    for (const [k, v] of Object.entries(map)) {
      const sku = k.trim().toUpperCase(), pid = String(v ?? "").trim();
      if (sku && pid && this.learnedProductIdBySku.get(sku) !== pid && !seen.has(sku)) {
        seen.add(sku);
        candidates.push({ skuCode: sku, doudianProductId: pid });
      }
    }
    if (candidates.length === 0) return;
    let changed = false;
    if (this.opts.cloud) {
      for (const item of candidates) {
        try {
          await this.opts.cloud.invoke("admin.bindStyleDoudianProduct", item);
          this.learnedProductIdBySku.set(item.skuCode, item.doudianProductId);
          changed = true;
        } catch (err) {
          if (classifyWorkstationFault(err).code === "CLOUD_AUTH_EXPIRED") {
            if (changed) this.opts.onLearnedProductIds?.(this.getLearnedProductIds());
            throw err;
          }
        }
      }
    } else {
      for (const item of candidates) {
        this.learnedProductIdBySku.set(item.skuCode, item.doudianProductId);
        changed = true;
      }
    }
    if (changed) this.opts.onLearnedProductIds?.(this.getLearnedProductIds());
  }

  getSyncCursors(): SyncCursorsState {
    return { ...this.syncCursors };
  }

  setSyncCursors(next?: SyncCursorsState): void {
    this.syncCursors = { ...(next ?? {}) };
    this.completedInitialAftersalePull = false;
  }

  private updateSyncCursors(patch: SyncCursorsState): void {
    const next: SyncCursorsState = { ...this.syncCursors };
    for (const k of ["aftersaleWatermarkSec", "parcelWatermarkSec", "shippingBillWatermarkSec"] as const) {
      if (patch[k] && patch[k]! > (next[k] ?? 0)) next[k] = patch[k];
    }
    this.syncCursors = next;
    this.opts.onSyncCursors?.({ ...next });
  }

  private cutoffSec(nowSec: number, lookbackDays: number, watermark?: number): number {
    const floor = nowSec - lookbackDays * 86400;
    return watermark ? Math.max(floor, watermark - 24 * 3600) : floor;
  }

  private verifyActiveShopIdentity(contextLabel: string): void {
    const observed = this.forensics?.getRecentObservedShopId() ?? this.lastObservedShopId;
    this.verifyObservedShopId(observed, contextLabel);
  }

  private async captureEndpoint(
    key: keyof DoudianLocatorsConfig["passiveJsonEndpoints"],
    label: string,
    opts: CaptureEndpointOptions = {},
  ) {
    const ep = this.getLocators().passiveJsonEndpoints[key];
    if (!ep) throw new Error(`未配置抖店旁路采集端点：${String(key)}`);
    const { skipHealthCheck, directFetchKind, ...rest } = opts;
    const df = directFetchKind === false ? undefined : directFetchKind ?? (DIRECT_FETCH_KEYS.has(key as DirectFetchEndpointKind) ? (key as DirectFetchEndpointKind) : undefined);
    const cap = await this.opts.transport.capturePassiveJson({
      pageUrl: ep.pageUrl, urlPatterns: ep.urlPatterns, paginate: rest.paginate ?? true, ...rest,
      ...(df ? { directFetchKind: df } : {}),
    });
    if (!skipHealthCheck) assertCaptureHealthy(cap, label);
    this.verifyCaptureShopIdentity(cap, label);
    return cap;
  }

  async runDeltaProbe(opts?: DeltaProbeOptions & { lockToken?: BrowserLockToken }): Promise<DoudianDeltaProbeSnapshot | null> {
    return this.withBrowserLock("delta_probe", opts?.lockToken, async () => {
      const snap = await this.opts.transport.runDeltaProbe?.(opts);
      if (!snap) return null;
      const observed =
        (isRecord(snap) && typeof snap.observedShopId === "string" ? snap.observedShopId : undefined) ??
        this.forensics?.getRecentObservedShopId();
      try {
        this.verifyObservedShopId(observed, "抖店轻探针");
      } catch (err) {
        return { ...snap, ok: false, errorDetail: errMsg(err) };
      }
      return snap;
    });
  }
  async drainFrontierEvents(opts?: { lockToken?: BrowserLockToken }): Promise<{ installed: boolean; wsReadyState: number | null; events: FrontierPushEvent[] }> {
    return this.withBrowserLock("drain_frontier", opts?.lockToken, async () =>
      this.opts.transport.drainFrontierEvents?.() ?? { installed: false, wsReadyState: null, events: [] },
    );
  }
  async triggerExportReport(params: { reportKind: DoudianExportReportKind; startSec: number; endSec: number; saveDir: string; resumeTaskId?: string; lockToken?: BrowserLockToken }): Promise<DoudianExportTriggerResult> {
    if (!this.opts.transport.triggerExportReport) return { ok: false, reportKind: params.reportKind, status: "failed", reason: "当前传输层未启用抖店导出中心直连能力" };
    return this.withBrowserLock("trigger_export_report", params.lockToken, async (lockToken) => {
      await this.ensureActiveShopIdentity("抖店导出中心", lockToken);
      const res = await this.opts.transport.triggerExportReport!({ ...params, lockToken });
      this.verifyActiveShopIdentity("抖店导出中心");
      return res;
    });
  }

  async runReadonlySixPageSweep(opts?: { lockToken?: BrowserLockToken }): Promise<ReadonlyAuditSummary> {
    return this.withBrowserLock("readonly_sweep", opts?.lockToken, () =>
      runReadonlySixPageSweepOp({
        transport: this.opts.transport,
        getLocators: () => this.getLocators(),
        getShouldAbort: () => this.shouldAbortFn,
        captureEndpoint: (key, label, epOpts) => this.captureEndpoint(key, label, epOpts),
        rememberSkuProductIds: (map) => this.rememberSkuProductIds(map),
      }),
    );
  }

  async fetchCurrentShelfProducts(opts?: { lockToken?: BrowserLockToken }): Promise<ParsedDoudianProduct[]> {
    return this.withBrowserLock("fetch_shelf_products", opts?.lockToken, () =>
      fetchCurrentShelfProductsOp((key, label, epOpts) => this.captureEndpoint(key, label, epOpts)),
    );
  }

  async createProductFromTemplate(spec: DoudianListingDraftSpec, opts?: { lockToken?: BrowserLockToken }): Promise<DoudianListingResult> {
    return this.withBrowserLock("creating_product", opts?.lockToken, async (lockToken) => {
      await this.ensureActiveShopIdentity("商品模板新建", lockToken);
      const res = await runProductCloneWriter(spec, { transport: this.opts.transport, locators: this.getLocators(), lockToken, healerUrl: this.opts.healerUrl, healerApiKey: this.opts.healerApiKey, overridePath: this.opts.overridePath });
      if (res.productId) {
        const bindMap: Record<string, string> = {};
        if (spec.skuCode) bindMap[spec.skuCode] = res.productId;
        for (const sku of spec.skus ?? []) if (sku.skuCode) bindMap[sku.skuCode] = res.productId;
        if (Object.keys(bindMap).length > 0) await this.rememberSkuProductIds(bindMap);
      }
      return res;
    });
  }

  async syncProductSafeStocks(targets: StockSyncTarget[], opts?: { lockToken?: BrowserLockToken }): Promise<StockSyncResult> {
    return this.withBrowserLock("sync_stock", opts?.lockToken, async (lockToken) => {
      if (resolveDoudianShopRole(this.getCurrentShopId(), this.shopProfiles) === "test_shop" || this.getCurrentEnvStage() === "prod") {
        await this.ensureActiveShopIdentity("库存同步", lockToken);
      }
      return syncProductSafeStocksOp(
        {
          transport: this.opts.transport,
          nowFn: this.opts.nowFn ?? Date.now,
          previewPacingMs: this.opts.previewPacingMs ?? 1200,
          maxBlindPreviewProbes: this.opts.maxBlindPreviewProbes ?? 3,
          learnedProductIdBySku: this.learnedProductIdBySku,
          unmatchedSkuUntil: this.unmatchedSkuUntil,
          getLocators: () => this.getLocators(),
          getShouldAbort: () => this.shouldAbortFn,
          captureEndpoint: (key, label, epOpts) => this.captureEndpoint(key, label, epOpts),
          rememberSkuProductIds: (map) => this.rememberSkuProductIds(map),
          verifyActiveShopIdentity: (label) => this.verifyActiveShopIdentity(label),
          verifyPayloadShopIdentity: (body, label) => this.verifyObservedShopId(extractPlatformShopIdFromPayload(body), label),
        },
        targets,
        lockToken,
      );
    });
  }

  async pullOrdersAndAftersales(opts?: {
    forceFull?: boolean;
    skipPrePullWalReconcile?: boolean;
    skipAftersalePull?: boolean;
    priorDeltaProbe?: DoudianDeltaProbeSnapshot;
    onDeltaProbe?: (snap: DoudianDeltaProbeSnapshot) => void;
    onSyncedDeltaProbe?: (snap: DoudianDeltaProbeSnapshot) => void;
    lockToken?: BrowserLockToken;
  }): Promise<OrdersPullResult> {
    return this.withBrowserLock("pull_orders", opts?.lockToken, (lockToken) => {
      if (this.getCurrentEnvStage() === "prod") this.verifyObservedShopId(undefined, "订单售后抓单");
      return pullOrdersAndAftersalesOp(
        {
          transport: this.opts.transport,
          cloud: this.opts.cloud,
          getCurrentShopId: () => this.getCurrentShopId(),
          getShouldAbort: () => this.shouldAbortFn,
          getSyncCursors: () => this.syncCursors,
          updateSyncCursors: (patch) => this.updateSyncCursors(patch),
          hasCompletedInitialAftersalePull: () => this.completedInitialAftersalePull,
          markCompletedInitialAftersalePull: () => { this.completedInitialAftersalePull = true; },
          hasPendingDispatchCheckpoint: () => this.hasPendingDispatchCheckpoint(),
          reconcilePendingDispatchWal: (force) => this.reconcilePendingDispatchWal(force, { lockToken }),
          captureEndpoint: (key, label, epOpts) => this.captureEndpoint(key, label, epOpts),
          rememberSkuProductIds: (map) => this.rememberSkuProductIds(map),
          verifyObservedShopId: (observedShopId, label) => this.verifyObservedShopId(observedShopId, label),
          verifyActiveShopIdentity: (label) => this.verifyActiveShopIdentity(label),
        },
        opts,
      );
    });
  }

  async reconcilePendingDispatchWal(forceReconcile = false, opts?: { lockToken?: BrowserLockToken }): Promise<void> {
    return this.withBrowserLock("reconcile_dispatch_wal", opts?.lockToken, async (lockToken) => {
      if (!this.opts.cloud) {
        if (hasSubmittingDispatchCheckpoint(this.opts.dispatchCheckpointPath)) {
          const pending = loadPendingDispatchCheckpoints(this.opts.dispatchCheckpointPath);
          throw new DispatchWalStuckError(
            pending.map((cp) => ({
              checkpointKey: deriveDispatchCheckpointKey(cp),
              weaverId: cp.weaverId,
              weaverNo: cp.weaverNo,
              orderIds: [...cp.targetOrderIds],
            })),
            "未连接云端后台，无法核销发件 WAL 检查点，按 Fail-Closed 阻断",
          );
        }
        return;
      }
      await reconcilePendingDispatchWalCore({
        walPath: this.opts.dispatchCheckpointPath, forceReconcile, nowFn: this.opts.nowFn ?? Date.now, cloud: this.opts.cloud,
        currentShopId: this.getCurrentShopId(),
        currentEnvStage: this.getCurrentEnvStage(),
        captureParcelCenter: (stopBeforeEpochSec) => this.captureEndpoint("parcelCenter", "崩恢复发前包裹对账", { paginate: true, maxPages: 15, preferMaxPageSize: true, stopBeforeEpochSec }),
        assertMatchedParcelJson: (cap) => assertMatchedJson(cap, DOUDIAN_API_ENDPOINTS.parcelPackageList, "崩恢复", "包裹对账", "Fail-Closed：禁止清空发件 WAL 检查点，请重试对账"),
        ...(this.opts.transport.cancelOnlinePostPickup
          ? {
              cancelScheduledPickup: (p) =>
                this.cancelScheduledPickup({
                  externalOrderId: toOutboundDoudianOrderId(p.externalOrderId),
                  trackingNo: p.trackingNo,
                  ...(p.weaverNo ? { weaverNo: p.weaverNo } : {}),
                  lockToken,
                }),
            }
          : {}),
      });
    });
  }

  async executeDispatchWave(opts: WorkstationDispatchWaveOptions & { preferDirectRpc?: boolean } = {}): Promise<DispatchWaveResult> {
    if (!this.opts.cloud) throw new Error("执行 5 锁发件前必须连接云端后台接口");
    const cloud = this.opts.cloud;
    return this.withBrowserLock("dispatch_wave", opts.lockToken, async (lockToken) => {
      await this.ensureActiveShopIdentity("执行发件波次", lockToken);
      return executeDispatchWaveOp(
        {
          transport: this.opts.transport,
          cloud,
          walPath: this.opts.dispatchCheckpointPath,
          nowFn: this.opts.nowFn ?? Date.now,
          waybillRetryDelaysMs: this.opts.waybillRetryDelaysMs ?? [2500, 4000, 6000],
          getLocators: () => this.getLocators(),
          getDispatchConfig: () => this.getDispatchConfig(),
          getCloudEnvStage: () => this.getCurrentEnvStage(),
          getShouldAbort: () => this.shouldAbortFn,
          captureEndpoint: (key, label, epOpts) => this.captureEndpoint(key, label, epOpts),
          updateSyncCursors: (patch) => this.updateSyncCursors(patch),
          reconcilePendingDispatchWal: (force) => this.reconcilePendingDispatchWal(force, { lockToken }),
          assertValidAftersaleCapture,
          verifyCaptureShopIdentity: (cap, label) => this.verifyCaptureShopIdentity(cap, label),
          verifyActiveShopIdentity: (label) => this.verifyActiveShopIdentity(label),
        },
        opts,
        lockToken,
      );
    });
  }

  async reconcileParcelsAndBills(opts?: { lockToken?: BrowserLockToken }): Promise<ParcelsReconcileResult> {
    return this.withBrowserLock("reconcile_parcels", opts?.lockToken, (lockToken) =>
      reconcileParcelsAndBillsOp({
        cloud: this.opts.cloud,
        walPath: this.opts.dispatchCheckpointPath,
        nowFn: this.opts.nowFn ?? Date.now,
        getCurrentShopId: () => this.getCurrentShopId(),
        getCloudEnvStage: () => this.getCurrentEnvStage(),
        getShouldAbort: () => this.shouldAbortFn,
        getSyncCursors: () => this.syncCursors,
        updateSyncCursors: (patch) => this.updateSyncCursors(patch),
        cutoffSec: (nowSec, lookbackDays, watermark) => this.cutoffSec(nowSec, lookbackDays, watermark),
        captureEndpoint: (key, label, epOpts) => this.captureEndpoint(key, label, epOpts),
        ...(this.opts.transport.cancelOnlinePostPickup
          ? {
              cancelScheduledPickup: (p) =>
                this.cancelScheduledPickup({
                  externalOrderId: toOutboundDoudianOrderId(p.externalOrderId),
                  trackingNo: p.trackingNo,
                  ...(p.weaverNo ? { weaverNo: p.weaverNo } : {}),
                  lockToken,
                }),
            }
          : {}),
      }),
    );
  }

  async prepareWeaverAddressSync(action: WeaverAddressSyncAction, opts?: { lockToken?: BrowserLockToken }): Promise<WeaverAddressSyncResult> {
    return this.withBrowserLock("address_sync", opts?.lockToken, async (lockToken) => {
      const cap = await this.captureEndpoint("addressList", "地址库");
      if (cap.truncated) throw new Error(`地址库分页采集不完整（truncated，已读 ${cap.pagesCaptured ?? 0} 页），按 Fail-Closed 中止`);
      assertMatchedJson(cap, DOUDIAN_API_ENDPOINTS.addressAfterSaleList, "地址库", "地址", "按 Fail-Closed 中止地址同步");
      const addressBook = mergeDoudianAddressBookResponses(cap.responses);
      let enriched = action;
      if (action.kind === "verify_delete_3locks" && action.inFlightPackageCount === undefined && (action.weaverId || action.weaverNo) && this.opts.cloud) {
        const shopId = this.getCurrentShopId();
        const pre = await this.opts.cloud.invoke("admin.checkWeaverAddressDeletePreflight", {
          ...(action.weaverId ? { userId: action.weaverId } : {}), ...(!action.weaverId && action.weaverNo ? { weaverNo: action.weaverNo } : {}),
          ...(shopId ? { doudianShopId: shopId } : {}), ...(action.allowDirtyAddressReplace ? { allowDirtyAddressReplace: true } : {}),
        });
        const failClosedNull = pre?.userExists === false || (pre?.canDelete === false && (!Array.isArray(pre?.inFlightPackageIds) || pre.inFlightPackageIds.length === 0));
        enriched = { ...action, inFlightPackageCount: failClosedNull ? null : (Array.isArray(pre?.inFlightPackageIds) ? pre.inFlightPackageIds.length : null) };
      }
      return runWeaverAddressSyncWriter(enriched, { transport: this.opts.transport, locators: this.getLocators(), addressBook, lockToken });
    });
  }

  async probeSessionAndAddressBook(opts?: { lockToken?: BrowserLockToken }): Promise<{ authRedirected: boolean; captchaDetected: boolean; finalUrl: string; addressBook: ParsedDoudianAddressBook; shopMismatch?: string }> {
    return this.withBrowserLock("probe_session_address_book", opts?.lockToken, async () => {
      let cap: PassiveCaptureResult;
      try {
        cap = await this.captureEndpoint("addressList", "地址库", { paginate: true, maxPages: 25, noAutoRecover: true, skipHealthCheck: true });
      } catch (err) {
        const msg = errMsg(err);
        if (/SHOP_MISMATCH/.test(msg)) {
          return {
            authRedirected: false,
            captchaDetected: false,
            finalUrl: "",
            addressBook: { addresses: [], normalAddressCount: 0, addAddressBlockedToday: false },
            shopMismatch: msg,
          };
        }
        throw err;
      }
      if (!cap.authRedirected && !cap.captchaDetected) {
        const bad = cap.responses.find((r) => r.status === 0 || r.status >= 500);
        if (bad) throw new Error(`地址库接口返回异常 HTTP ${bad.status}`);
        if (!cap.responses.some((r) => r.status === 200)) throw new Error("未捕获到有效的 HTTP 200 地址库响应，按 Fail-Closed 中止");
        assertMatchedJson(cap, DOUDIAN_API_ENDPOINTS.addressAfterSaleList, "地址库探针", "地址", "按 Fail-Closed 中止探针");
        if (cap.truncated) throw new Error("地址库分页采集不完整（truncated），请重试探针");
      }
      return { authRedirected: cap.authRedirected, captchaDetected: cap.captchaDetected, finalUrl: cap.finalUrl, addressBook: mergeDoudianAddressBookResponses(cap.responses) };
    });
  }

  async probeActiveAftersalesFast(opts?: { lockToken?: BrowserLockToken }): Promise<{
    authRedirected: boolean;
    captchaDetected: boolean;
    activeRefundOrderIds: string[];
    activeRefundRows?: ParsedAftersaleRow[];
  }> {
    return this.withBrowserLock("probe_active_aftersales", opts?.lockToken, async () => {
      const cap = await this.captureEndpoint("aftersaleList", "快速售后探针", {
        paginate: true, maxPages: 10, preferMaxPageSize: true, noAutoRecover: true, skipHealthCheck: true,
        applyTimeStartSec: Math.floor(Date.now() / 1000) - 30 * 86400,
      });
      if (cap.authRedirected || cap.captchaDetected) {
        return { authRedirected: cap.authRedirected, captchaDetected: cap.captchaDetected, activeRefundOrderIds: [], activeRefundRows: [] };
      }
      const merged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(cap, "快速售后探针"));
      if (merged.unrecognizedStatusCount > 0) {
        throw new Error(`快速售后探针含 ${merged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止核验`);
      }
      return {
        authRedirected: false, captchaDetected: false,
        activeRefundRows: merged.rows,
        activeRefundOrderIds: [...new Set(merged.rows.flatMap((r) => {
          const ext = r.externalOrderId?.trim() ?? "";
          const parsed = parseDoudianExternalOrderId(ext, r.parentExternalOrderId);
          const includeParent = parsed.kind === "parent_or_single" || parsed.kind === "synthetic_slot";
          return [ext, ...(includeParent ? [parsed.parentId] : [])].filter(Boolean);
        }))],
      };
    });
  }

  async probeOnlinePostDomContract(opts?: { lockToken?: BrowserLockToken }): Promise<OnlinePostDomProbeResult | null> {
    return this.withBrowserLock("probe_online_post_dom", opts?.lockToken, async () =>
      this.opts.transport.probeOnlinePostDom?.({ locators: this.getLocators().writers.onlinePost }) ?? null,
    );
  }

  async recoverBrowserNetwork(opts?: { allowAppRestart?: boolean; lockToken?: BrowserLockToken }): Promise<BrowserRecoveryResult | null> {
    return this.withBrowserLock("browser_recovery", opts?.lockToken, async () =>
      this.opts.transport.recoverBrowserNetwork?.(opts) ?? null,
    );
  }

  async cancelScheduledPickup(params: { externalOrderId: DoudianOutboundOrderId; trackingNo?: string; weaverNo?: string; lockToken: BrowserLockToken }): Promise<CancelPickupExecutionResult> {
    this.browserSession.assertOwnedLockToken(params.lockToken, "cancelScheduledPickup");
    return cancelScheduledPickupOp(
      { transport: this.opts.transport, getLocators: () => this.getLocators() },
      params,
    );
  }

  async executeAutoReshipTasks(opts?: {
    shouldAbort?: () => boolean;
    assertWriteAllowed?: (action: "cancel_pickup" | "dispatch_submit", weaverNo: string) => void;
    checkSameCloudEnv?: () => boolean;
    lockToken?: BrowserLockToken;
  }): Promise<AutoReshipResult> {
    return this.withBrowserLock("auto_reship", opts?.lockToken, async (lockToken) => {
      await this.ensureActiveShopIdentity("自动换快递", lockToken);
      return executeAutoReshipTasksOp(
        {
          transport: this.opts.transport,
          cloud: this.opts.cloud,
          walPath: this.opts.dispatchCheckpointPath,
          nowFn: this.opts.nowFn ?? Date.now,
          waybillRetryDelaysMs: this.opts.waybillRetryDelaysMs ?? [0, 1200, 2500],
          getLocators: () => this.getLocators(),
          getDispatchConfig: () => this.getDispatchConfig(),
          getCloudEnvStage: () => this.getCurrentEnvStage(),
          getShouldAbort: () => this.shouldAbortFn,
          captureEndpoint: (key, label, epOpts) => this.captureEndpoint(key, label, epOpts),
          hasPendingDispatchCheckpoint: () => this.hasPendingDispatchCheckpoint(),
          reconcilePendingDispatchWal: (force) => this.reconcilePendingDispatchWal(force, { lockToken }),
          cancelScheduledPickup: (params) => this.cancelScheduledPickup(params),
        },
        opts,
        lockToken,
      );
    });
  }

  async dryRunOnlinePostSingleOrder(params: {
    group: DoudianDispatchGroupItem;
    orderId: string;
    liveRefundedOrderIds: readonly string[];
    lockToken?: BrowserLockToken;
  }): Promise<DryRunOnlinePostResult> {
    return this.withBrowserLock("dry_run_online_post", params.lockToken, async (lockToken) => {
      await this.ensureActiveShopIdentity("在线寄件演练", lockToken);
      return dryRunOnlinePostSingleOrderOp(
        {
          transport: this.opts.transport,
          getLocators: () => this.getLocators(),
          getDispatchConfig: () => this.getDispatchConfig(),
        },
        params,
        lockToken,
      );
    });
  }
}
