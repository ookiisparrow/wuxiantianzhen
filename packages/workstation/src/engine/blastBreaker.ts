import {
  resolveDoudianShopRole,
  type DoudianDriftBreakerModuleEntry,
  type DriftModuleKey,
  type WeaverAddressSyncAction,
  type WeaverAddressSyncResult,
} from "@wxtz/shared";
import { getActiveDriftBreakerEntry } from "../edgePackLoader.ts";
import { isLoopbackHttpUrl } from "../ego/riskForensics.ts";
import {
  loadWorkstationState,
  saveWorkstationState,
  type PersistedWorkstationBlastQuotaEvent,
  type PersistedWorkstationBlastState,
  type WorkstationBlastActionKind,
} from "../stateStore.ts";
import type { EngineContext, EngineMutableState } from "./autopilotTypes.ts";

export interface WorkstationBlastQuotaRule {
  readonly maxPerWave: number;
  readonly maxPerHour: number;
}

export const DEFAULT_WORKSTATION_BLAST_QUOTAS: Readonly<Record<WorkstationBlastActionKind, WorkstationBlastQuotaRule>> = Object.freeze({
  dispatch_submit: Object.freeze({ maxPerWave: 20, maxPerHour: 60 }),
  cancel_pickup: Object.freeze({ maxPerWave: 15, maxPerHour: 45 }),
  reship: Object.freeze({ maxPerWave: 10, maxPerHour: 25 }),
});

export const WORKSTATION_BLAST_HOUR_MS = 60 * 60_000;
export const READBACK_DOWNGRADE_THRESHOLD = 2;
export const STOCK_CLIFF_MIN_ACTIVE_SKUS = 3;
export const STOCK_CLIFF_SHARE_RATIO = 0.5;
export const STOCK_CLIFF_DROP_FRACTION = 0.7;

export interface WorkstationBlastPersistence {
  load: () => PersistedWorkstationBlastState;
  save: (next: PersistedWorkstationBlastState) => void;
  persistModeDowngrade?: (mode: "confirm_once") => void;
}

export function createFileBlastBreakerPersistence(statePath: string): WorkstationBlastPersistence {
  return {
    load: () => loadWorkstationState(statePath).blastBreaker ?? {},
    save: (next) => {
      const cur = loadWorkstationState(statePath);
      saveWorkstationState(statePath, { ...cur, blastBreaker: next });
    },
    persistModeDowngrade: (mode) => {
      const cur = loadWorkstationState(statePath);
      saveWorkstationState(statePath, {
        ...cur,
        config: { ...(cur.config ?? {}), autopilotMode: mode },
      });
    },
  };
}

export class WorkstationBlastBreakerError extends Error {
  readonly kind: WorkstationBlastActionKind;
  readonly window: "wave" | "hour";
  readonly limit: number;
  readonly current: number;
  constructor(p: { kind: WorkstationBlastActionKind; window: "wave" | "hour"; limit: number; current: number; message: string }) {
    super(`WORKSTATION_BLAST_BREAKER_OPEN: ${p.message}`);
    this.name = "WorkstationBlastBreakerError";
    this.kind = p.kind;
    this.window = p.window;
    this.limit = p.limit;
    this.current = p.current;
  }
}

export function pruneBlastQuotaEvents(
  events: readonly PersistedWorkstationBlastQuotaEvent[] | undefined,
  nowMs: number,
): PersistedWorkstationBlastQuotaEvent[] {
  const cutoff = nowMs - WORKSTATION_BLAST_HOUR_MS;
  return (events ?? []).filter((e) => e.ts >= cutoff && e.count > 0);
}

export function getHourlyBlastUsage(
  state: PersistedWorkstationBlastState,
  kind: WorkstationBlastActionKind,
  nowMs: number,
): number {
  return pruneBlastQuotaEvents(state.events, nowMs)
    .filter((e) => e.kind === kind)
    .reduce((sum, e) => sum + e.count, 0);
}

export function getRemainingHourlyBlastQuota(
  state: PersistedWorkstationBlastState,
  kind: WorkstationBlastActionKind,
  nowMs: number,
  quotaOverride?: WorkstationBlastQuotaRule,
): number {
  const rule = quotaOverride ?? DEFAULT_WORKSTATION_BLAST_QUOTAS[kind];
  return Math.max(0, rule.maxPerHour - getHourlyBlastUsage(state, kind, nowMs));
}

