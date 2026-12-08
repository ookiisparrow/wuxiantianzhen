import type {
  ChannelDriverKind,
  DispatchWaveOptions,
  DispatchWaveResult,
  DoudianListingDraftSpec,
  DoudianListingResult,
  OrdersPullResult,
  ParcelsReconcileResult,
  SalesChannelPort,
  StockSyncResult,
  StockSyncTarget,
  WeaverAddressSyncAction,
  WeaverAddressSyncResult,
} from "@wxtz/shared";
import { generateProductImportXlsx, generateStockUpdateXlsx } from "./xlsxFallback.ts";

export interface ChannelRouterOptions {
  activeDriver: ChannelDriverKind;
  egoDriver: SalesChannelPort;
  openApiDriver?: SalesChannelPort;
}

/**
 * 六边形渠道适配器路由（三级防崩）：
 * - Tier 1: `doudian_openapi`（升企业店 + 软著后一键切换接管 80%）；
 * - Tier 2: `ego_cdp`（个体户主力：被动读 JSON + 母版克隆写）；
 * - Tier 3: 写操作异常时自动生成官方 `.xlsx` 兜底（零停机热备）。
 */
export class SalesChannelAdapter implements SalesChannelPort {
  private activeKind: ChannelDriverKind;
  private readonly egoDriver: SalesChannelPort;
  private readonly openApiDriver?: SalesChannelPort;

  constructor(opts: ChannelRouterOptions) {
    this.activeKind = opts.activeDriver;
    this.egoDriver = opts.egoDriver;
    this.openApiDriver = opts.openApiDriver;
  }

  get driverKind(): ChannelDriverKind {
    return this.activeKind;
  }

  setActiveDriver(kind: ChannelDriverKind): void {
    if (kind === "doudian_openapi" && !this.openApiDriver) {
      throw new Error("未配置企业店 OpenAPI 驱动（需填入 appKey / appSecret / accessToken）");
    }
    this.activeKind = kind;
  }

  private current(): SalesChannelPort {
    if (this.activeKind === "doudian_openapi" && this.openApiDriver) {
      return this.openApiDriver;
    }
    return this.egoDriver;
  }

  async createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult> {
    try {
      return await this.current().createProductFromTemplate(spec);
    } catch (err) {
      const fallback = generateProductImportXlsx([spec]);
      return {
        ok: false,
        driver: this.driverKind,
        mode: "XlsxFallback",
        readbackVerified: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
        fallbackXlsxFileName: fallback.fileName,
        warnings: [
          `自动建品受阻（${err instanceof Error ? err.message : String(err)}），已自动降级生成抖店官方批量建品模板 ${fallback.fileName}`,
        ],
      };
    }
  }

  async syncProductSafeStocks(targets: StockSyncTarget[]): Promise<StockSyncResult> {
    try {
      return await this.current().syncProductSafeStocks(targets);
    } catch (err) {
      const fallback = generateStockUpdateXlsx(targets);
      return {
        driver: this.driverKind,
        updated: 0,
        skippedAligned: 0,
        readbackMismatches: [
          `免审改库存受阻（${err instanceof Error ? err.message : String(err)}），可下载官方 .xlsx 兜底模板 ${fallback.fileName}`,
        ],
        details: targets.map((t) => ({
          skuCode: t.skuCode,
          ...(t.productId ? { productId: t.productId } : {}),
          targetStock: t.targetStock,
          action: "xlsx_fallback",
          message: fallback.fileName,
        })),
      };
    }
  }

  pullOrdersAndAftersales(): Promise<OrdersPullResult> {
    return this.current().pullOrdersAndAftersales();
  }

  executeDispatchWave(opts?: DispatchWaveOptions): Promise<DispatchWaveResult> {
    return this.current().executeDispatchWave(opts);
  }

  reconcileParcelsAndBills(): Promise<ParcelsReconcileResult> {
    return this.current().reconcileParcelsAndBills();
  }

  prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult> {
    return this.current().prepareWeaverAddressSync(action);
  }
}
