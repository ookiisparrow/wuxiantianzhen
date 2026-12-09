import crypto from "node:crypto";
import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  computeTaxBrakeSafeStock,
  type ChannelDriverKind,
  type DispatchWaveOptions,
  type DispatchWaveResult,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type StockSyncResult,
  type StockSyncTarget,
  type WeaverAddressSyncAction,
  evaluateAftersaleGuard,
  isAuthExpiredError,
  redactSensitiveText,
  type OrderFulfillmentCard,
  type WeaverAddressSyncResult,
} from "@wxtz/shared";
import type { SalesChannelAdapter } from "./channelRouter.ts";
import type { DoudianEgoCdpDriver, ReadonlyAuditSummary, WorkstationCloudClient } from "./drivers/egoCdpDriver.ts";
import {
  LIGHT_SELF_CHECK_COOLDOWN_MS,
  runWorkstationSelfCheck,
  type SelfCheckMode,
  type SelfCheckReport,
} from "./selfCheck.ts";
import type { TaskQueueSnapshot } from "./taskQueue.ts";

export type WorkstationAutopilotMode = "assist_fill" | "confirm_once" | "full_auto";

export interface WorkstationExceptionCard {
  id: string;
  kind:
    | "auth_expired"
    | "captcha"
    | "making_refund_alert"
    | "dispatch_blocked"
    | "awaiting_confirm"
    | "stock_mismatch"
    | "listing_fallback"
    | "tax_redline"
    | "system_error";
  severity: "critical" | "warn";
  title: string;
  detail: string;
  createdAt: number;
  externalOrderId?: string;
  evidenceCopy?: string;
  fallbackXlsxAction?: "product" | "stock";
}

export interface WorkstationLogEntry {
  ts: number;
  level: "info" | "ok" | "warn" | "error";
  text: string;
}

export interface WorkstationConfig {
  channelDriver: ChannelDriverKind;
  autopilotEnabled: boolean;
  autopilotMode: WorkstationAutopilotMode;
  syncIntervalMin: number;
  enableAutoStockCruise: boolean;
  doudianShopId: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  templateProductId: string;
  leafCategoryId: string;
  cloudEndpointUrl: string;
  cloudAdminToken: string;
  deviceId?: string;
  deviceRefreshToken?: string;
}

export interface CloudWorkstationSettings {
  doudian?: {
    driver?: ChannelDriverKind;
    shipPolicy?: "dual" | "single" | "manual";
    presaleCoolMin?: number;
    spotCoolMin?: number;
  };
  dispatch?: {
    douyinHorizonDays?: number;
  };
  entity?: {
    monthlyRevenueTaxAlertFen?: number;
    taxBrakeFen?: number;
    solePropMonthlyCeilingFen?: number;
  };
}

export interface WorkstationStateSnapshot {
  running: boolean;
  phase: "idle" | "self_check" | "readonly_sweep" | "sync_orders" | "sync_stock" | "dispatching" | "reconciling" | "creating_product" | "address_sync";
  currentTaskText: string;
  config: Omit<WorkstationConfig, "cloudAdminToken" | "deviceRefreshToken"> & {
    hasCloudToken: boolean;
    hasDeviceRefreshToken: boolean;
  };
  cloudSettings?: CloudWorkstationSettings;
  lastSelfCheck?: SelfCheckReport;
  lastReadonlySweepAt?: number;
  lastReadonlySweep?: ReadonlyAuditSummary;
  lastOrderPull?: OrdersPullResult;
  lastStockSync?: StockSyncResult;
  lastDispatch?: DispatchWaveResult;
  lastReconcile?: ParcelsReconcileResult;
  exceptions: WorkstationExceptionCard[];
  recentLogs: WorkstationLogEntry[];
}

function isNotFoundError(err: unknown): boolean {
  if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "NOT_FOUND") {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\[?NOT_FOUND\]?|Unknown cloud action/i.test(msg);
}

function isPositiveFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

export class WorkstationAutopilotEngine {
  private config: WorkstationConfig;
  private readonly adapter: SalesChannelAdapter;
  private readonly egoDriver: DoudianEgoCdpDriver;
  private cloud?: WorkstationCloudClient;
  private readonly onStateChange?: (snap: WorkstationStateSnapshot) => void;
  private readonly onConfigPersist?: (cfg: WorkstationConfig) => void;

