import {
  buildDoudianTemplateCloneUrl,
  validateDoudianListingDraft,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
} from "@wxtz/shared";
import { attemptAriaSelectorHeal, type DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { EgoBrowserTransport } from "../egoDriver.ts";
import { generateProductImportXlsx } from "../xlsxFallback.ts";

export interface ProductCloneWriterOptions {
  transport: EgoBrowserTransport;
  locators: DoudianLocatorsConfig;
  healerUrl?: string;
  healerApiKey?: string;
  overridePath?: string;
  screenshotPath?: string;
}

/**
 * 确定性母版克隆建品写执行器：
 * 1) 前置硬预检（15–60 字节标题 + 禁用词 + SKU）；
 * 2) 直达 `?copyid=...&cid=...&entrance=copy` 彻底绕过商品列表页与渠道品诱导弹窗；
 * 3) 3 重写后读回硬断言（标题 + ERP 商家编码 + 价格/库存），未通过自动降级官方 `.xlsx`。
 */
export async function runProductCloneWriter(
  spec: DoudianListingDraftSpec,
  opts: ProductCloneWriterOptions,
): Promise<DoudianListingResult> {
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

  const expectedPrimary = spec.skus[0]!;
  const titleMatched = execRes.readback.title.trim() === spec.title.trim();
  const skuMatched = execRes.readback.skuCodes.some((c) => c.trim() === expectedPrimary.skuCode.trim());
  const priceMatched =
    execRes.readback.pricesFen.length > 0 &&
    execRes.readback.pricesFen.some((p) => p === expectedPrimary.priceFen);
  const stockMatched =
    execRes.readback.stocks.length > 0 &&
    execRes.readback.stocks.some((s) => s === expectedPrimary.initialSafeStock);

  const readbackOk = execRes.ok && titleMatched && skuMatched && priceMatched && stockMatched;
  if (!readbackOk) {
    if (execRes.ariaSnapshot && opts.healerUrl) {
      await attemptAriaSelectorHeal({
        healerUrl: opts.healerUrl,
        healerApiKey: opts.healerApiKey,
        overridePath: opts.overridePath,
        section: "productClone",
        fieldKey: !titleMatched ? "titleInput" : !skuMatched ? "erpCodeInput" : "stockInput",
        failedSelector: !titleMatched
          ? opts.locators.writers.productClone.titleInput!
          : opts.locators.writers.productClone.erpCodeInput!,
        ariaSnapshot: execRes.ariaSnapshot,
        verifyCandidate: async () => false,
      });
    }
    const fallback = generateProductImportXlsx([spec]);
    return {
      ok: false,
      driver: "ego_cdp",
      mode: "XlsxFallback",
      readbackVerified: execRes.readback,
      fallbackXlsxFileName: fallback.fileName,
      warnings: [
        ...precheck.warnings,
        `读回硬断言未通过（标题:${titleMatched ? "✓" : "✗"} 商家编码:${skuMatched ? "✓" : "✗"} 价格:${priceMatched ? "✓" : "✗"} 库存:${stockMatched ? "✓" : "✗"}），已生成官方 .xlsx 兜底模板 ${fallback.fileName}`,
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