export function consumeBlastQuotaPure(
  state: PersistedWorkstationBlastState,
  p: {
    kind: WorkstationBlastActionKind;
    count?: number;
    waveUsed?: number;
    nowMs: number;
    ref?: string;
    quotaOverride?: WorkstationBlastQuotaRule;
  },
): {
  allowed: true;
  nextState: PersistedWorkstationBlastState;
  hourUsed: number;
  waveUsed: number;
} | {
  allowed: false;
  window: "wave" | "hour";
  limit: number;
  current: number;
  reason: string;
} {
  const count = Math.max(1, Math.floor(p.count ?? 1));
  const waveUsedBefore = Math.max(0, Math.floor(p.waveUsed ?? 0));
  const rule = p.quotaOverride ?? DEFAULT_WORKSTATION_BLAST_QUOTAS[p.kind];
  const pruned = pruneBlastQuotaEvents(state.events, p.nowMs);
  const hourUsedBefore = pruned.filter((e) => e.kind === p.kind).reduce((s, e) => s + e.count, 0);

  if (waveUsedBefore + count > rule.maxPerWave) {
    return {
      allowed: false,
      window: "wave",
      limit: rule.maxPerWave,
      current: waveUsedBefore,
      reason: `出站动作 ${p.kind} 超过单波次上限（已用 ${waveUsedBefore} + 本次 ${count} > 上限 ${rule.maxPerWave}）`,
    };
  }
  if (hourUsedBefore + count > rule.maxPerHour) {
    return {
      allowed: false,
      window: "hour",
      limit: rule.maxPerHour,
      current: hourUsedBefore,
      reason: `出站动作 ${p.kind} 超过 1 小时滚动上限（已用 ${hourUsedBefore} + 本次 ${count} > 上限 ${rule.maxPerHour}）`,
    };
  }
  const ref = p.ref?.trim() ? p.ref.trim().slice(0, 128) : undefined;
  const nextEvents: PersistedWorkstationBlastQuotaEvent[] = [...pruned, { ts: p.nowMs, kind: p.kind, count, ...(ref ? { ref } : {}) }];
  return {
    allowed: true,
    nextState: { ...state, events: nextEvents },
    hourUsed: hourUsedBefore + count,
    waveUsed: waveUsedBefore + count,
  };
}

export function recordReadbackOutcomePure(
  state: PersistedWorkstationBlastState,
  p: { ok: boolean; failureCount?: number; reason?: string; nowMs: number; threshold?: number },
): { nextState: PersistedWorkstationBlastState; shouldDowngrade: boolean } {
  if (p.ok) {
    return {
      nextState: { ...state, consecutiveReadbackFailures: 0 },
      shouldDowngrade: false,
    };
  }
  const threshold = Math.max(1, Math.floor(p.threshold ?? READBACK_DOWNGRADE_THRESHOLD));
  const delta = Math.max(1, Math.floor(p.failureCount ?? 1));
  const nextCount = (state.consecutiveReadbackFailures ?? 0) + delta;
  const shouldDowngrade = nextCount >= threshold;
  const nextState: PersistedWorkstationBlastState = {
    ...state,
    consecutiveReadbackFailures: nextCount,
    lastReadbackFailureAt: p.nowMs,
    ...(p.reason ? { lastReadbackFailureReason: p.reason.slice(0, 300) } : {}),
    ...(shouldDowngrade ? { autoDowngradedAt: p.nowMs } : {}),
  };
  return { nextState, shouldDowngrade };
}

export interface StockCliffEvaluationInput {
  readonly targets: ReadonlyArray<{ skuCode: string; targetStock: number; productId?: string }>;
  readonly prevTargetBySku: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  readonly taxBrakeHit: boolean;
}

export interface StockCliffEvaluationResult {
  readonly blocked: boolean;
  readonly reason?: string;
  readonly eligibleCount: number;
  readonly droppedCount: number;
  readonly zeroedCount: number;
  readonly droppedSkus: readonly string[];
}

