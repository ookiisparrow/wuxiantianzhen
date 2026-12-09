import {
  AppError,
  ERROR_CODES,
  isAuthExpiredError,
  validateDoudianListingDraft,
  type ChannelDriverKind,
  type DispatchWaveOptions,
  type DispatchWaveResult,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type SalesChannelPort,
  type StockSyncResult,
  type StockSyncTarget,
  type WeaverAddressSyncAction,
  type WeaverAddressSyncResult,
} from "@wxtz/shared";
import {
  DEFAULT_XLSX_FALLBACK_DIR,
  generateProductImportXlsx,
  generateStockUpdateXlsx,
  writeFallbackXlsxToDisk,
} from "./xlsxFallback.ts";

export interface ChannelRouterOptions {
  activeDriver: ChannelDriverKind;
  egoDriver: SalesChannelPort;
  openApiDriver?: SalesChannelPort;
  fallbackOutputDir?: string;
}

export function shouldRethrowWithoutXlsxFallback(err: unknown): boolean {
  if (isAuthExpiredError(err)) return true;
  if (err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR) return true;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (/CAPTCHA_REQUIRED|滑块|安全验证/i.test(msg)) return true;
  if (/建品前置校验拦截|违禁|禁用词|合规红线|低于成本底线|低于 BOM 核算材料费|商家编码.*非法|商品标题.*字节/i.test(msg)) {
    return true;
  }
  return false;
}

/**
 * 六边形渠道适配器路由（三级防崩）：
 * - Tier 1: `doudian_openapi`（升企业店 + 软著后一键切换接管 80%）；
 * - Tier 2: `ego_cdp`（个体户主力：被动读 JSON + 母版克隆写）；
 * - Tier 3: 写操作异常时自动生成官方 `.xlsx` 兜底（零停机热备）；登录/验证码/合规校验错误直接上抛触发熔断。
 */
export class SalesChannelAdapter implements SalesChannelPort {
  private activeKind: ChannelDriverKind;
  private readonly egoDriver: SalesChannelPort;
  private readonly openApiDriver?: SalesChannelPort;
  private readonly fallbackOutputDir: string;

  constructor(opts: ChannelRouterOptions) {
    this.activeKind = opts.activeDriver;
    this.egoDriver = opts.egoDriver;
    this.openApiDriver = opts.openApiDriver;
    this.fallbackOutputDir = opts.fallbackOutputDir ?? DEFAULT_XLSX_FALLBACK_DIR;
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

  async createProductFromTemplate(
    spec: DoudianListingDraftSpec,
  ): Promise<DoudianListingResult & { fallbackXlsxFilePath?: string }> {
    const precheck = validateDoudianListingDraft(spec);
    if (!precheck.valid) {
      throw new Error(`建品前置校验拦截：${precheck.errors.join("；")}`);
    }
    try {
      return await this.current().createProductFromTemplate(spec);
    } catch (err) {
      if (shouldRethrowWithoutXlsxFallback(err)) throw err;
      const fallback = generateProductImportXlsx([spec]);
      const filePath = writeFallbackXlsxToDisk(fallback, this.fallbackOutputDir);
      return {
        ok: false,
        driver: this.driverKind,
        mode: "XlsxFallback",
        readbackVerified: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
        fallbackXlsxFileName: fallback.fileName,
        fallbackXlsxFilePath: filePath,
        warnings: [
          `自动建品受阻（${err instanceof Error ? err.message : String(err)}），已自动降级生成抖店官方批量建品模板 ${fallback.fileName}（${filePath}）`,
        ],
      };
    }
  }

  async syncProductSafeStocks(
    targets: StockSyncTarget[],
  ): Promise<StockSyncResult & { fallbackXlsxFileName?: string; fallbackXlsxFilePath?: string }> {
    try {
      return await this.current().syncProductSafeStocks(targets);
    } catch (err) {
      if (shouldRethrowWithoutXlsxFallback(err)) throw err;
      const fallback = generateStockUpdateXlsx(targets);
      const filePath = writeFallbackXlsxToDisk(fallback, this.fallbackOutputDir);
      return {
        driver: this.driverKind,
        updated: 0,
        skippedAligned: 0,
        fallbackXlsxFileName: fallback.fileName,
        fallbackXlsxFilePath: filePath,
        readbackMismatches: [
          `免审改库存受阻（${err instanceof Error ? err.message : String(err)}），可下载官方 .xlsx 兜底模板 ${fallback.fileName}（${filePath}）`,
        ],
        details: targets.map((t) => ({
          skuCode: t.skuCode,
          ...(t.productId ? { productId: t.productId } : {}),
          targetStock: t.targetStock,
          action: "xlsx_fallback",
          message: filePath,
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