  private running = false;
  private abortRequested = false;
  private phase: WorkstationStateSnapshot["phase"] = "idle";
  private currentTaskText = "待命（随时响应总控台指令或定时巡航）";
  private cloudSettings?: CloudWorkstationSettings;
  private lastSelfCheck?: SelfCheckReport;
  private lastReadonlySweepAt?: number;
  private lastReadonlySweep?: ReadonlyAuditSummary;
  private lastOrderPull?: OrdersPullResult;
  private lastStockSync?: StockSyncResult;
  private lastDispatch?: DispatchWaveResult;
  private lastReconcile?: ParcelsReconcileResult;
  private exceptions: WorkstationExceptionCard[] = [];
  private recentLogs: WorkstationLogEntry[] = [];
  private timer?: NodeJS.Timeout;

  constructor(opts: {
    adapter: SalesChannelAdapter;
    egoDriver: DoudianEgoCdpDriver;
    cloud?: WorkstationCloudClient;
    initialConfig?: Partial<WorkstationConfig>;
    onStateChange?: (snap: WorkstationStateSnapshot) => void;
    onConfigPersist?: (cfg: WorkstationConfig) => void;
  }) {
    this.adapter = opts.adapter;
    this.egoDriver = opts.egoDriver;
    this.cloud = opts.cloud;
    this.onStateChange = opts.onStateChange;
    this.onConfigPersist = opts.onConfigPersist;
    this.config = {
      channelDriver: opts.adapter.driverKind,
      autopilotEnabled: false,
      autopilotMode: "confirm_once",
      syncIntervalMin: 20,
      enableAutoStockCruise: true,
      doudianShopId: "D1",
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
      leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
      cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
      cloudAdminToken: "",
      ...opts.initialConfig,
    };
    this.restartScheduleIfNeeded();
  }

  setCloudClient(cloud: WorkstationCloudClient | undefined): void {
    this.cloud = cloud;
  }

  getConfig(): WorkstationConfig {
    return { ...this.config };
  }

  getSnapshot(): WorkstationStateSnapshot {
    const { cloudAdminToken, deviceRefreshToken, ...safeCfg } = this.config;
    return {
      running: this.running,
      phase: this.phase,
      currentTaskText: this.currentTaskText,
      config: {
        ...safeCfg,
        hasCloudToken: Boolean(cloudAdminToken.trim()),
        hasDeviceRefreshToken: Boolean((deviceRefreshToken ?? "").trim()),
      },
      ...(this.cloudSettings ? { cloudSettings: this.cloudSettings } : {}),
      ...(this.lastSelfCheck ? { lastSelfCheck: this.lastSelfCheck } : {}),
      ...(this.lastReadonlySweepAt ? { lastReadonlySweepAt: this.lastReadonlySweepAt } : {}),
      ...(this.lastReadonlySweep ? { lastReadonlySweep: this.lastReadonlySweep } : {}),
      ...(this.lastOrderPull ? { lastOrderPull: this.lastOrderPull } : {}),
      ...(this.lastStockSync ? { lastStockSync: this.lastStockSync } : {}),
      ...(this.lastDispatch ? { lastDispatch: this.lastDispatch } : {}),
      ...(this.lastReconcile ? { lastReconcile: this.lastReconcile } : {}),
      exceptions: [...this.exceptions],
      recentLogs: [...this.recentLogs],
    };
  }

  updateConfig(patch: Partial<WorkstationConfig>): WorkstationStateSnapshot {
    if (patch.channelDriver && patch.channelDriver !== this.config.channelDriver) {
      this.adapter.setActiveDriver(patch.channelDriver);
    }
    this.config = { ...this.config, ...patch };
    this.onConfigPersist?.(this.getConfig());
    this.restartScheduleIfNeeded();
    this.log("info", `工作站配置已更新（驱动：${this.config.channelDriver}，档位：${this.config.autopilotMode}）`);
    this.emit();
    return this.getSnapshot();
  }

