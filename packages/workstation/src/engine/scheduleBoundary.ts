import {
  DEFAULT_RECONCILE_TIME_CST,
  PICKUP_OPEN_HHMM_CST,
  computeTaxBrakeSafeStock,
  formatCstHm,
  isUrgentRelayAllowed,
  isWithinPickupHoursCst,
  loadStagingDoudianAllowlistFromEnv,
  type DoudianDispatchGroupItem,
  type StockSyncTarget,
} from "@wxtz/shared";
import { isUrgentDispatchGroup } from "../domainHelpers.ts";
import { errMsg } from "../fsUtils.ts";
import { DOUDIAN_CLOCK_SKEW_HEADROOM_SEC } from "../rules/doudianRiskRules.ts";

export const MAX_EXPORT_LOOKBACK_DAYS = 30;

export function computeExportWindowSec(nowMs: number, lookbackDays?: number): { startSec: number; endSec: number } {
  const days = Math.max(1, Math.min(MAX_EXPORT_LOOKBACK_DAYS, Math.floor(lookbackDays ?? 7)));
  const endSec = Math.floor(nowMs / 1000) + DOUDIAN_CLOCK_SKEW_HEADROOM_SEC;
  const startSec = endSec - days * 86400;
  return { startSec, endSec };
}

export function shouldRunAutoReshipAt(nowMs: number): boolean {
  return isWithinPickupHoursCst(nowMs);
}

export function shouldMarkReconcileDayDone(doneMs: number, reconcileTimeCst?: string): boolean {
  const targetHm = reconcileTimeCst ?? DEFAULT_RECONCILE_TIME_CST;
  return formatCstHm(doneMs) >= targetHm;
}

export function isUrgentGroupEligibleNow(group: DoudianDispatchGroupItem, nowMs: number): boolean {
  if (group.blockedReason || !isUrgentDispatchGroup(group, nowMs)) return false;
  const pkgs = group.packages ?? [];
  if (pkgs.length === 0) return isUrgentRelayAllowed(nowMs, nowMs);
  const timed = pkgs.filter((p) => typeof p.dispatchEligibleAt === "number" && Number.isFinite(p.dispatchEligibleAt));
  if (timed.length === 0) return isUrgentRelayAllowed(nowMs, nowMs);
  return timed.some((p) => isUrgentRelayAllowed(nowMs, p.dispatchEligibleAt!));
}

export interface DailyRelayPlanInput {
  nowMs: number;
  dateKey: string;
  yesterdayDateKey: string;
  hm: string;
  dispatchTime: string;
  hasWalLock: boolean;
  isConfirmOnce: boolean;
  isAssistFill: boolean;
  maxDailySlotFailures: number;
  urgentRelayIntervalMs: number;
  lastUrgentRelayCheckAt: number;
  dailySuccessDateKeys: { morning_dispatch?: string; dispatch?: string };
  dailyAnnouncedDateKeys: { dispatch?: string };
  dispatchSlotFailures?: { dateKey: string; failures: number };
  missedCatchupFailures: { dateKey: string; count: number };
  missedCatchupNextRetryAt: number;
  lastMissedAnnouncedDateKey?: string;
  lastMissedCatchupDateKey?: string;
  urgentRelayFailures: { dateKey: string; count: number; nextRetryAt: number };
}

export function evaluateDailyRelayPlan(p: DailyRelayPlanInput): {
  shouldCheckMissedCatchup: boolean;
  shouldCheckUrgentRelay: boolean;
} {
  const dispatchExhaustedToday =
    p.dispatchSlotFailures?.dateKey === p.dateKey && p.dispatchSlotFailures.failures >= p.maxDailySlotFailures;
  const catchupExhaustedToday =
    p.missedCatchupFailures.dateKey === p.dateKey && p.missedCatchupFailures.count >= p.maxDailySlotFailures;
  const catchupAlreadyDone =
    p.isConfirmOnce || p.isAssistFill
      ? p.lastMissedAnnouncedDateKey === p.dateKey || p.lastMissedCatchupDateKey === p.dateKey
      : p.lastMissedCatchupDateKey === p.dateKey;
  const shouldCheckMissedCatchup =
    !p.hasWalLock &&
    !dispatchExhaustedToday &&
    !catchupExhaustedToday &&
    p.hm >= PICKUP_OPEN_HHMM_CST &&
    p.hm < p.dispatchTime &&
    p.dailySuccessDateKeys.morning_dispatch !== p.dateKey &&
    p.dailySuccessDateKeys.dispatch !== p.yesterdayDateKey &&
    p.dailySuccessDateKeys.dispatch !== p.dateKey &&
    !catchupAlreadyDone &&
    p.nowMs >= p.missedCatchupNextRetryAt &&
    !(p.isConfirmOnce && p.dailyAnnouncedDateKeys.dispatch === p.dateKey);
  const urgentExhaustedOrBackoff =
    p.urgentRelayFailures.dateKey === p.dateKey &&
    (p.urgentRelayFailures.count >= p.maxDailySlotFailures || p.nowMs < p.urgentRelayFailures.nextRetryAt);
  const nextUrgentPollAt = p.lastUrgentRelayCheckAt === 0 ? p.nowMs : p.lastUrgentRelayCheckAt + p.urgentRelayIntervalMs;
  const shouldCheckUrgentRelay =
    !p.hasWalLock &&
    !dispatchExhaustedToday &&
    !urgentExhaustedOrBackoff &&
    isUrgentRelayAllowed(p.nowMs, nextUrgentPollAt);
  return { shouldCheckMissedCatchup, shouldCheckUrgentRelay };
}

