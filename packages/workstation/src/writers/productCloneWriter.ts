import {
  buildDoudianTemplateCloneUrl,
  validateDoudianListingDraft,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
} from "@wxtz/shared";
import { attemptAriaSelectorHeal, loadEffectiveLocators, type DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { EgoBrowserTransport } from "../egoDriver.ts";
import { DEFAULT_XLSX_FALLBACK_DIR, generateProductImportXlsx, writeFallbackXlsxToDisk } from "../xlsxFallback.ts";

const AUTH_RISK_ERROR_RE = /AUTH_EXPIRED|auth_login_page|auth_redirected|auth_html_response|login_code_1|biz_code_(?:10005|10008|80200|80302)|http_401|登录已失效|登录失效|登录已过期/i;
const CAPTCHA_RISK_ERROR_RE = /CAPTCHA_REQUIRED|安全验证|验证码|滑块|CAPTCHA|verify_center|vc_is_render|verify_data|need_verify|verify_type_|captcha_html_response|bdturing|\bbiz_code_400012\b|http_429|http_403/i;

function rethrowCloneRiskError(error?: string): void {
  if (!error) return;
  if (AUTH_RISK_ERROR_RE.test(error)) {
    throw new Error(/AUTH_EXPIRED/i.test(error) ? error : `AUTH_EXPIRED: ${error}`);
  }
  if (CAPTCHA_RISK_ERROR_RE.test(error)) {
    throw new Error(/CAPTCHA_REQUIRED/i.test(error) ? error : `CAPTCHA_REQUIRED: ${error}`);
  }
}

export interface ProductCloneWriterOptions {
  transport: EgoBrowserTransport; locators: DoudianLocatorsConfig;
  healerUrl?: string; healerApiKey?: string; overridePath?: string; screenshotPath?: string; fallbackOutputDir?: string;
}

export async function runProductCloneWriter(
  spec: DoudianListingDraftSpec,
  opts: ProductCloneWriterOptions,
): Promise<DoudianListingResult & { fallbackXlsxFilePath?: string }> {
  const precheck = validateDoudianListingDraft(spec);
  if (!precheck.valid) throw new Error(`建品前置校验拦截：${precheck.errors.join("；")}`);

  const cloneUrl = buildDoudianTemplateCloneUrl(spec.templateProductId, spec.leafCategoryId);
  const evalReadback = (res: Awaited<ReturnType<EgoBrowserTransport["executeCloneListing"]>>) => {
    const rb = res.readback;
    const titleMatched = rb.title.trim() === spec.title.trim();
    const skuMatched = spec.skus.length > 0 && rb.skuCodes.length === spec.skus.length && spec.skus.every((s, i) => rb.skuCodes[i]?.trim() === s.skuCode.trim());
    const priceMatched = rb.pricesFen.length === spec.skus.length && spec.skus.every((s, i) => rb.pricesFen[i] === s.priceFen);
    const stockMatched = rb.stocks.length === spec.skus.length && spec.skus.every((s, i) => rb.stocks[i] === s.initialSafeStock);
    return { rb, titleMatched, skuMatched, priceMatched, stockMatched, allOk: Boolean(res.ok && titleMatched && skuMatched && priceMatched && stockMatched) };
  };

  let execRes = await opts.transport.executeCloneListing({
    cloneUrl, spec, locators: opts.locators.writers.productClone, ...(opts.screenshotPath ? { screenshotPath: opts.screenshotPath } : {}),
  });
  rethrowCloneRiskError(execRes.error);
  let check = evalReadback(execRes);

  if (!check.allOk && execRes.ariaSnapshot && opts.healerUrl) {
    const targetFieldKey = !check.titleMatched ? "titleInput" : !check.skuMatched ? "erpCodeInput" : "stockInput";
    const healed = await attemptAriaSelectorHeal({
      healerUrl: opts.healerUrl, healerApiKey: opts.healerApiKey, overridePath: opts.overridePath,
      section: "productClone", fieldKey: targetFieldKey, failedSelector: opts.locators.writers.productClone[targetFieldKey]!,
      ariaSnapshot: execRes.ariaSnapshot,
      verifyCandidate: async (candidateSelector) => {
        try {
          return Boolean((await opts.transport.executeCloneListing({ cloneUrl, spec, locators: opts.locators.writers.productClone, verifySelectorOnly: { fieldKey: targetFieldKey, candidateSelector } })).ok);
        } catch { return false; }
      },
    });
    if (healed.healed && healed.selector) {
      const nextLoc = opts.overridePath
        ? loadEffectiveLocators(opts.overridePath).writers.productClone
        : { ...opts.locators.writers.productClone, [targetFieldKey]: healed.selector };
      execRes = await opts.transport.executeCloneListing({
        cloneUrl, spec, locators: nextLoc, ...(opts.screenshotPath ? { screenshotPath: opts.screenshotPath } : {}),
      });
      rethrowCloneRiskError(execRes.error);
      check = evalReadback(execRes);
    }
  }

  if (!check.allOk) {
    const { rb, titleMatched, skuMatched, priceMatched, stockMatched } = check;
    const fallback = generateProductImportXlsx([spec]);
    const filePath = writeFallbackXlsxToDisk(fallback, opts.fallbackOutputDir ?? DEFAULT_XLSX_FALLBACK_DIR);
    return {
      ok: false, driver: "ego_cdp", mode: "XlsxFallback", readbackVerified: rb,
      fallbackXlsxFileName: fallback.fileName, fallbackXlsxFilePath: filePath,
      warnings: [
        ...precheck.warnings,
        `读回硬断言未通过（标题:${titleMatched ? "✓" : "✗"} 全规格商家编码:${skuMatched ? "✓" : "✗"} 价格:${priceMatched ? "✓" : "✗"} 库存:${stockMatched ? "✓" : "✗"}），已生成官方 .xlsx 兜底模板 ${fallback.fileName}（${filePath}）`,
      ],
    };
  }
  return {
    ok: true, driver: "ego_cdp", mode: execRes.mode, ...(execRes.productId ? { productId: execRes.productId } : {}),
    readbackVerified: check.rb, ...(precheck.warnings.length > 0 ? { warnings: precheck.warnings } : {}),
  };
}
