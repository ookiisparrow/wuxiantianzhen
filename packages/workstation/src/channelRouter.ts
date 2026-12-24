import {
  classifyWorkstationFault,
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
import type { BrowserLockToken } from "./browserSession.ts";
import { errMsg } from "./fsUtils.ts";
import { DEFAULT_XLSX_FALLBACK_DIR, generateProductImportXlsx, generateStockUpdateXlsx, writeFallbackXlsxToDisk } from "./xlsxFallback.ts";

export interface ChannelRouterOptions {
  activeDriver: ChannelDriverKind; egoDriver: SalesChannelPort; openApiDriver?: SalesChannelPort; fallbackOutputDir?: string;
}

export function shouldRethrowWithoutXlsxFallback(err: unknown): boolean {
  const { code } = classifyWorkstationFault(err);
  switch (code) {
    case "DOUDIAN_AUTH_EXPIRED":
    case "DOUDIAN_RISK_CHALLENGE":
    case "DOUDIAN_RATE_LIMITED":
    case "CLOUD_AUTH_EXPIRED":
    case "WRITE_FIREWALL_BLOCKED":
    case "ABORTED":
    case "BIZ_VALIDATION":
    case "CDP_BROWSER_DISCONNECTED":
    case "CDP_EVAL_TIMEOUT":
    case "WORKSTATION_BUSY":
      return true;
    case "TRANSIENT_OR_UNKNOWN":
      return false;
    default: {
      const _exhaustive: never = code;
      return _exhaustive;
    }
  }
}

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

  get driverKind(): ChannelDriverKind { return this.activeKind; }
  getOpenApiBaseUrl(): string | undefined {
    if (this.openApiDriver && "getBaseUrl" in this.openApiDriver && typeof (this.openApiDriver as { getBaseUrl?: unknown }).getBaseUrl === "function") {
      return (this.openApiDriver as { getBaseUrl: () => string }).getBaseUrl();
    }
    return undefined;
  }
  setOpenApiShouldAbort(fn: (() => boolean) | undefined): void {
    if (this.openApiDriver && "setShouldAbort" in this.openApiDriver && typeof (this.openApiDriver as { setShouldAbort?: unknown }).setShouldAbort === "function") {
      (this.openApiDriver as { setShouldAbort: (f: (() => boolean) | undefined) => void }).setShouldAbort(fn);
    }
  }
  setActiveDriver(kind: ChannelDriverKind): void {
    if (kind === "doudian_openapi" && !this.openApiDriver) throw new Error("未配置企业店 OpenAPI 驱动（需填入 appKey / appSecret / accessToken）");
    this.activeKind = kind;
  }
  private current(): SalesChannelPort { return this.activeKind === "doudian_openapi" && this.openApiDriver ? this.openApiDriver : this.egoDriver; }

  async createProductFromTemplate(spec: DoudianListingDraftSpec, opts?: { lockToken?: BrowserLockToken }): Promise<DoudianListingResult & { fallbackXlsxFilePath?: string }> {
    const precheck = validateDoudianListingDraft(spec);
    if (!precheck.valid) throw new Error(`建品前置校验拦截：${precheck.errors.join("；")}`);
    try {
      const cur = this.current() as SalesChannelPort & {
        createProductFromTemplate(s: DoudianListingDraftSpec, o?: { lockToken?: BrowserLockToken }): Promise<DoudianListingResult>;
      };
      return await cur.createProductFromTemplate(spec, opts);
    }
    catch (err) {
      if (shouldRethrowWithoutXlsxFallback(err)) throw err;
      const fallback = generateProductImportXlsx([spec]);
      const filePath = writeFallbackXlsxToDisk(fallback, this.fallbackOutputDir);
      return {
        ok: false, driver: this.driverKind, mode: "XlsxFallback",
        readbackVerified: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
        fallbackXlsxFileName: fallback.fileName, fallbackXlsxFilePath: filePath,
        warnings: [`自动建品受阻（${errMsg(err)}），已自动降级生成抖店官方批量建品模板 ${fallback.fileName}（${filePath}）`],
      };
    }
  }

  async syncProductSafeStocks(targets: StockSyncTarget[], opts?: { lockToken?: BrowserLockToken }): Promise<StockSyncResult & { fallbackXlsxFileName?: string; fallbackXlsxFilePath?: string }> {
    try {
      const cur = this.current() as SalesChannelPort & {
        syncProductSafeStocks(t: StockSyncTarget[], o?: { lockToken?: BrowserLockToken }): Promise<StockSyncResult>;
      };
      return await cur.syncProductSafeStocks(targets, opts);
    }
    catch (err) {
      if (shouldRethrowWithoutXlsxFallback(err)) throw err;
      const fallback = generateStockUpdateXlsx(targets);
      const filePath = writeFallbackXlsxToDisk(fallback, this.fallbackOutputDir);
      return {
        driver: this.driverKind, updated: 0, skippedAligned: 0,
        fallbackXlsxFileName: fallback.fileName, fallbackXlsxFilePath: filePath,
        readbackMismatches: [`免审改库存受阻（${errMsg(err)}），可下载官方 .xlsx 兜底模板 ${fallback.fileName}（${filePath}）`],
        details: targets.map((t) => ({ skuCode: t.skuCode, ...(t.productId ? { productId: t.productId } : {}), targetStock: t.targetStock, action: "xlsx_fallback", message: filePath })),
      };
    }
  }

  pullOrdersAndAftersales(opts?: { lockToken?: BrowserLockToken }): Promise<OrdersPullResult> {
    const cur = this.current() as SalesChannelPort & {
      pullOrdersAndAftersales(o?: { lockToken?: BrowserLockToken }): Promise<OrdersPullResult>;
    };
    return cur.pullOrdersAndAftersales(opts);
  }
  executeDispatchWave(opts?: DispatchWaveOptions): Promise<DispatchWaveResult> { return this.current().executeDispatchWave(opts); }
  reconcileParcelsAndBills(opts?: { lockToken?: BrowserLockToken }): Promise<ParcelsReconcileResult> {
    const cur = this.current() as SalesChannelPort & {
      reconcileParcelsAndBills(o?: { lockToken?: BrowserLockToken }): Promise<ParcelsReconcileResult>;
    };
    return cur.reconcileParcelsAndBills(opts);
  }
  prepareWeaverAddressSync(action: WeaverAddressSyncAction, opts?: { lockToken?: BrowserLockToken }): Promise<WeaverAddressSyncResult> {
    const cur = this.current() as SalesChannelPort & {
      prepareWeaverAddressSync(a: WeaverAddressSyncAction, o?: { lockToken?: BrowserLockToken }): Promise<WeaverAddressSyncResult>;
    };
    return cur.prepareWeaverAddressSync(action, opts);
  }
}
