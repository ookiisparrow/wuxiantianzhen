import type { StockSyncResult, StockSyncTarget } from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import { assertBrowserLockToken, type BrowserLockToken } from "../browserSession.ts";
import { evaluateStockSyncNeed } from "../domainHelpers.ts";
import { toStockWriteOutcome } from "../ego/bookingOutcome.ts";
import { rethrowIfDoudianRiskError } from "../rules/doudianRiskRules.ts";
import type { EgoBrowserTransport } from "../egoDriver.ts";
import type { ParsedDoudianProduct } from "../jsonParsers.ts";

export interface StockDrawerWriterOptions {
  transport: EgoBrowserTransport; locators: DoudianLocatorsConfig;
  lockToken: BrowserLockToken;
  currentProducts: readonly ParsedDoudianProduct[]; minIncreaseDelta?: number;
  interSkuDelayMs?: number; shouldAbort?: () => boolean;
}

export async function runStockDrawerSyncWriter(targets: readonly StockSyncTarget[], opts: StockDrawerWriterOptions): Promise<StockSyncResult> {
  assertBrowserLockToken(opts.lockToken, "runStockDrawerSyncWriter");
  const minInc = opts.minIncreaseDelta ?? 3;
  const bySku = new Map<string, ParsedDoudianProduct>(), byProdId = new Map<string, ParsedDoudianProduct>();
  for (const p of opts.currentProducts) {
    if (p.skuCode) bySku.set(p.skuCode.trim().toUpperCase(), p);
    for (const s of p.skus ?? []) {
      const code = (s.code ?? "").trim().toUpperCase();
      if (code && !bySku.has(code)) bySku.set(code, p);
    }
    if (p.productId) byProdId.set(p.productId.trim(), p);
  }

  let updated = 0, skippedAligned = 0, attempted = 0;
  const interSkuDelayMs = Math.max(0, opts.interSkuDelayMs ?? 600);
  const readbackMismatches: string[] = [];
  const details: StockSyncResult["details"] = [];

  const targetCountByProductId = new Map<string, number>();
  for (const t of targets) {
    const cleanSku = t.skuCode.trim().toUpperCase();
    const m = (t.productId ? byProdId.get(t.productId.trim()) : undefined) ?? bySku.get(cleanSku);
    const pid = (t.productId ?? m?.productId ?? "").trim();
    if (pid) targetCountByProductId.set(pid, (targetCountByProductId.get(pid) ?? 0) + 1);
  }

  for (const target of targets) {
    if (opts.shouldAbort?.()) break;
    const cleanTargetSku = target.skuCode.trim().toUpperCase();
    const matched = (target.productId ? byProdId.get(target.productId.trim()) : undefined) ?? bySku.get(cleanTargetSku);
    const matchedSkuItem = matched?.skus?.find((s) => (s.code ?? "").trim().toUpperCase() === cleanTargetSku);
    if (!matched && target.currentShelfStock === undefined) {
      const msg = `商品列表 JSON 中未匹配到商家编码 ${target.skuCode}`;
      if (target.targetStock === 0) {
        readbackMismatches.push(`${target.skuCode}: ${msg}`);
        details.push({ skuCode: target.skuCode, ...(target.productId ? { productId: target.productId } : {}), targetStock: target.targetStock, action: "mismatch", message: msg });
      } else {
        details.push({ skuCode: target.skuCode, targetStock: target.targetStock, action: "skipped_not_found", message: msg });
      }
      continue;
    }

    const productId = target.productId ?? matched?.productId;
    const targetsSharingProductId = productId ? (targetCountByProductId.get(productId.trim()) ?? 0) : 0;
    const baseDetail = { skuCode: target.skuCode, ...(productId ? { productId } : {}), targetStock: target.targetStock };
    const isUnknownMultiSkuShelfStock =
      target.currentShelfStock === undefined &&
      !matchedSkuItem &&
      ((matched?.skus?.length ?? 0) > 1 || targetsSharingProductId > 1 || matched?.skuCode?.trim().toUpperCase() !== cleanTargetSku);
    if (isUnknownMultiSkuShelfStock && target.allowAutoIncrease === false) {
      const msg = `多规格商品 ${productId ?? target.skuCode} 缺少单规格在架库存且禁止自动补库（allowAutoIncrease=false），拒绝按整品总库存盲改`;
      readbackMismatches.push(`${target.skuCode}: ${msg}`);
      details.push({ ...baseDetail, action: "mismatch", message: msg });
      continue;
    }

    const currentStock = target.currentShelfStock ?? matchedSkuItem?.stockNum ?? matched!.stockNum;
    if (!isUnknownMultiSkuShelfStock) {
      const need = evaluateStockSyncNeed(currentStock, target.targetStock, target.allowAutoIncrease !== false, minInc);
      if (!need.shouldUpdate) {
        skippedAligned++;
        details.push({ ...baseDetail, previousStock: currentStock, action: "skipped_aligned", message: need.skipMessage });
        continue;
      }
    }

    if (attempted > 0 && interSkuDelayMs > 0) {
      await new Promise((r) => setTimeout(r, interSkuDelayMs));
      if (opts.shouldAbort?.()) break;
    }
    attempted++;

    const res = await opts.transport.executeStockDrawerUpdate({
      skuCode: target.skuCode, ...(productId ? { productId } : {}), targetStock: target.targetStock,
      locators: opts.locators.writers.stockDrawer, lockToken: opts.lockToken,
    });
    rethrowIfDoudianRiskError(res.error);

    const writeOutcome = toStockWriteOutcome(res, target.targetStock);
    if (writeOutcome.status === "ok" && writeOutcome.value.readbackStock === target.targetStock) {
      updated++;
      const prev = writeOutcome.value.previousStock ?? currentStock;
      details.push({ ...baseDetail, previousStock: prev, action: "updated", message: `免审抽屉改库存成功：${prev} -> ${target.targetStock}` });
    } else {
      const msg = res.error ?? (writeOutcome.status !== "ok" ? writeOutcome.reason : `读回库存 ${res.readbackStock ?? "未知"} !== 目标 ${target.targetStock}`);
      readbackMismatches.push(`${target.skuCode}: ${msg}`);
      details.push({ ...baseDetail, previousStock: currentStock, action: "mismatch", message: msg });
    }
  }
  return { driver: "ego_cdp", updated, skippedAligned, readbackMismatches, details };
}
