import {
  buildDoudianTemplateCloneUrl,
  validateDoudianListingDraft,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
} from "@wxtz/shared";
import { attemptAriaSelectorHeal, loadEffectiveLocators, type DoudianLocatorsConfig } from "../ariaHealer.ts";
import { assertBrowserLockToken, type BrowserLockToken } from "../browserSession.ts";
import type { EgoBrowserTransport } from "../egoDriver.ts";
import { errMsg } from "../fsUtils.ts";
import { rethrowIfDoudianRiskError } from "../rules/doudianRiskRules.ts";
import { DEFAULT_XLSX_FALLBACK_DIR, generateProductImportXlsx, writeFallbackXlsxToDisk } from "../xlsxFallback.ts";

export interface ProductCloneWriterOptions {
  transport: EgoBrowserTransport; locators: DoudianLocatorsConfig; lockToken: BrowserLockToken;
  cloud?: { invoke(action: "admin.bindStyleDoudianProduct", payload: { skuCode: string; doudianProductId: string }): Promise<unknown> };
  healerUrl?: string; healerApiKey?: string; overridePath?: string; screenshotPath?: string; fallbackOutputDir?: string;
}

export async function runProductCloneWriter(
  spec: DoudianListingDraftSpec,
  opts: ProductCloneWriterOptions,
): Promise<DoudianListingResult & { fallbackXlsxFilePath?: string }> {
  assertBrowserLockToken(opts.lockToken, "runProductCloneWriter");
  const precheck = validateDoudianListingDraft(spec);
  if (!precheck.valid) throw new Error(`建品前置校验拦截：${precheck.errors.join("；")}`);

  const cloneUrl = buildDoudianTemplateCloneUrl(spec.templateProductId, spec.leafCategoryId);
  const evalReadback = (res: Awaited<ReturnType<EgoBrowserTransport["executeCloneListing"]>>) => {
    const rb = res.readback;
    const titleMatched = rb.title.trim() === spec.title.trim();
    const skuMatched = spec.skus.length > 0 && rb.skuCodes.length === spec.skus.length && spec.skus.every((s, i) => rb.skuCodes[i]?.trim() === s.skuCode.trim());
    const priceMatched = rb.pricesFen.length === spec.skus.length && spec.skus.every((s, i) => rb.pricesFen[i] === s.priceFen);
    const stockMatched = rb.stocks.length === spec.skus.length && spec.skus.every((s, i) => rb.stocks[i] === s.initialSafeStock);
    const shipModeMatched = spec.shipMode.kind === "presale"
      ? (rb.shipModeKind === "presale" && rb.presaleDays === spec.shipMode.days && spec.shipMode.days >= 2 && spec.shipMode.days <= 14)
      : (rb.shipModeKind === undefined || rb.shipModeKind === "spot");
    return {
      rb, titleMatched, skuMatched, priceMatched, stockMatched, shipModeMatched,
      allOk: Boolean(res.ok && titleMatched && skuMatched && priceMatched && stockMatched && shipModeMatched),
    };
  };

  let execRes = await opts.transport.executeCloneListing({
    cloneUrl, spec, locators: opts.locators.writers.productClone, lockToken: opts.lockToken, ...(opts.screenshotPath ? { screenshotPath: opts.screenshotPath } : {}),
  });
  rethrowIfDoudianRiskError(execRes.error);
  let check = evalReadback(execRes);

  if (!check.allOk && execRes.ariaSnapshot && opts.healerUrl) {
    const targetFieldKey = !check.titleMatched ? "titleInput" : !check.skuMatched ? "erpCodeInput" : "stockInput";
    const healed = await attemptAriaSelectorHeal({
      healerUrl: opts.healerUrl, healerApiKey: opts.healerApiKey, overridePath: opts.overridePath,
      section: "productClone", fieldKey: targetFieldKey, failedSelector: opts.locators.writers.productClone[targetFieldKey]!,
      ariaSnapshot: execRes.ariaSnapshot,
      verifyCandidate: async (candidateSelector) => {
        try {
          return Boolean((await opts.transport.executeCloneListing({ cloneUrl, spec, locators: opts.locators.writers.productClone, lockToken: opts.lockToken, verifySelectorOnly: { fieldKey: targetFieldKey, candidateSelector } })).ok);
        } catch (err) { console.warn(`[productCloneWriter] verifyCandidate failed: ${errMsg(err)}`); return false; }
      },
    });
    if (healed.healed && healed.selector) {
      const nextLoc = opts.overridePath
        ? loadEffectiveLocators(opts.overridePath).writers.productClone
        : { ...opts.locators.writers.productClone, [targetFieldKey]: healed.selector };
      execRes = await opts.transport.executeCloneListing({
        cloneUrl, spec, locators: nextLoc, lockToken: opts.lockToken, ...(opts.screenshotPath ? { screenshotPath: opts.screenshotPath } : {}),
      });
      rethrowIfDoudianRiskError(execRes.error);
      check = evalReadback(execRes);
    }
  }

  if (!check.allOk) {
    const { rb, titleMatched, skuMatched, priceMatched, stockMatched, shipModeMatched } = check;
    const fallback = generateProductImportXlsx([spec]);
    const filePath = writeFallbackXlsxToDisk(fallback, opts.fallbackOutputDir ?? DEFAULT_XLSX_FALLBACK_DIR);
    return {
      ok: false, driver: "ego_cdp", mode: "XlsxFallback", readbackVerified: rb,
      fallbackXlsxFileName: fallback.fileName, fallbackXlsxFilePath: filePath,
      warnings: [
        ...precheck.warnings,
        ...(execRes.warnings ?? []),
        `读回硬断言未通过（标题:${titleMatched ? "✓" : "✗"} 全规格商家编码:${skuMatched ? "✓" : "✗"} 价格:${priceMatched ? "✓" : "✗"} 库存:${stockMatched ? "✓" : "✗"} 发货模式/预售天数:${shipModeMatched ? "✓" : "✗"}），已生成官方 .xlsx 兜底模板 ${fallback.fileName}（${filePath}）`,
      ],
    };
  }
  const extraWarnings = [...precheck.warnings];
  if (execRes.productId && opts.cloud) {
    const skusToBind = [...new Set([spec.skuCode, ...spec.skus.map((s) => s.skuCode)].map((s) => s.trim()).filter(Boolean))];
    for (const skuCode of skusToBind) {
      try {
        await opts.cloud.invoke("admin.bindStyleDoudianProduct", { skuCode, doudianProductId: execRes.productId });
      } catch (err) {
        const msg = `自动绑定款式 ${skuCode} 抖店商品 ID (${execRes.productId}) 失败：${errMsg(err)}`;
        console.warn(`[productCloneWriter] ${msg}`);
        extraWarnings.push(msg);
      }
    }
  }
  return {
    ok: true, driver: "ego_cdp", mode: execRes.mode, ...(execRes.productId ? { productId: execRes.productId } : {}),
    readbackVerified: check.rb, ...(extraWarnings.length > 0 ? { warnings: extraWarnings } : {}),
  };
}