export function buildHotFolderErrorAlert(errors: readonly string[]): { title: string; detail: string } {
  const detail = `热文件夹扫描存在 ${errors.length} 条错误：${errors.slice(0, 3).join("；")}`;
  return { title: "表格热文件夹解析或入库失败", detail };
}

export async function resolveSafeStockCloudSettings<TSettings>(params: {
  syncCloudSettings: () => Promise<TSettings | null>;
  cachedSettings: TSettings | undefined;
  isRiskOrAuthError: (err: unknown) => boolean;
  onTransientFallback: (msg: string) => void;
}): Promise<TSettings | null> {
  try {
    return (await params.syncCloudSettings()) ?? params.cachedSettings ?? null;
  } catch (err) {
    if (params.isRiskOrAuthError(err)) throw err;
    const msg = errMsg(err);
    if (!params.cachedSettings) {
      throw new Error(`同步云端安全库存配置失败且无本地缓存，按 Fail-Closed 中止本次库存校准：${msg}`);
    }
    params.onTransientFallback(`安全库存巡航拉取云端配置失败，沿用本地缓存配置继续校准：${msg}`);
    return params.cachedSettings;
  }
}

export interface SafeStockPlanEntry {
  readyStock: number;
  craftCapacity: number;
  totalSafeQty: number;
  taxBrake?: { brakeLevel?: string; reason?: string; adjustedSafeQty?: number };
}

export function computeSafeStockCruiseTargets(params: {
  plan: Record<string, SafeStockPlanEntry> | null | undefined;
  assets: {
    styles?: Array<{ _id: string; doudianProductId?: string; autoSyncDoudianStock?: boolean }>;
    products?: Array<{ skuCode: string; priceFen: number }>;
  } | null | undefined;
  currentMonthSalesFen: number;
  legalEntityId?: "sole_prop" | "ltd";
  warnThresholdFen?: number;
  hardStopFen?: number;
  shareWeights?: Record<string, number>;
}): { targets: StockSyncTarget[]; brakeHitReason?: string } {
  const priceBySku = new Map(
    (params.assets?.products ?? [])
      .filter((p) => p.skuCode && p.priceFen > 0)
      .map((p) => [p.skuCode.trim().toUpperCase(), p.priceFen]),
  );
  const resolveSkuUnitPriceFen = (sku: string): number => {
    const up = sku.trim().toUpperCase();
    const direct = priceBySku.get(up);
    if (direct && direct > 0) return direct;
    if (up.endsWith("-CUST")) {
      const base = priceBySku.get(up.slice(0, -5));
      if (base && base > 0) return Math.max(base, 5800);
    }
    return 5800;
  };
  const styleBySku = new Map((params.assets?.styles ?? []).filter((s) => s._id).map((s) => [s._id, s]));
  const isLtdDefaultTax = params.legalEntityId === "ltd" && (params.hardStopFen === undefined || params.hardStopFen === 9_500_000);
  const targets: StockSyncTarget[] = [];
  let brakeHitReason: string | undefined;
  for (const [skuCode, v] of Object.entries(params.plan ?? {})) {
    let targetStock: number;
    if (v.taxBrake) {
      targetStock = v.totalSafeQty;
      if (v.taxBrake.brakeLevel && v.taxBrake.brakeLevel !== "normal" && v.taxBrake.reason) brakeHitReason = v.taxBrake.reason;
    } else if (isLtdDefaultTax) {
      targetStock = v.totalSafeQty;
    } else {
      const brake = computeTaxBrakeSafeStock({
        baseSafeQty: v.totalSafeQty,
        readyStockQty: v.readyStock,
        currentMonthSalesFen: params.currentMonthSalesFen,
        unitPriceFen: resolveSkuUnitPriceFen(skuCode),
        ...(params.warnThresholdFen !== undefined ? { warnThresholdFen: params.warnThresholdFen } : {}),
        ...(params.hardStopFen !== undefined ? { hardStopFen: params.hardStopFen } : {}),
      });
      if (brake.brakeLevel !== "normal" && brake.reason) brakeHitReason = brake.reason;
      targetStock = brake.adjustedSafeQty;
    }
    const styleMeta = styleBySku.get(skuCode);
    const wv = params.shareWeights?.[skuCode];
    targets.push({
      skuCode,
      ...(styleMeta?.doudianProductId ? { productId: styleMeta.doudianProductId } : {}),
      targetStock,
      allowAutoIncrease: styleMeta?.autoSyncDoudianStock === true && (wv === undefined || wv > 0),
    });
  }
  return { targets, ...(brakeHitReason ? { brakeHitReason } : {}) };
}

export function filterStagingSafeStockTargets(
  targets: readonly StockSyncTarget[],
  env: NodeJS.ProcessEnv = process.env,
): { allowed: StockSyncTarget[]; skipped: StockSyncTarget[] } {
  const allowlist = loadStagingDoudianAllowlistFromEnv(env);
  const allowProducts = new Set(allowlist.productIds.map((s) => s.trim()).filter(Boolean));
  const allowSkus = new Set(allowlist.skuCodes.map((s) => s.trim().toUpperCase()).filter(Boolean));
  const allowed: StockSyncTarget[] = [];
  const skipped: StockSyncTarget[] = [];
  for (const t of targets) {
    const sku = String(t.skuCode ?? "").trim();
    const pid = String(t.productId ?? "").trim();
    const skuOk = !sku || allowSkus.has(sku.toUpperCase());
    const pidOk = !pid || allowProducts.has(pid);
    if ((sku || pid) && skuOk && pidOk) allowed.push(t);
    else skipped.push(t);
  }
  return { allowed, skipped };
}