export function evaluateStockCliffProtection(input: StockCliffEvaluationInput): StockCliffEvaluationResult {
  if (input.taxBrakeHit) {
    return { blocked: false, eligibleCount: 0, droppedCount: 0, zeroedCount: 0, droppedSkus: [] };
  }
  const normalizedPrev = new Map<string, number>();
  const prevEntries = input.prevTargetBySku instanceof Map
    ? input.prevTargetBySku.entries()
    : Object.entries(input.prevTargetBySku);
  for (const [rawKey, val] of prevEntries) {
    const key = String(rawKey ?? "").trim().toUpperCase();
    if (!key || !Number.isFinite(val)) continue;
    normalizedPrev.set(key, Math.max(normalizedPrev.get(key) ?? 0, val));
  }
  const seen = new Set<string>();
  let eligibleCount = 0;
  let droppedCount = 0;
  let zeroedCount = 0;
  const droppedSkus: string[] = [];
  for (const t of input.targets) {
    const sku = String(t.skuCode ?? "").trim().toUpperCase();
    if (!sku || seen.has(sku)) continue;
    seen.add(sku);
    const prev = normalizedPrev.get(sku) ?? 0;
    if (prev <= 0) continue;
    eligibleCount++;
    const next = Number.isFinite(t.targetStock) ? t.targetStock : 0;
    if (next <= 0) {
      zeroedCount++;
      droppedCount++;
      droppedSkus.push(sku);
    } else if (next <= prev * (1 - STOCK_CLIFF_DROP_FRACTION)) {
      droppedCount++;
      droppedSkus.push(sku);
    }
  }
  if (eligibleCount >= STOCK_CLIFF_MIN_ACTIVE_SKUS && droppedCount >= eligibleCount * STOCK_CLIFF_SHARE_RATIO) {
    const pct = Math.round((droppedCount / eligibleCount) * 100);
    return {
      blocked: true,
      eligibleCount,
      droppedCount,
      zeroedCount,
      droppedSkus,
      reason: `库存断崖保护已拦截：${eligibleCount} 款在售商品中有 ${droppedCount} 款（${pct}%，其中清零 ${zeroedCount} 款）计划清零或下调超 70%（${droppedSkus.slice(0, 6).join("、")}），已拒绝浏览器写入并退回 .xlsx 人工核对`,
    };
  }
  return { blocked: false, eligibleCount, droppedCount, zeroedCount, droppedSkus };
}

export function createWorkstationBlastBreaker(opts: { statePath: string; nowFn?: () => number; quotas?: Readonly<Record<WorkstationBlastActionKind, WorkstationBlastQuotaRule>> }) {
  const persistence = createFileBlastBreakerPersistence(opts.statePath);
  const nowFn = opts.nowFn ?? Date.now;
  return {
    getState: () => persistence.load(),
    consumeQuota: (p: { kind: WorkstationBlastActionKind; count?: number; waveUsed?: number; ref?: string }) => {
      const cur = persistence.load();
      const res = consumeBlastQuotaPure(cur, {
        ...p,
        nowMs: nowFn(),
        quotaOverride: opts.quotas?.[p.kind],
      });
      if (!res.allowed) {
        throw new WorkstationBlastBreakerError({ kind: p.kind, window: res.window, limit: res.limit, current: res.current, message: res.reason });
      }
      persistence.save(res.nextState);
      return res;
    },
    recordReadback: (p: { ok: boolean; failureCount?: number; reason?: string; threshold?: number }) => {
      const cur = persistence.load();
      const out = recordReadbackOutcomePure(cur, { ...p, nowMs: nowFn() });
      persistence.save(out.nextState);
      if (out.shouldDowngrade) persistence.persistModeDowngrade?.("confirm_once");
      return out;
    },
    recordStockCliffBlocked: (reason: string) => {
      const cur = persistence.load();
      persistence.save({ ...cur, lastStockCliffBlockedAt: nowFn(), lastStockCliffReason: reason.slice(0, 300) });
    },
    getRemainingHourlyQuota: (kind: WorkstationBlastActionKind) =>
      getRemainingHourlyBlastQuota(persistence.load(), kind, nowFn(), opts.quotas?.[kind]),
  };
}

const engineBlastStateMap = new WeakMap<EngineMutableState, PersistedWorkstationBlastState>();
const engineBlastPersistenceMap = new WeakMap<EngineMutableState, WorkstationBlastPersistence>();

export function setEngineBlastBreakerStore(st: EngineMutableState, persistence: WorkstationBlastPersistence): void {
  engineBlastPersistenceMap.set(st, persistence);
  engineBlastStateMap.set(st, persistence.load());
}

export function getEngineBlastState(ctx: EngineContext): PersistedWorkstationBlastState {
  const persistence = engineBlastPersistenceMap.get(ctx.st);
  if (persistence) {
    const loaded = persistence.load();
    engineBlastStateMap.set(ctx.st, loaded);
    return loaded;
  }
  const existing = engineBlastStateMap.get(ctx.st);
  if (existing) return existing;
  const init: PersistedWorkstationBlastState = ctx.deps.opts.initialBlastBreakerState
    ? { ...ctx.deps.opts.initialBlastBreakerState }
    : {};
  engineBlastStateMap.set(ctx.st, init);
  return init;
}

