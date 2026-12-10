import type { StockSyncResult, StockSyncTarget } from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { EgoBrowserTransport } from "../egoDriver.ts";
import type { ParsedDoudianProduct } from "../jsonParsers.ts";

export interface StockDrawerWriterOptions {
  transport: EgoBrowserTransport;
  locators: DoudianLocatorsConfig;
  currentProducts: readonly ParsedDoudianProduct[];
  /** Only auto-increase shelf stock when sold out (0) or deficit >= minIncreaseDelta (default 3). */
  minIncreaseDelta?: number;
  /** Gentle pacing pause in ms between consecutive fallback SKU drawer updates (default 600; pass 0 to disable). */
  interSkuDelayMs?: number;
  /** S-09: Emergency stop predicate checked before every SKU update. */
  shouldAbort?: () => boolean;
}

/**
 * 产能安全水位 → 抖店免审改库存抽屉执行器：
 * - 紧急下调（防超卖）：只要在架库存 > 安全水位，立即下调；
 * - 温和回补（防售罄掉权重）：在架库存 === 0 或低于安全水位 >= 3 件时自动回补；
 * - 按钮采用 `/^保\s*存$/` 兼容抖店抽屉空格文本，写后校验 readbackStock === targetStock。
 */
export async function runStockDrawerSyncWriter(
  targets: readonly StockSyncTarget[],
  opts: StockDrawerWriterOptions,
): Promise<StockSyncResult> {
  const minInc = opts.minIncreaseDelta ?? 3;
  const bySku = new Map<string, ParsedDoudianProduct>();
  const byProdId = new Map<string, ParsedDoudianProduct>();
  for (const p of opts.currentProducts) {
    if (p.skuCode) bySku.set(p.skuCode.trim().toUpperCase(), p);
    if (p.productId) byProdId.set(p.productId.trim(), p);
  }

  let updated = 0;
  let skippedAligned = 0;
  let attemptedUpdates = 0;
  const interSkuDelayMs = Math.max(0, opts.interSkuDelayMs ?? 600);
  const readbackMismatches: string[] = [];
  const details: StockSyncResult["details"] = [];

  for (const target of targets) {
    if (opts.shouldAbort?.()) break;
    const cleanSku = target.skuCode.trim().toUpperCase();
    const matched = (target.productId ? byProdId.get(target.productId.trim()) : undefined) ?? bySku.get(cleanSku);
    if (!matched && target.currentShelfStock === undefined) {
      details.push({
        skuCode: target.skuCode,
        targetStock: target.targetStock,
        action: "skipped_not_found",
        message: `商品列表 JSON 中未匹配到商家编码 ${target.skuCode}`,
      });
      continue;
    }

    const currentStock = target.currentShelfStock ?? matched!.stockNum;
    const productId = target.productId ?? matched?.productId;
    const allowIncrease = target.allowAutoIncrease !== false;
    const needDown = currentStock > target.targetStock;
    const needUp = allowIncrease && currentStock < target.targetStock && (currentStock === 0 || target.targetStock - currentStock >= minInc);

    if (!needDown && !needUp) {
      skippedAligned++;
      const blockedByWhitelist = !allowIncrease && currentStock < target.targetStock;
      details.push({
        skuCode: target.skuCode,
        ...(productId ? { productId } : {}),
        previousStock: currentStock,
        targetStock: target.targetStock,
        action: "skipped_aligned",
        message: blockedByWhitelist
          ? `非自动补库白名单款式，保持当前在架 ${currentStock}（安全水位 ${target.targetStock}，仅允许超卖应急下调）`
          : `当前在架 ${currentStock} 与安全水位 ${target.targetStock} 已对齐，免改`,
      });
      continue;
    }

    if (attemptedUpdates > 0 && interSkuDelayMs > 0) {
      await new Promise((r) => setTimeout(r, interSkuDelayMs));
      if (opts.shouldAbort?.()) break;
    }
    attemptedUpdates++;

    const res = await opts.transport.executeStockDrawerUpdate({
      skuCode: target.skuCode,
      ...(productId ? { productId } : {}),
      targetStock: target.targetStock,
      locators: opts.locators.writers.stockDrawer,
    });

    if (res.error && /AUTH_EXPIRED|登录已失效|登录失效/i.test(res.error)) {
      throw new Error(/AUTH_EXPIRED/i.test(res.error) ? res.error : `AUTH_EXPIRED: ${res.error}`);
    }
    if (res.error && /CAPTCHA_REQUIRED|滑块|安全验证|verify_center/i.test(res.error)) {
      throw new Error(/CAPTCHA_REQUIRED/i.test(res.error) ? res.error : `CAPTCHA_REQUIRED: ${res.error}`);
    }

    if (res.ok && res.readbackStock === target.targetStock) {
      updated++;
      details.push({
        skuCode: target.skuCode,
        ...(productId ? { productId } : {}),
        previousStock: res.previousStock ?? currentStock,
        targetStock: target.targetStock,
        action: "updated",
        message: `免审抽屉改库存成功：${res.previousStock ?? currentStock} -> ${target.targetStock}`,
      });
    } else {
      const msg = res.error ?? `读回库存 ${res.readbackStock ?? "未知"} !== 目标 ${target.targetStock}`;
      readbackMismatches.push(`${target.skuCode}: ${msg}`);
      details.push({
        skuCode: target.skuCode,
        ...(productId ? { productId } : {}),
        previousStock: currentStock,
        targetStock: target.targetStock,
        action: "mismatch",
        message: msg,
      });
    }
  }

  return {
    driver: "ego_cdp",
    updated,
    skippedAligned,
    readbackMismatches,
    details,
  };
}
