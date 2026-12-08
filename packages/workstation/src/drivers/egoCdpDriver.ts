import {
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
  type WeaverAddressSyncResult,
} from "@wxtz/shared";
import type { DoudianDispatchGroupItem, OrderFulfillmentCard } from "../../../doudian-copilot/src/core/types.ts";
import { loadEffectiveLocators, type DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { EgoBrowserTransport, PassiveCaptureResult } from "../egoDriver.ts";
import {
  mergeDoudianAddressBookResponses,
  parseDoudianAddressListJson,
  parseDoudianAftersaleListJson,
  parseDoudianOrderSearchListJson,
  parseDoudianParcelCenterJson,
  parseDoudianProductListJson,
  parseDoudianShippingBillJson,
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
  healerUrl?: string;
  healerApiKey?: string;
  overridePath?: string;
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

  constructor(opts: EgoCdpDriverOptions) {
    this.opts = opts;
    this.locators = opts.locators ?? loadEffectiveLocators(opts.overridePath);
  }

  private async captureEndpoint(key: keyof DoudianLocatorsConfig["passiveJsonEndpoints"], label: string) {
    const ep = this.locators.passiveJsonEndpoints[key];
    if (!ep) throw new Error(`未配置抖店旁路采集端点：${String(key)}`);
    const cap = await this.opts.transport.capturePassiveJson({
      pageUrl: ep.pageUrl,
      urlPatterns: ep.urlPatterns,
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

    const products = goodsCap.responses.flatMap((r) => parseDoudianProductListJson(r.body));
    const orders = orderCap.responses.flatMap((r) => parseDoudianOrderSearchListJson(r.body).rows);
    const afterParts = afterCap.responses.map((r) => parseDoudianAftersaleListJson(r.body));
    const aftersalesCount = afterParts.reduce((a, b) => a + b.rows.length, 0);
    const skippedClosedAftersales = afterParts.reduce((a, b) => a + b.skippedClosedCount, 0);
    const unrecognizedAftersales = afterParts.reduce((a, b) => a + b.unrecognizedStatusCount, 0);

    const parcelParts = parcelCap.responses.map((r) => parseDoudianParcelCenterJson(r.body));
    const parcelsCount = parcelParts.reduce((a, b) => a + b.logisticsRows.length, 0);
    const pickupScheduledOnlyCount = parcelParts.reduce((a, b) => a + b.pickupScheduledOnlyCount, 0);
    const pickedUpCount = parcelParts.reduce((a, b) => a + b.pickedUpCount, 0);
    const signedCount = parcelParts.reduce((a, b) => a + b.signedCount, 0);
    const anomaliesCount = parcelParts.reduce((a, b) => a + b.anomalyItems.length, 0);

    const addressBook = mergeDoudianAddressBookResponses(addrCap.responses);

    const billParts = billCap.responses.map((r) => parseDoudianShippingBillJson(r.body));
    const billsCount = billParts.reduce((a, b) => a + b.bills.length, 0);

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
    return cap.responses.flatMap((r) => parseDoudianProductListJson(r.body));
  }

  async createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult> {
    return runProductCloneWriter(spec, {
      transport: this.opts.transport,
      locators: this.locators,
      healerUrl: this.opts.healerUrl,
      healerApiKey: this.opts.healerApiKey,
      overridePath: this.opts.overridePath,
    });
  }

  async syncProductSafeStocks(targets: StockSyncTarget[]): Promise<StockSyncResult> {
    const products = await this.fetchCurrentShelfProducts();
    return runStockDrawerSyncWriter(targets, {
      transport: this.opts.transport,
      locators: this.locators,
      currentProducts: products,
    });
  }

  async pullOrdersAndAftersales(): Promise<OrdersPullResult> {
    const orderCap = await this.captureEndpoint("orderList", "订单列表");
    const afterCap = await this.captureEndpoint("aftersaleList", "售后列表");

    const orderRows = orderCap.responses
      .filter((r) => r.url.includes("/api/order/searchlist"))
      .flatMap((r) => parseDoudianOrderSearchListJson(r.body).rows);

    const afterParsed = afterCap.responses
      .filter((r) => r.url.includes("/after_sale/pc/list"))
      .map((r) => parseDoudianAftersaleListJson(r.body));

    const unrecognized = afterParsed.reduce((a, b) => a + b.unrecognizedStatusCount, 0);
    if (unrecognized > 0) {
      throw new Error(`售后 JSON 含 ${unrecognized} 条未识别状态，按 Fail-Closed 中止自动入库防漏拦退单`);
    }

    const refundRows = afterParsed.flatMap((p) => p.rows);
    const skippedClosedAftersales = afterParsed.reduce((a, b) => a + b.skippedClosedCount, 0);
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
    const liveRefundedOrderIds = afterCap.responses
      .filter((r) => r.url.includes("/after_sale/pc/list"))
      .flatMap((r) => parseDoudianAftersaleListJson(r.body).rows.map((x) => x.externalOrderId));

    const queueRes = await this.opts.cloud.invoke<{ groups: DoudianDispatchGroupItem[] }>(
      "admin.listDoudianDispatchQueue",
      {
        ...(this.opts.doudianShopId ? { doudianShopId: this.opts.doudianShopId } : {}),
        onlyEligibleNow: true,
      },
    );

    const res = await runDispatchWaveWriter(
      {
        transport: this.opts.transport,
        locators: this.locators,
        groups: queueRes.groups ?? [],
        liveRefundedOrderIds,
        primaryCarrier: this.opts.primaryCarrier ?? "韵达快递",
        fallbackCarrier: this.opts.fallbackCarrier ?? "中通快递",
        maxFreightFen: this.opts.maxFreightFen ?? 600,
      },
      opts,
    );

    // 若有成功捕获的运单号，立刻回流至云端（落 pickup_scheduled）
    const logisticsRows: Array<{ externalOrderId: string; trackingNo: string }> = [];
    for (const d of res.details ?? []) {
      if (d.outcome !== "submitted" || !d.trackingNos?.length) continue;
      const g = (queueRes.groups ?? []).find((x) => x.weaverId === d.weaverId);
      const oids = (g?.unscheduledCommaOrderIds || g?.commaOrderIds || "").split(",").map((s) => s.trim()).filter(Boolean);
      for (let i = 0; i < Math.min(oids.length, d.trackingNos.length); i++) {
        logisticsRows.push({ externalOrderId: oids[i]!, trackingNo: d.trackingNos[i]! });
      }
    }
    if (logisticsRows.length > 0) {
      await this.opts.cloud.invoke("admin.importDouyinLogistics", { rows: logisticsRows });
    }
    return res;
  }

  async reconcileParcelsAndBills(): Promise<ParcelsReconcileResult> {
    const parcelCap = await this.captureEndpoint("parcelCenter", "包裹中心");
    const billCap = await this.captureEndpoint("shippingBill", "运费账单");

    const parcelResList = parcelCap.responses
      .filter((r) => r.url.includes("/shopuser/power/getPackageList"))
      .map((r) => parseDoudianParcelCenterJson(r.body));
    const logisticsRows = parcelResList.flatMap((p) => p.logisticsRows);
    const anomalyItems = parcelResList.flatMap((p) => p.anomalyItems);
    const pickupScheduledOnly = parcelResList.reduce((a, b) => a + b.pickupScheduledOnlyCount, 0);

    const billParsed = billCap.responses
      .filter((r) => r.url.includes("QuerySettlementList"))
      .map((r) => parseDoudianShippingBillJson(r.body));
    const bills = billParsed.flatMap((b) => b.bills);

    let newlyPickedUp = parcelResList.reduce((a, b) => a + b.pickedUpCount, 0);
    let newlySigned = parcelResList.reduce((a, b) => a + b.signedCount, 0);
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
}