function saveEngineBlastState(ctx: EngineContext, next: PersistedWorkstationBlastState): void {
  engineBlastStateMap.set(ctx.st, next);
  engineBlastPersistenceMap.get(ctx.st)?.save(next);
  ctx.deps.opts.onBlastBreakerStatePersist?.(next);
}

export function getEngineRemainingWaveAndHourQuota(ctx: EngineContext, kind: WorkstationBlastActionKind): number {
  const rule = DEFAULT_WORKSTATION_BLAST_QUOTAS[kind];
  const hourRem = getRemainingHourlyBlastQuota(getEngineBlastState(ctx), kind, ctx.deps.nowFn(), rule);
  return Math.min(rule.maxPerWave, hourRem);
}

export function consumeEngineBlastQuota(
  ctx: EngineContext,
  p: { kind: WorkstationBlastActionKind; count?: number; waveUsed?: number; ref?: string },
): void {
  const res = consumeBlastQuotaPure(getEngineBlastState(ctx), { ...p, nowMs: ctx.deps.nowFn() });
  if (!res.allowed) {
    throw new WorkstationBlastBreakerError({ kind: p.kind, window: res.window, limit: res.limit, current: res.current, message: res.reason });
  }
  saveEngineBlastState(ctx, res.nextState);
}

export function recordEngineStockCliffBlocked(ctx: EngineContext, reason: string): void {
  const cur = getEngineBlastState(ctx);
  saveEngineBlastState(ctx, { ...cur, lastStockCliffBlockedAt: ctx.deps.nowFn(), lastStockCliffReason: reason.slice(0, 300) });
}

export function recordEngineReadbackOutcome(
  ctx: EngineContext,
  p: { ok: boolean; failureCount?: number; reason?: string },
): boolean {
  const { st, deps } = ctx;
  const out = recordReadbackOutcomePure(getEngineBlastState(ctx), { ...p, nowMs: deps.nowFn() });
  saveEngineBlastState(ctx, out.nextState);
  if (out.shouldDowngrade && st.config.autopilotMode === "full_auto") {
    st.config.autopilotMode = "confirm_once";
    deps.opts.onConfigPersist?.(ctx.getConfig());
    engineBlastPersistenceMap.get(st)?.persistModeDowngrade?.("confirm_once");
    const detail = `连续 ${out.nextState.consecutiveReadbackFailures} 单读回异常（${p.reason || "结果与预期不一致"}），已自动将运行档位从「全自动」持久化降档为「确认后发」，请人工核查后手动恢复。`;
    ctx.log("error", detail);
    ctx.pushException({ kind: "system_error", severity: "critical", title: "连续读回异常，已自动降档为「确认后发」", detail });
    ctx.notifyHumanAlert("blast_auto_downgrade", "无限天真 · 已自动降档为确认后发", detail, "critical");
    ctx.emit();
    return true;
  }
  return false;
}

export function findProdDriftDegrade(ctx: EngineContext, ...modules: DriftModuleKey[]): DoudianDriftBreakerModuleEntry | null {
  if (ctx.st.riskPaused || ctx.st.config.channelDriver !== "ego_cdp") return null;
  const origin = ctx.deps.doudianOrigin?.trim();
  if (origin && isLoopbackHttpUrl(origin)) return null;
  if (resolveDoudianShopRole(ctx.st.config.doudianShopId, ctx.getShopProfiles()) !== "prod_shop") return null;
  for (const mod of modules) {
    const hit = getActiveDriftBreakerEntry(mod);
    if (hit) return hit;
  }
  return null;
}

export function guardAddressPrefillDrift(ctx: EngineContext, action: WeaverAddressSyncAction): WeaverAddressSyncResult | null {
  const hit = action.kind === "prefill_new" ? findProdDriftDegrade(ctx, "addressModal") : null;
  if (!hit) return null;
  const detail = `备店哨兵检出抖店 ${hit.module} 结构漂移（${hit.reason}），已暂停自动预填新地址等待规则包修复`;
  ctx.log("warn", detail);
  ctx.pushException({ kind: "system_error", severity: "warn", title: "抖店结构漂移：地址预填已暂停", detail });
  ctx.emit();
  return { driver: ctx.st.config.channelDriver, readyForSmsInput: false, blockReason: detail };
}
