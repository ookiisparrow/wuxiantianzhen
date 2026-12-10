import {
  buildDoudianTemplateCloneUrl,
  validateDoudianListingDraft,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
} from "@wxtz/shared";
import { attemptAriaSelectorHeal, type DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { EgoBrowserTransport } from "../egoDriver.ts";
import { DEFAULT_XLSX_FALLBACK_DIR, generateProductImportXlsx, writeFallbackXlsxToDisk } from "../xlsxFallback.ts";

export interface ProductCloneWriterOptions {
  transport: EgoBrowserTransport;
  locators: DoudianLocatorsConfig;
  healerUrl?: string;
  healerApiKey?: string;
  overridePath?: string;
  screenshotPath?: string;
  fallbackOutputDir?: string;
}

/**
 * 确定性母版克隆建品写执行器：
 * 1) 前置硬预检（15–60 字节标题 + 禁用词 + SKU）；
 * 2) 直达 `?copyid=...&cid=...&entrance=copy` 彻底绕过商品列表页与渠道品诱导弹窗；
 * 3) F-01 全规格写后读回硬断言（标题 + 全部 ERP 商家编码 + 价格/库存），未通过自动降级落盘官方 `.xlsx`。
 */
export async function runProductCloneWriter(
  spec: DoudianListingDraftSpec,
  opts: ProductCloneWriterOptions,
): Promise<DoudianListingResult & { fallbackXlsxFilePath?: string }> {
  const precheck = validateDoudianListingDraft(spec);
  if (!precheck.valid) {
    throw new Error(`建品前置校验拦截：${precheck.errors.join("；")}`);
  }

  const cloneUrl = buildDoudianTemplateCloneUrl(spec.templateProductId, spec.leafCategoryId);
  const execRes = await opts.transport.executeCloneListing({
    cloneUrl,
    spec,
    locators: opts.locators.writers.productClone,
    ...(opts.screenshotPath ? { screenshotPath: opts.screenshotPath } : {}),
  });

  const titleMatched = execRes.readback.title.trim() === spec.title.trim();
  const readbackSkuCodes = execRes.readback.skuCodes.map((c) => c.trim());
  const skuMatched =
    spec.skus.length > 0 &&
    readbackSkuCodes.length === spec.skus.length &&
    spec.skus.every((expected, idx) => readbackSkuCodes[idx] === expected.skuCode.trim());
  const priceMatched =
    execRes.readback.pricesFen.length === spec.skus.length &&
    spec.skus.every((expected, idx) => execRes.readback.pricesFen[idx] === expected.priceFen);
  const stockMatched =
    execRes.readback.stocks.length === spec.skus.length &&
    spec.skus.every((expected, idx) => execRes.readback.stocks[idx] === expected.initialSafeStock);

  const readbackOk = execRes.ok && titleMatched && skuMatched && priceMatched && stockMatched;
  if (!readbackOk) {
    if (execRes.ariaSnapshot && opts.healerUrl) {
      const targetFieldKey = !titleMatched ? "titleInput" : !skuMatched ? "erpCodeInput" : "stockInput";
      const failedSelector =
        targetFieldKey === "titleInput"
          ? opts.locators.writers.productClone.titleInput!
          : targetFieldKey === "erpCodeInput"
            ? opts.locators.writers.productClone.erpCodeInput!
            : opts.locators.writers.productClone.stockInput!;
      await attemptAriaSelectorHeal({
        healerUrl: opts.healerUrl,
        healerApiKey: opts.healerApiKey,
        overridePath: opts.overridePath,
        section: "productClone",
        fieldKey: targetFieldKey,
        failedSelector,
        ariaSnapshot: execRes.ariaSnapshot,
        verifyCandidate: async (candidateSelector) => {
          try {
            const probe = await opts.transport.executeCloneListing({
              cloneUrl,
              spec,
              locators: opts.locators.writers.productClone,
              verifySelectorOnly: { fieldKey: targetFieldKey, candidateSelector },
            });
            return Boolean(probe.ok);
          } catch {
            return false;
          }
        },
      });
    }
    const fallback = generateProductImportXlsx([spec]);
    const filePath = writeFallbackXlsxToDisk(fallback, opts.fallbackOutputDir ?? DEFAULT_XLSX_FALLBACK_DIR);
    return {
      ok: false,
      driver: "ego_cdp",
      mode: "XlsxFallback",
      readbackVerified: execRes.readback,
      fallbackXlsxFileName: fallback.fileName,
      fallbackXlsxFilePath: filePath,
      warnings: [
        ...precheck.warnings,
        `读回硬断言未通过（标题:${titleMatched ? "✓" : "✗"} 全规格商家编码:${skuMatched ? "✓" : "✗"} 价格:${priceMatched ? "✓" : "✗"} 库存:${stockMatched ? "✓" : "✗"}），已生成官方 .xlsx 兜底模板 ${fallback.fileName}（${filePath}）`,
      ],
    };
  }

  return {
    ok: true,
    driver: "ego_cdp",
    mode: execRes.mode,
    ...(execRes.productId ? { productId: execRes.productId } : {}),
    readbackVerified: execRes.readback,
    ...(precheck.warnings.length > 0 ? { warnings: precheck.warnings } : {}),
  };
}
