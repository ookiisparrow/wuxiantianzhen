import {
  evaluateFourDispatchGates,
  validateDoubleSnapshotEqual,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
  type DispatchWaveOptions,
  type DispatchWaveResult,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type SalesChannelPort,
  type StockSyncResult,
  type StockSyncTarget,
  type WeaverAddressSyncAction,
  type DoudianDispatchGroupItem,
  type OrderFulfillmentCard,
  type WeaverAddressSyncResult,
} from "@wxtz/shared";
import { loadEffectiveLocators, type DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { BrowserRecoveryResult, CancelPickupExecutionResult, EgoBrowserTransport, OnlinePostDomProbeResult, PassiveCaptureResult } from "../egoDriver.ts";
import {
  mergeDoudianAddressBookResponses,
  mergeDoudianAftersaleResponses,
  mergeDoudianOrderResponses,
  mergeDoudianParcelResponses,
  mergeDoudianProductResponses,
  mergeDoudianShippingBillResponses,
  type ParsedDoudianAddressBook,
  type ParsedDoudianProduct,
} from "../jsonParsers.ts";
import { runWeaverAddressSyncWriter } from "../writers/addressPrefillWriter.ts";
import { runDispatchWaveWriter } from "../writers/dispatchWriter.ts";
import { runProductCloneWriter } from "../writers/productCloneWriter.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";

export interface WorkstationCloudClient {
  invoke<T = unknown>(action: string, payload?: Record<string, unknown>): Promise<T>;
}

export interface EgoCdpDriverOptions {
  transport: EgoBrowserTransport;
  cloud?: WorkstationCloudClient;
  locators?: DoudianLocatorsConfig;
  doudianShopId?: string;
  primaryCarrier?: string;
  fallbackCarrier?: string;
  maxFreightFen?: number;
  getLiveConfig?: () => {
    doudianShopId?: string;
    primaryCarrier?: string;
    fallbackCarrier?: string;
    maxFreightFen?: number;
  };
  healerUrl?: string;
  healerApiKey?: string;
  overridePath?: string;
  initialLearnedProductIds?: Record<string, string>;
  onLearnedProductIds?: (map: Record<string, string>) => void;
  /** Backoff delays (ms) when polling parcelCenter for async waybill generation after online-post submit. */
  waybillRetryDelaysMs?: readonly number[];
}

export interface ReadonlyAuditSummary {
  products: ParsedDoudianProduct[];
  ordersCount: number;
  aftersalesCount: number;
  skippedClosedAftersales: number;
  unrecognizedAftersales: number;
  parcelsCount: number;
  pickupScheduledOnlyCount: number;
  pickedUpCount: number;
  signedCount: number;
  anomaliesCount: number;
  addressBook: ParsedDoudianAddressBook;
  billsCount: number;
  authRedirectedPages: string[];
  captchaPages: string[];
}

function assertCaptureHealthy(cap: PassiveCaptureResult, label: string): void {
  if (cap.authRedirected) {
    throw new Error(`AUTH_EXPIRED: 抖店「${label}」登录已失效（${cap.finalUrl}），请在 ego lite 中重新扫码登录`);
  }
  if (cap.captchaDetected) {
    throw new Error(`CAPTCHA_REQUIRED: 抖店「${label}」弹出安全验证，请人工处理后重试`);
  }
}

export class DoudianEgoCdpDriver implements SalesChannelPort {
  readonly driverKind = "ego_cdp" as const;
  private readonly opts: EgoCdpDriverOptions;
  private readonly locators: DoudianLocatorsConfig;
  private readonly learnedProductIdBySku = new Map<string, string>();

  constructor(opts: EgoCdpDriverOptions) {
    this.opts = opts;
    this.locators = opts.locators ?? loadEffectiveLocators(opts.overridePath);
    if (opts.initialLearnedProductIds) {
      for (const [k, v] of Object.entries(opts.initialLearnedProductIds)) {
        const sku = k.trim().toUpperCase();
        const pid = String(v ?? "").trim();
        if (sku && pid) this.learnedProductIdBySku.set(sku, pid);
      }
    }
  }

  getLearnedProductIds(): Record<string, string> {
    return Object.fromEntries(this.learnedProductIdBySku.entries());
  }

  private async rememberSkuProductIds(map?: Record<string, string>): Promise<void> {
    if (!map) return;
    const newlyBound: Array<{ skuCode: string; doudianProductId: string }> = [];
    for (const [k, v] of Object.entries(map)) {
      const sku = k.trim().toUpperCase();
      const pid = String(v ?? "").trim();
      if (!sku || !pid) continue;
      if (this.learnedProductIdBySku.get(sku) !== pid) {
        this.learnedProductIdBySku.set(sku, pid);
        newlyBound.push({ skuCode: sku, doudianProductId: pid });
      }
    }
    if (newlyBound.length === 0) return;
    this.opts.onLearnedProductIds?.(this.getLearnedProductIds());
    if (this.opts.cloud) {
      for (const item of newlyBound) {
        try {
          await this.opts.cloud.invoke("admin.bindStyleDoudianProduct", {
            skuCode: item.skuCode,
            doudianProductId: item.doudianProductId,
          });
        } catch {
          // Non-fatal: SKU may belong to a legacy/non-cloud product or older cloud endpoint
        }
      }
    }
  }

  private async captureEndpoint(
    key: keyof DoudianLocatorsConfig["passiveJsonEndpoints"],
    label: string,
    opts?: { paginate?: boolean; maxPages?: number },
  ) {
    const ep = this.locators.passiveJsonEndpoints[key];
    if (!ep) throw new Error(`未配置抖店旁路采集端点：${String(key)}`);
    const cap = await this.opts.transport.capturePassiveJson({
      pageUrl: ep.pageUrl,
      urlPatterns: ep.urlPatterns,
      paginate: opts?.paginate ?? true,
      ...(opts?.maxPages !== undefined ? { maxPages: opts.maxPages } : {}),
    });
    assertCaptureHealthy(cap, label);
    return cap;
  }

  /** 只读采集 6 大核心页面原生 JSON（用于真机无副作用全量巡检与前端态势展示）。 */
  async runReadonlySixPageSweep(): Promise<ReadonlyAuditSummary> {
    const authRedirectedPages: string[] = [];
    const captchaPages: string[] = [];
    const safeCapture = async (key: string, label: string): Promise<PassiveCaptureResult> => {
      const ep = this.locators.passiveJsonEndpoints[key]!;
      const cap = await this.opts.transport.capturePassiveJson({
        pageUrl: ep.pageUrl,
        urlPatterns: ep.urlPatterns,
        paginate: true,
      });
      if (cap.authRedirected) authRedirectedPages.push(label);
      if (cap.captchaDetected) captchaPages.push(label);
      return cap;
    };

    const goodsCap = await safeCapture("goodsList", "商品列表");
    const orderCap = await safeCapture("orderList", "订单列表");
    const afterCap = await safeCapture("aftersaleList", "售后列表");
    const parcelCap = await safeCapture("parcelCenter", "包裹中心");
    const addrCap = await safeCapture("addressList", "地址库");
    const billCap = await safeCapture("shippingBill", "运费账单");

    const products = mergeDoudianProductResponses(goodsCap.responses);
    const orderMerged = mergeDoudianOrderResponses(orderCap.responses);
    await this.rememberSkuProductIds(orderMerged.skuProductIds);
    const orders = orderMerged.rows;
    const afterMerged = mergeDoudianAftersaleResponses(afterCap.responses);
    const aftersalesCount = afterMerged.rows.length;
    const skippedClosedAftersales = afterMerged.skippedClosedCount;
    const unrecognizedAftersales = afterMerged.unrecognizedStatusCount;

    const parcelMerged = mergeDoudianParcelResponses(parcelCap.responses);
    const parcelsCount = parcelMerged.logisticsRows.length;
    const pickupScheduledOnlyCount = parcelMerged.pickupScheduledOnlyCount;
    const pickedUpCount = parcelMerged.pickedUpCount;
    const signedCount = parcelMerged.signedCount;
    const anomaliesCount = parcelMerged.anomalyItems.length;

    const addressBook = mergeDoudianAddressBookResponses(addrCap.responses);

    const billMerged = mergeDoudianShippingBillResponses(billCap.responses);
    const billsCount = billMerged.bills.length;

    return {
      products,
      ordersCount: orders.length,
      aftersalesCount,
      skippedClosedAftersales,
      unrecognizedAftersales,
      parcelsCount,
      pickupScheduledOnlyCount,
      pickedUpCount,
      signedCount,
      anomaliesCount,
      addressBook,
      billsCount,
      authRedirectedPages,
      captchaPages,
    };
  }

  async fetchCurrentShelfProducts(): Promise<ParsedDoudianProduct[]> {
    const cap = await this.captureEndpoint("goodsList", "商品列表");
    return mergeDoudianProductResponses(cap.responses);
  }

  async createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult> {
    const res = await runProductCloneWriter(spec, {
      transport: this.opts.transport,
      locators: this.locators,
      healerUrl: this.opts.healerUrl,
      healerApiKey: this.opts.healerApiKey,
      overridePath: this.opts.overridePath,
    });
    if (res.productId && spec.skuCode) {
      await this.rememberSkuProductIds({ [spec.skuCode]: res.productId });
    }
    return res;
  }

  async syncProductSafeStocks(targets: StockSyncTarget[]): Promise<StockSyncResult> {
    const products = await this.fetchCurrentShelfProducts();
    const enrichedTargets = targets.map((t) => {
      if (t.productId) return t;
      const learned = this.learnedProductIdBySku.get(t.skuCode.trim().toUpperCase());
      return learned ? { ...t, productId: learned } : t;
    });
    return runStockDrawerSyncWriter(enrichedTargets, {
      transport: this.opts.transport,
      locators: this.locators,
      currentProducts: products,
    });
  }

  async pullOrdersAndAftersales(): Promise<OrdersPullResult> {
    const orderCap = await this.captureEndpoint("orderList", "订单列表");
    const afterCap = await this.captureEndpoint("aftersaleList", "售后列表");

    const orderMerged = mergeDoudianOrderResponses(
      orderCap.responses.filter((r) => r.url.includes("/api/order/searchlist")),
    );
    await this.rememberSkuProductIds(orderMerged.skuProductIds);
    const orderRows = orderMerged.rows;

    const afterMerged = mergeDoudianAftersaleResponses(
      afterCap.responses.filter((r) => r.url.includes("/after_sale/pc/list")),
    );

    if (afterMerged.unrecognizedStatusCount > 0) {
      throw new Error(`售后 JSON 含 ${afterMerged.unrecognizedStatusCount} 条未识别状态，按 Fail-Closed 中止自动入库防漏拦退单`);
    }

    const refundRows = afterMerged.rows;
    const skippedClosedAftersales = afterMerged.skippedClosedCount;
    const highRiskMakingRefunds: string[] = [];

    let committedSummary: OrdersPullResult["committedSummary"];
    if (this.opts.cloud) {
      for (const rr of refundRows) {
        try {
          const card = await this.opts.cloud.invoke<OrderFulfillmentCard>("admin.lookupOrderFulfillmentCard", {
            externalOrderId: rr.externalOrderId,
          });
          if (card?.found && card.isMakingOrPast) {
            highRiskMakingRefunds.push(rr.externalOrderId);
          }
        } catch {
          // non-fatal lookup; commitDouyinCsv still enforces server-side refund guards
        }
      }

      const commitRes = await this.opts.cloud.invoke<{
        createdPackages: number;
        mergedOrders: number;
        cancelledPreMake: number;
        autoDispatchedCount?: number;
      }>("admin.commitDouyinCsv", {
        orderRows,
        refundRows,
        ...(afterMerged.closedOrderIds?.length ? { closedRefundExternalIds: afterMerged.closedOrderIds } : {}),
        confirmZeroRefundsToday: refundRows.length === 0,
        ...(this.opts.doudianShopId ? { doudianShopId: this.opts.doudianShopId } : {}),
        autoDispatchNow: true,
      });
      committedSummary = commitRes;
    }

    return {
      driver: "ego_cdp",
      ordersCount: orderRows.length,
      aftersalesCount: refundRows.length,
      skippedClosedAftersales,
      highRiskMakingRefunds,
      ...(committedSummary ? { committedSummary } : {}),
    };
  }

  async executeDispatchWave(opts: DispatchWaveOptions = {}): Promise<DispatchWaveResult> {
    if (!this.opts.cloud) {
      throw new Error("执行 5 锁发件前必须连接云端后台接口");
    }
    // 发件前必须现扫最新售后退单 JSON，绝不使用陈旧缓存！
    const afterCap = await this.captureEndpoint("aftersaleList", "发前实时退单巡检");
    const liveAfterMerged = mergeDoudianAftersaleResponses(
      afterCap.responses.filter((r) => r.url.includes("/after_sale/pc/list")),
    );
    if (liveAfterMerged.unrecognizedStatusCount > 0) {
      throw new Error(`发前退单巡检含 ${liveAfterMerged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止发件`);
    }
    const liveRefundedOrderIds = liveAfterMerged.rows.map((x) => x.externalOrderId);

    const liveCfg = this.opts.getLiveConfig?.();
    const doudianShopId = liveCfg?.doudianShopId ?? this.opts.doudianShopId;
    const primaryCarrier = liveCfg?.primaryCarrier ?? this.opts.primaryCarrier ?? "韵达快递";
    const fallbackCarrier = liveCfg?.fallbackCarrier ?? this.opts.fallbackCarrier ?? "中通快递";
    const maxFreightFen = liveCfg?.maxFreightFen ?? this.opts.maxFreightFen ?? 600;

    const queueRes = await this.opts.cloud.invoke<{ groups: DoudianDispatchGroupItem[] }>(
      "admin.listDoudianDispatchQueue",
      {
        ...(doudianShopId ? { doudianShopId } : {}),
        onlyEligibleNow: !opts.singleWeaverId,
      },
    );

    const res = await runDispatchWaveWriter(
      {
        transport: this.opts.transport,
        locators: this.locators,
        groups: queueRes.groups ?? [],
        liveRefundedOrderIds,
        primaryCarrier,
        fallbackCarrier,
        maxFreightFen,
      },
      opts,
    );

    // 1. 仅在单笔订单且明确捕获到唯一运单号时立即回流；多单批次绝不按数组下标盲拼，统一交由按 externalOrderId 精确匹配的 parcelCenter 回补
    const logisticsRows: Array<{ externalOrderId: string; trackingNo: string }> = [];
    const pendingOrderToDetailIdx = new Map<string, number>();
    const details = res.details ?? [];
    for (let detailIdx = 0; detailIdx < details.length; detailIdx++) {
      const d = details[detailIdx]!;
      if (d.outcome !== "submitted") continue;
      const g = (queueRes.groups ?? []).find((x) => x.weaverId === d.weaverId);
      const oids = (g?.unscheduledCommaOrderIds || g?.commaOrderIds || "").split(",").map((s) => s.trim()).filter(Boolean);
      const immediateTracks = [...new Set((d.trackingNos ?? []).map((t) => t.trim()).filter(Boolean))];
      if (oids.length === 1 && immediateTracks.length === 1) {
        logisticsRows.push({ externalOrderId: oids[0]!, trackingNo: immediateTracks[0]! });
      } else {
        d.trackingNos = [];
        for (const oid of oids) pendingOrderToDetailIdx.set(oid, detailIdx);
      }
    }

    if (logisticsRows.length > 0) {
      await this.opts.cloud.invoke("admin.importDouyinLogistics", { rows: logisticsRows });
    }

    // 2. 针对异步延迟出号的目标订单，按退避阶梯精准核对 parcelCenter（仅认 targetOrderIds 命中的真实运单号）
    if (pendingOrderToDetailIdx.size > 0) {
      const delays = this.opts.waybillRetryDelaysMs ?? [2500, 4000, 6000];
      const recoveredRows: Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string; pickedUpAtMs?: number; signedAtMs?: number }> = [];
      for (const delayMs of delays) {
        if (pendingOrderToDetailIdx.size === 0) break;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        try {
          const parcelCap = await this.captureEndpoint("parcelCenter", "发后运单回补核对");
          const parcelMerged = mergeDoudianParcelResponses(
            parcelCap.responses.filter((r) => r.url.includes("/shopuser/power/getPackageList")),
          );
          for (const row of parcelMerged.logisticsRows) {
            const detailIdx = pendingOrderToDetailIdx.get(row.externalOrderId);
            const track = row.trackingNo?.trim();
            if (detailIdx === undefined || !track) continue;
            recoveredRows.push({ ...row, trackingNo: track });
            const detail = details[detailIdx]!;
            const nextTracks = new Set(detail.trackingNos ?? []);
            nextTracks.add(track);
            detail.trackingNos = [...nextTracks];
            pendingOrderToDetailIdx.delete(row.externalOrderId);
          }
        } catch {
          // Retry on next backoff step
        }
      }
      if (recoveredRows.length > 0) {
        await this.opts.cloud.invoke("admin.importDouyinLogistics", { rows: recoveredRows });
      }
    }

    // 以本次波次实际核验到的唯一运单数作为 capturedWaybills，杜绝全局其他包裹误充数
    const verifiedTracks = new Set<string>();
    for (const d of details) {
      if (d.outcome !== "submitted") continue;
      for (const tn of d.trackingNos ?? []) {
        if (tn.trim()) verifiedTracks.add(tn.trim());
      }
    }
    res.capturedWaybills = verifiedTracks.size;
    return res;
  }

  async reconcileParcelsAndBills(): Promise<ParcelsReconcileResult> {
    const parcelCap = await this.captureEndpoint("parcelCenter", "包裹中心");
    const billCap = await this.captureEndpoint("shippingBill", "运费账单");

    const parcelMerged = mergeDoudianParcelResponses(
      parcelCap.responses.filter((r) => r.url.includes("/shopuser/power/getPackageList")),
    );
    const logisticsRows = parcelMerged.logisticsRows;
    const anomalyItems = parcelMerged.anomalyItems;
    const pickupScheduledOnly = parcelMerged.pickupScheduledOnlyCount;

    const billMerged = mergeDoudianShippingBillResponses(
      billCap.responses.filter((r) => r.url.includes("QuerySettlementList")),
    );
    const bills = billMerged.bills;

    let newlyPickedUp = parcelMerged.pickedUpCount;
    let newlySigned = parcelMerged.signedCount;
    let anomaliesReported = anomalyItems.length;
    let billsReconciled = bills.length;
    let billsNotFound = 0;

    if (this.opts.cloud) {
      if (logisticsRows.length > 0) {
        const logRes = await this.opts.cloud.invoke<{
          pickupScheduledUpdated?: number;
          shippedUpdated?: number;
          signedUpdated?: number;
        }>("admin.importDouyinLogistics", { rows: logisticsRows });
        newlyPickedUp = logRes.shippedUpdated ?? newlyPickedUp;
        newlySigned = logRes.signedUpdated ?? newlySigned;
      }
      if (anomalyItems.length > 0) {
        const anomRes = await this.opts.cloud.invoke<{ ticketsCreated?: number }>("admin.reportDoudianAnomalies", {
          items: anomalyItems,
        });
        anomaliesReported = anomRes.ticketsCreated ?? anomaliesReported;
      }
      if (bills.length > 0) {
        const billRes = await this.opts.cloud.invoke<{ updatedCount?: number; notFoundTrackingNos?: string[] }>(
          "admin.reconcileDouyinShippingBills",
          { bills },
        );
        billsReconciled = billRes.updatedCount ?? billsReconciled;
        billsNotFound = billRes.notFoundTrackingNos?.length ?? 0;
      }
    }

    return {
      driver: "ego_cdp",
      newlyPickedUp,
      newlySigned,
      pickupScheduledOnly,
      anomaliesReported,
      billsReconciled,
      billsNotFound,
    };
  }

  async prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult> {
    const addrCap = await this.captureEndpoint("addressList", "地址库");
    const addressBook = mergeDoudianAddressBookResponses(addrCap.responses);

    let enrichedAction = action;
    if (action.kind === "verify_delete_3locks" && action.inFlightPackageCount === undefined && action.weaverId && this.opts.cloud) {
      const pre = await this.opts.cloud.invoke<{ inFlightPackageIds?: string[] }>(
        "admin.checkWeaverAddressDeletePreflight",
        {
          userId: action.weaverId,
          ...(this.opts.doudianShopId ? { doudianShopId: this.opts.doudianShopId } : {}),
        },
      );
      enrichedAction = {
        ...action,
        inFlightPackageCount: Array.isArray(pre.inFlightPackageIds) ? pre.inFlightPackageIds.length : null,
      };
    }

    return runWeaverAddressSyncWriter(enrichedAction, {
      transport: this.opts.transport,
      locators: this.locators,
      addressBook,
    });
  }

  /** Fast L2/L3 probe: captures Doudian address book & checks login/captcha status. */
  async probeSessionAndAddressBook(): Promise<{
    authRedirected: boolean;
    captchaDetected: boolean;
    finalUrl: string;
    addressBook: ParsedDoudianAddressBook;
  }> {
    const ep = this.locators.passiveJsonEndpoints.addressList;
    if (!ep) throw new Error("未配置抖店地址库端点 addressList");
    const cap = await this.opts.transport.capturePassiveJson({
      pageUrl: ep.pageUrl,
      urlPatterns: ep.urlPatterns,
      paginate: true,
      maxPages: 10,
      noAutoRecover: true,
    });
    const addressBook = mergeDoudianAddressBookResponses(cap.responses);
    return {
      authRedirected: cap.authRedirected,
      captchaDetected: cap.captchaDetected,
      finalUrl: cap.finalUrl,
      addressBook,
    };
  }

  /** Fast L3 probe: captures recent Doudian aftersale/refund orders to detect collisions before dispatch. */
  async probeActiveAftersalesFast(): Promise<{
    authRedirected: boolean;
    captchaDetected: boolean;
    activeRefundOrderIds: string[];
  }> {
    const ep = this.locators.passiveJsonEndpoints.aftersaleList;
    if (!ep) throw new Error("未配置抖店售后列表端点 aftersaleList");
    const cap = await this.opts.transport.capturePassiveJson({
      pageUrl: ep.pageUrl,
      urlPatterns: ep.urlPatterns,
      paginate: true,
      maxPages: 3,
    });
    const merged = mergeDoudianAftersaleResponses(cap.responses);
    return {
      authRedirected: cap.authRedirected,
      captchaDetected: cap.captchaDetected,
      activeRefundOrderIds: [...new Set(merged.rows.map((r) => r.externalOrderId))],
    };
  }

  /** L4 read-only DOM contract check on Doudian online-post page. */
  async probeOnlinePostDomContract(): Promise<OnlinePostDomProbeResult | null> {
    if (!this.opts.transport.probeOnlinePostDom) return null;
    return this.opts.transport.probeOnlinePostDom({
      locators: this.locators.writers.onlinePost,
    });
  }

  /** Auto-heals a wedged ego lite browser network process (Stage 1 hot NetworkService respawn / Stage 2 background restart). */
  async recoverBrowserNetwork(opts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult | null> {
    if (!this.opts.transport.recoverBrowserNetwork) return null;
    return this.opts.transport.recoverBrowserNetwork(opts);
  }

  /** Automatically cancels an un-picked-up Doudian online-post courier booking on buyer refund confirmation. */
  async cancelScheduledPickup(params: { externalOrderId: string; trackingNo?: string }): Promise<CancelPickupExecutionResult> {
    if (!this.opts.transport.cancelOnlinePostPickup) {
      return { outcome: "cancel_failed", detail: "当前传输层未启用自动取消寄件能力，请人工去抖店取消" };
    }
    return this.opts.transport.cancelOnlinePostPickup({
      externalOrderId: params.externalOrderId,
      trackingNo: params.trackingNo,
      locators: this.locators.writers.onlinePost,
    });
  }

  /**
   * L4 dry-run fill on a real pending order (mode: assist_fill, dryRunReset: true).
   * Strictly NEVER clicks submit (`submitted === false`), verifies 5-lock gates + double snapshot, then resets page.
   */
  async dryRunOnlinePostSingleOrder(params: {
    group: DoudianDispatchGroupItem;
    orderId: string;
    liveRefundedOrderIds: readonly string[];
  }): Promise<{
    ok: boolean;
    orderId: string;
    weaverId: string;
    weaverNo: string;
    doudianAddressAlias: string;
    selectedAddressText: string;
    selectedCarrierText: string;
    estimatedFreightFen: number | null;
    maxFreightFen: number;
    allGatesGreen: boolean;
    blockingReasons: string[];
    submitted: boolean;
    resetDone: boolean;
  }> {
    const liveCfg = this.opts.getLiveConfig?.() ?? {};
    const primaryCarrier = liveCfg.primaryCarrier ?? this.opts.primaryCarrier ?? "韵达快递";
    const fallbackCarrier = liveCfg.fallbackCarrier ?? this.opts.fallbackCarrier ?? "中通快递";
    const maxFreightFen = liveCfg.maxFreightFen ?? this.opts.maxFreightFen ?? 600;
    const groupExcludedCarriers = [...new Set((params.group.packages ?? []).flatMap((p) => p.excludedCarriers ?? []))];

    const exec = await this.opts.transport.executeOnlinePostGroup({
      input: {
        weaverId: params.group.weaverId,
        weaverNo: params.group.weaverNo,
        doudianAddressAlias: params.group.doudianAddressAlias,
        targetOrderIds: [params.orderId],
        primaryCarrier,
        fallbackCarrier,
        blockedCarriers: params.group.blockedCarriers,
        ...(groupExcludedCarriers.length > 0 ? { excludedCarriers: groupExcludedCarriers } : {}),
        preferJdUrgentRelay: params.group.preferJdUrgentRelay,
        maxFreightFen,
        knownRefundedOrderIds: [...params.liveRefundedOrderIds],
        mode: "assist_fill",
        dryRunReset: true,
      },
      locators: this.locators.writers.onlinePost,
    });

    const gate1 = evaluateFourDispatchGates({
      targetOrderIds: [params.orderId],
      selectedOrderIds: exec.firstSnapshot.selectedOrderIds,
      weaverNo: params.group.weaverNo,
      matchedAddressOptions: exec.firstSnapshot.matchedAddressOptions,
      duplicateAddressDetected: exec.firstSnapshot.duplicateAddressDetected,
      verifiedUniqueCount: exec.firstSnapshot.verifiedUniqueAddressCount,
      selectedAddressText: exec.firstSnapshot.selectedAddressText,
      selectedCarrierText: exec.firstSnapshot.selectedCarrierText,
      primaryCarrier,
      fallbackCarrier,
      blockedCarriers: params.group.blockedCarriers,
      ...(groupExcludedCarriers.length > 0 ? { excludedCarriers: groupExcludedCarriers } : {}),
      preferJdUrgentRelay: params.group.preferJdUrgentRelay,
      estimatedFreightFen: exec.firstSnapshot.estimatedFreightFen,
      perPackageFreightFen: exec.firstSnapshot.perPackageFreightFen,
      maxFreightFen,
      blockingAlerts: exec.firstSnapshot.blockingAlerts,
      knownRefundedOrderIds: params.liveRefundedOrderIds,
      rowRefundedOrderIds: exec.firstSnapshot.rowRefundedOrderIds,
    });

    const blockingReasons: string[] = [];
    if (!gate1.allGreen) {
      for (const g of gate1.gates) {
        if (!g.passed && g.detail) blockingReasons.push(g.detail);
      }
    }
    if (exec.secondSnapshot) {
      const gate2 = evaluateFourDispatchGates({
        targetOrderIds: [params.orderId],
        selectedOrderIds: exec.secondSnapshot.selectedOrderIds,
        weaverNo: params.group.weaverNo,
        matchedAddressOptions: exec.secondSnapshot.matchedAddressOptions,
        duplicateAddressDetected: exec.secondSnapshot.duplicateAddressDetected,
        verifiedUniqueCount: exec.secondSnapshot.verifiedUniqueAddressCount,
        selectedAddressText: exec.secondSnapshot.selectedAddressText,
        selectedCarrierText: exec.secondSnapshot.selectedCarrierText,
        primaryCarrier,
        fallbackCarrier,
        blockedCarriers: params.group.blockedCarriers,
        ...(groupExcludedCarriers.length > 0 ? { excludedCarriers: groupExcludedCarriers } : {}),
        preferJdUrgentRelay: params.group.preferJdUrgentRelay,
        estimatedFreightFen: exec.secondSnapshot.estimatedFreightFen,
        perPackageFreightFen: exec.secondSnapshot.perPackageFreightFen,
        maxFreightFen,
        blockingAlerts: exec.secondSnapshot.blockingAlerts,
        knownRefundedOrderIds: params.liveRefundedOrderIds,
        rowRefundedOrderIds: exec.secondSnapshot.rowRefundedOrderIds,
      });
      const dbl = validateDoubleSnapshotEqual(gate1, gate2);
      if (!dbl.valid && dbl.reason) blockingReasons.push(dbl.reason);
    }
    if (exec.submitted) {
      blockingReasons.push("演练安全断言异常：dryRun 触发了提交");
    }

    return {
      ok: blockingReasons.length === 0 && !exec.submitted,
      orderId: params.orderId,
      weaverId: params.group.weaverId,
      weaverNo: params.group.weaverNo,
      doudianAddressAlias: params.group.doudianAddressAlias,
      selectedAddressText: exec.firstSnapshot.selectedAddressText,
      selectedCarrierText: exec.firstSnapshot.selectedCarrierText,
      estimatedFreightFen: exec.firstSnapshot.estimatedFreightFen,
      maxFreightFen,
      allGatesGreen: blockingReasons.length === 0,
      blockingReasons,
      submitted: Boolean(exec.submitted),
      resetDone: Boolean(exec.resetDone),
    };
  }
}