  stop(): WorkstationStateSnapshot {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.config.autopilotEnabled = false;
    this.abortRequested = this.running;
    if (!this.running) {
      this.phase = "idle";
    }
    this.currentTaskText = this.running ? "正在安全中止当前任务..." : "已暂停自动巡航";
    this.log("warn", "运营手动停止自动驾驶");
    this.emit();
    return this.getSnapshot();
  }

  resolveException(id: string): WorkstationStateSnapshot {
    this.exceptions = this.exceptions.filter((e) => e.id !== id);
    this.emit();
    return this.getSnapshot();
  }

  /** 拉取云端系统设置快照，并按需对齐渠道驱动（缺本地 OpenAPI 凭证时优雅回落 ego_cdp）。 */
  async syncCloudSettings(): Promise<CloudWorkstationSettings | null> {
    if (!this.cloud) return null;
    let snap: CloudWorkstationSettings;
    try {
      snap = await this.cloud.invoke<CloudWorkstationSettings>("admin.getSettingsSnapshot", {});
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
    if (!snap || typeof snap !== "object") return null;

    this.cloudSettings = snap;
    const cloudDriver = snap.doudian?.driver;
    if ((cloudDriver === "ego_cdp" || cloudDriver === "doudian_openapi") && cloudDriver !== this.config.channelDriver) {
      try {
        this.adapter.setActiveDriver(cloudDriver);
        this.config.channelDriver = cloudDriver;
        this.onConfigPersist?.(this.getConfig());
        this.log("info", `已按云端系统设置切换渠道驱动至 ${cloudDriver}`);
      } catch (err) {
        if (cloudDriver === "doudian_openapi") {
          this.log("warn", "云端已切至 doudian_openapi，但本机尚未配置抖店开放平台凭证，继续使用 ego_cdp");
        } else {
          this.log("warn", `同步云端渠道驱动 ${cloudDriver} 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    this.emit();
    return snap;
  }

  private restartScheduleIfNeeded(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (!this.config.autopilotEnabled) return;
    const ms = Math.max(5, Math.min(120, this.config.syncIntervalMin)) * 60_000;
    this.timer = setInterval(() => {
      if (this.running) return;
      void this.runOrdersAndStockCruise().catch(() => {});
    }, ms);
    this.timer.unref();
  }

  private log(level: WorkstationLogEntry["level"], text: string): void {
    this.recentLogs.unshift({ ts: Date.now(), level, text: redactSensitiveText(text) });
    if (this.recentLogs.length > 40) this.recentLogs.length = 40;
  }

  private pushException(item: Omit<WorkstationExceptionCard, "id" | "createdAt">): void {
    const dup = this.exceptions.find((e) => e.kind === item.kind && e.title === item.title);
    if (dup) return;
    this.exceptions.unshift({
      ...item,
      id: `exc_${crypto.randomBytes(4).toString("hex")}`,
      createdAt: Date.now(),
    });
    if (this.exceptions.length > 30) this.exceptions.length = 30;
  }

  private emit(): void {
    this.onStateChange?.(this.getSnapshot());
  }

  private async runExclusive<T>(
    phase: WorkstationStateSnapshot["phase"],
    taskText: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.running) {
      throw new Error(`工作站正忙（当前阶段：${this.currentTaskText}），请稍后再试`);
    }
    this.running = true;
    this.phase = phase;
    this.currentTaskText = taskText;
    this.emit();
    try {
      const result = await fn();
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log("error", msg);
      if (isAuthExpiredError(err)) {
        this.pushException({
          kind: "auth_expired",
          severity: "critical",
          title: "抖店或后台登录已失效",
          detail: msg,
        });
      } else if (/CAPTCHA|滑块|安全验证/i.test(msg)) {
        this.pushException({
          kind: "captcha",
          severity: "critical",
          title: "抖店触发安全验证，自动任务已暂停",
          detail: msg,
        });
      } else {
        this.pushException({
          kind: "system_error",
          severity: "warn",
          title: `${taskText}受阻`,
          detail: msg,
        });
      }
      throw err;
    } finally {
      this.running = false;
      this.abortRequested = false;
      this.phase = "idle";
      this.currentTaskText = "待命";
      this.emit();
    }
  }

  /** M1: 只读 6 大业务页原生 JSON 全量巡检（零写操作、零副作用）。 */
  async runReadonlySixPageSweep(): Promise<ReadonlyAuditSummary> {
    return this.runExclusive("readonly_sweep", "正在旁路只读巡检抖店 6 大核心页 JSON...", async () => {
      const summary = await this.egoDriver.runReadonlySixPageSweep();
      this.lastReadonlySweep = summary;
      this.lastReadonlySweepAt = Date.now();
      if (summary.authRedirectedPages.length > 0) {
        this.pushException({
          kind: "auth_expired",
          severity: "critical",
          title: `抖店登录已过期（${summary.authRedirectedPages.join("、")}）`,
          detail: "请在 ego lite 中重新扫码登录抖店后台后重试。",
        });
      }
      if (summary.captchaPages.length > 0) {
        this.pushException({
          kind: "captcha",
          severity: "critical",
          title: `抖店触发验证（${summary.captchaPages.join("、")}）`,
          detail: "请人工完成验证后继续。",
        });
      }
      this.log(
        "ok",
        `6页只读巡检完成：商品 ${summary.products.length}、订单 ${summary.ordersCount}、售后 ${summary.aftersalesCount}、包裹 ${summary.parcelsCount}（实揽 ${summary.pickedUpCount} / 待揽 ${summary.pickupScheduledOnlyCount}）、地址 ${summary.addressBook.normalAddressCount}/500、账单 ${summary.billsCount}`,
      );
      return summary;
    });
  }

  /** M1+M3: 拉取订单/售后入库 + 高危制作中退单无敏举证 + 可选免审库存自动校准。 */
  async runOrdersAndStockCruise(opts?: { pullOnly?: boolean }): Promise<{ orders: OrdersPullResult; stock?: StockSyncResult }> {
    const orders = await this.runExclusive("sync_orders", "正在旁路抓单与实时拦退...", async () => {
      const res = await this.adapter.pullOrdersAndAftersales();
      this.lastOrderPull = res;
      if (res.highRiskMakingRefunds.length > 0 && this.cloud) {
        for (const oid of res.highRiskMakingRefunds) {
          const card = await this.cloud.invoke<OrderFulfillmentCard>("admin.lookupOrderFulfillmentCard", {
            externalOrderId: oid,
          });
          const guard = evaluateAftersaleGuard(card);
          this.pushException({
            kind: "making_refund_alert",
            severity: "critical",
            title: `高危制作中退单 ${oid}（严防误同意）`,
            detail: guard.headline,
            externalOrderId: oid,
            evidenceCopy: [guard.headline, ...guard.bullets].join("\n"),
          });
        }
      }
      // Auto-cancel any confirmed refund whose Doudian courier booking is still `pickup_scheduled` (un-picked-up)
      if (this.cloud && this.config.channelDriver === "ego_cdp") {
        try {
          const ov = await this.cloud.invoke<{
            aftersaleCases?: Array<{
              packageId: string;
              aftersaleState: string;
              externalOrderIds?: string[];
              trackingNo?: string;
            }>;
          }>("admin.overview", {});
          const pendingCancels = (ov?.aftersaleCases ?? []).filter((c) => c.aftersaleState === "cancel_pickup_pending");
          for (const item of pendingCancels) {
            const primaryOrderId = item.externalOrderIds?.[0] ?? "";
            if (!primaryOrderId) continue;
            const cRes = await this.egoDriver.cancelScheduledPickup({
              externalOrderId: primaryOrderId,
              trackingNo: item.trackingNo,
            });
            await this.cloud.invoke("admin.confirmDouyinPickupCancelled", {
              packageId: item.packageId,
              outcome: cRes.outcome,
              reason: cRes.detail,
            });
            if (cRes.outcome === "cancelled") {
              this.log("ok", `已自动取消抖店未揽收寄件单 ${primaryOrderId}（包裹 ${item.packageId} 已转织女余货）`);
            } else {
              this.pushException({
                kind: "making_refund_alert",
                severity: "critical",
                title: cRes.outcome === "already_picked_up"
                  ? `退单 ${primaryOrderId} 已被揽收，已升格在途拦截`
                  : `退单 ${primaryOrderId} 自动取消寄件失败`,
                detail: cRes.detail,
                externalOrderId: primaryOrderId,
              });
            }
          }
        } catch {
          // Non-fatal: pending cases remain visible in Admin Inbox
        }
      }
      this.log(
        "ok",
        `订单售后同步完成：订单 ${res.ordersCount}，有效售后 ${res.aftersalesCount}，高危制作中退单 ${res.highRiskMakingRefunds.length}`,
      );
      return res;
    });

    if (opts?.pullOnly || !this.config.enableAutoStockCruise || !this.cloud) {
      return { orders };
    }
    const stock = await this.runSafeStockCruise();
    return { orders, stock };
  }

  /** M3: 基于织女实时产能与免税红线自动刹车，免审校准抖店在架库存。 */
  async runSafeStockCruise(opts?: { horizonDays?: number; shareWeights?: Record<string, number> }): Promise<StockSyncResult> {
    return this.runExclusive("sync_stock", "正在按产能水位与免税红线校准抖店库存...", async () => {
      if (!this.cloud) throw new Error("未连接云端后台，无法获取安全库存水位");
      const cloudSnap = await this.syncCloudSettings().catch(() => null);
      const horizonDays =
        opts?.horizonDays ??
        (isPositiveFiniteNumber(cloudSnap?.dispatch?.douyinHorizonDays) ? cloudSnap.dispatch.douyinHorizonDays : 5);
      const warnThresholdFen = isPositiveFiniteNumber(cloudSnap?.entity?.monthlyRevenueTaxAlertFen)
        ? cloudSnap.entity.monthlyRevenueTaxAlertFen
        : undefined;
      const hardStopFen = isPositiveFiniteNumber(cloudSnap?.entity?.taxBrakeFen)
        ? cloudSnap.entity.taxBrakeFen
        : undefined;
      const effectiveHardStopFen = hardStopFen ?? 9_500_000;

      const [plan, overview, assets] = await Promise.all([
        this.cloud.invoke<Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number }>>(
          "admin.liveSafeStockPlan",
          {
            horizonDays,
            ...(opts?.shareWeights ? { shareWeights: opts.shareWeights } : {}),
            doudianShopId: this.config.doudianShopId,
          },
        ),
        this.cloud.invoke<{ currentMonthSalesFen?: number }>("admin.overview", {}),
        this.cloud.invoke<{
          styles?: Array<{ _id: string; doudianProductId?: string; autoSyncDoudianStock?: boolean }>;
          products?: Array<{ skuCode: string; priceFen: number }>;
        }>("admin.listCatalogStudioAssets", {}),
      ]);

      const currentMonthSalesFen = Number(overview?.currentMonthSalesFen ?? 0);
      const priceBySku = new Map<string, number>();
      for (const p of assets?.products ?? []) {
        if (p.skuCode && p.priceFen > 0) priceBySku.set(p.skuCode, p.priceFen);
      }
      const styleBySku = new Map<string, { doudianProductId?: string; autoSyncDoudianStock?: boolean }>();
      for (const st of assets?.styles ?? []) {
        if (st._id) styleBySku.set(st._id, st);
      }

      const targets: StockSyncTarget[] = [];
      let brakeHitReason: string | undefined;
      for (const [skuCode, v] of Object.entries(plan ?? {})) {
        const brake = computeTaxBrakeSafeStock({
          baseSafeQty: v.totalSafeQty,
          readyStockQty: v.readyStock,
          currentMonthSalesFen,
          unitPriceFen: priceBySku.get(skuCode) ?? 5800,
          ...(warnThresholdFen !== undefined ? { warnThresholdFen } : {}),
          ...(hardStopFen !== undefined ? { hardStopFen } : {}),
        });
        if (brake.brakeLevel !== "normal" && brake.reason) brakeHitReason = brake.reason;
        const styleMeta = styleBySku.get(skuCode);
        const weightVal = opts?.shareWeights?.[skuCode];
        // P0-4: Only auto-increase shelf stock when explicitly whitelisted (autoSyncDoudianStock === true) and weight > 0
        const allowAutoIncrease = styleMeta?.autoSyncDoudianStock === true && (weightVal === undefined || weightVal > 0);
        targets.push({
          skuCode,
          ...(styleMeta?.doudianProductId ? { productId: styleMeta.doudianProductId } : {}),
          targetStock: brake.adjustedSafeQty,
          allowAutoIncrease,
        });
      }
      if (brakeHitReason) {
        this.pushException({
          kind: "tax_redline",
          severity: currentMonthSalesFen >= effectiveHardStopFen ? "critical" : "warn",
          title: "个体户月度免税红线自动刹车已触发",
          detail: brakeHitReason,
        });
      }

      const res = await this.adapter.syncProductSafeStocks(targets);
      this.lastStockSync = res;
      if (res.readbackMismatches.length > 0) {
        this.pushException({
          kind: "stock_mismatch",
          severity: "warn",
          title: `库存自动校准存在 ${res.readbackMismatches.length} 项未对齐`,
          detail: res.readbackMismatches.slice(0, 3).join("；"),
          fallbackXlsxAction: "stock",
        });
      }
      this.log("ok", `安全库存巡航完成：更新 ${res.updated} 款，已对齐 ${res.skippedAligned} 款，异常 ${res.readbackMismatches.length} 项`);
      return res;
    });
  }

  /** M2: 黄金母版克隆建品（默认存草稿 + 3 重读回硬断言 + Tier-3 `.xlsx` 降级）。 */
  async createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult> {
    return this.runExclusive("creating_product", `正在克隆母版建品 ${spec.skuCode}...`, async () => {
      const res = await this.adapter.createProductFromTemplate(spec);
      if (!res.ok) {
        this.pushException({
          kind: "listing_fallback",
          severity: "warn",
          title: `自动建品 ${spec.skuCode} 已降级为官方 .xlsx 模板`,
          detail: (res.warnings ?? []).join("；") || "请点击下方按钮下载抖店官方 Excel 建品模板手动导入。",
          fallbackXlsxAction: "product",
        });
      } else {
        this.log("ok", `建品成功（${res.mode}）：${spec.skuCode} · 标题读回一致`);
      }
      return res;
    });
  }

  /** M3: 执行 5 重硬锁在线寄件波次。 */
  async executeDispatchWave(opts?: DispatchWaveOptions): Promise<DispatchWaveResult> {
    return this.runExclusive("dispatching", "正在执行发前退单巡检与 5 锁在线寄件...", async () => {
      const res = await this.adapter.executeDispatchWave({
        mode: this.config.autopilotMode,
        ...opts,
      });
      this.lastDispatch = res;
      if (res.blockedExceptions > 0) {
        const blockedDetail = (res.details ?? [])
          .filter((d) => d.outcome === "blocked")
          .map((d) => `${d.weaverNo}: ${d.reason ?? "受阻"}`)
          .join("；");
        this.pushException({
          kind: "dispatch_blocked",
          severity: "warn",
          title: `本波发件有 ${res.blockedExceptions} 位织女被 5 重安全锁拦停`,
          detail: blockedDetail || "请核查退单、地址唯一性或单包运费上限。",
        });
      }
      if (res.awaitingConfirmWeaverId) {
        const hit = (res.details ?? []).find((d) => d.weaverId === res.awaitingConfirmWeaverId);
        this.pushException({
          kind: "awaiting_confirm",
          severity: "warn",
          title: `已为 ${hit?.weaverNo ?? res.awaitingConfirmWeaverId} 填好 5 锁在线寄件单，等待点 1 下确认`,
          detail: "请切至抖店「在线寄件」核对已高亮的「寄件并发货」按钮并点 1 下提交，完成后点右侧按钮立刻回流运单号。",
        });
      }
      this.log("ok", `发件波次完成：成功 ${res.dispatchedWeavers} 人，回读运单 ${res.capturedWaybills} 笔，拦截 ${res.blockedExceptions} 项`);
      return res;
    });
  }

  /** M1+M3: 包裹中心揽收/异常与双笔运费账单对账。 */
  async reconcileParcelsAndBills(): Promise<ParcelsReconcileResult> {
    return this.runExclusive("reconciling", "正在旁路对账包裹揽收与双笔运费账单...", async () => {
      const res = await this.adapter.reconcileParcelsAndBills();
      this.lastReconcile = res;
      this.exceptions = this.exceptions.filter((e) => e.kind !== "awaiting_confirm");
      this.log(
        "ok",
        `包裹与运费对账完成：新实揽 ${res.newlyPickedUp}，签收 ${res.newlySigned}，仅待揽 ${res.pickupScheduledOnly}，异常 ${res.anomaliesReported}，回填运费 ${res.billsReconciled}`,
      );
      return res;
    });
  }

  /** M3: 织女地址池穿透（新址预填等短信码 / JSON 3 锁删旧核验）。 */
  async prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult> {
    return this.runExclusive(
      "address_sync",
      action.kind === "prefill_new" ? `正在预填织女新址 ${action.alias ?? action.weaverId}...` : `正在 3 锁核验旧址 ${action.weaverNo}...`,
      async () => {
        const res = await this.adapter.prepareWeaverAddressSync(action);
        this.log(
          res.readyForSmsInput || res.safeToDelete ? "ok" : "warn",
          action.kind === "prefill_new"
            ? res.readyForSmsInput
              ? "抖店新址弹窗已预填完毕，等待运营输入短信验证码"
              : `新址预填拦截：${res.blockReason ?? "失败"}`
            : res.safeToDelete
              ? `旧址 ${action.weaverNo} 通过 3 重安全锁，可安全删除`
              : `旧址 ${action.weaverNo} 禁止删除：${res.blockReason ?? "未过 3 锁"}`,
        );
        return res;
      },
    );
  }

  getLastSelfCheck(): SelfCheckReport | undefined {
    return this.lastSelfCheck;
  }

  /**
   * 自动化寄件分层一键自检：
   * - `mode: "light"`（开屏自动）：5 分钟冷却防抖，跑 L1-L3，不抢焦不填单；
   * - `mode: "full"`（手动一键自检）：强制跑 L1-L4，含在线寄件页 DOM 契约 + 真单「填单不提交」演练。
   */
  async runSelfCheck(opts: {
    mode?: SelfCheckMode;
    force?: boolean;
    queueSnapshot?: TaskQueueSnapshot;
    healedNotes?: string[];
    nowFn?: () => number;
  } = {}): Promise<SelfCheckReport> {
    const mode: SelfCheckMode = opts.mode === "full" ? "full" : "light";
    const nowFn = opts.nowFn ?? Date.now;
    const now = nowFn();

    if (
      mode === "light" &&
      !opts.force &&
      this.lastSelfCheck &&
      now - this.lastSelfCheck.checkedAt < LIGHT_SELF_CHECK_COOLDOWN_MS
    ) {
      return { ...this.lastSelfCheck, fromCache: true };
    }

    return this.runExclusive(
      "self_check",
      mode === "full" ? "正在执行寄件全量自检（L1-L4 含真单演练）..." : "正在执行开屏寄件轻量自检（L1-L3）...",
      async () => {
        const report = await runWorkstationSelfCheck({
          mode,
          channelDriver: this.config.channelDriver,
          hasCloudToken: Boolean(this.config.cloudAdminToken.trim()),
          cloud: this.cloud,
          egoDriver: this.egoDriver,
          syncCloudSettings: async () => {
            const prevDriver = this.config.channelDriver;
            const prevSettings = JSON.stringify(this.cloudSettings ?? null);
            const snap = await this.syncCloudSettings();
            if (!snap) return { drifted: false, synced: false };
            const nextSettings = JSON.stringify(this.cloudSettings ?? null);
            const driverChanged = this.config.channelDriver !== prevDriver;
            const drifted = driverChanged || (prevSettings !== "null" && prevSettings !== nextSettings);
            return {
              drifted,
              synced: true,
              ...(driverChanged ? { note: `已自动同步渠道驱动至 ${this.config.channelDriver}` } : {}),
            };
          },
          queueSnapshot: opts.queueSnapshot,
          activeCriticalExceptionCount: this.exceptions.filter((e) => e.severity === "critical").length,
          healedNotes: opts.healedNotes,
          nowFn,
        });
        this.lastSelfCheck = report;
        this.log(
          report.status === "green" ? "ok" : report.status === "yellow" ? "warn" : "error",
          `寄件自检完成（${mode === "full" ? "全量 L1-L4" : "轻量 L1-L3"}）：${report.summaryText}（${report.durationMs}ms）`,
        );
        return report;
      },
    );
  }
}
