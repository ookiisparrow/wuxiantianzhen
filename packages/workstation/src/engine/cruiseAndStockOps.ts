import fs from "node:fs";
import path from "node:path";
import {
  evaluateAftersaleGuard, normalizeDoudianShopId, resolveRefundFulfillmentCard,
  type DoudianExportReportKind, type DoudianExportTriggerResult, type EnvStage,
  type OrderFulfillmentCard, type OrdersPullResult, type StockSyncResult,
} from "@wxtz/shared";
import type { BrowserLockToken } from "../browserSession.ts";
import { scanAndIngestCsvHotFolder, type CsvHotFolderScanResult } from "../csvHotFolder.ts";
import { buildWalStuckExceptionPayloads } from "../drivers/dispatchWalReconciler.ts";
import { batchLookupFulfillmentCards, isActiveHighRiskMakingCard, type DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { isBackgroundAutoExportAllowed } from "../ego/exportCenterDriver.ts";
import {
  assertLiveDoudianPullAllowed,
  isLoopbackHttpUrl,
  resolveEffectiveWriteStage,
  type DoudianOutboundReadAction,
} from "../ego/riskForensics.ts";
import { errMsg } from "../fsUtils.ts";
import {
  AUTO_CANCEL_COOLDOWN_MS, decideAutoCancelItemAction, decideAutoCancelPostConfirmCooldown, decideAutoReshipEligibility,
} from "../kernel/dispatchReship.kernel.ts";
import { DispatchWalStuckError } from "../stateStore.ts";
import { maybeAutoSyncPendingWeaverAddresses } from "./addressAutoSync.ts";
import {
  AUTO_OVERFLOW_STICKY_MS, EXPORT_REPORT_KINDS, PENDING_EXPORT_TASK_TTL_MS,
  classifyRiskOrAuthError, isPosNum, type AutoReshipTasksResult,
  type EgoDriverWithR3Extensions, type EngineContext, type EngineMutableState, type WorkstationAutopilotMode,
} from "./autopilotTypes.ts";
import { isBrowserDisconnectError } from "./livenessGuard.ts";
import { consumeEngineBlastQuota, evaluateStockCliffProtection, guardAddressPrefillDrift, recordEngineReadbackOutcome, recordEngineStockCliffBlocked, WorkstationBlastBreakerError } from "./blastBreaker.ts";
import { buildPoisonOrderAlertSpecs, buildQuarantinedCsvAlertSpec } from "./poisonOrderAlerts.ts";
import {
  buildHotFolderErrorAlert, computeExportWindowSec, computeSafeStockCruiseTargets,
  resolveSafeStockCloudSettings,
} from "./scheduleBoundary.ts";

export const DEFAULT_HOT_FOLDER_STABILITY_MS = 2500;

export interface EngineHotFolderPolicy {
  scopeByEnv?: boolean;
  minFileStabilityMs?: number;
}

const engineHotFolderPolicyMap = new WeakMap<EngineMutableState, EngineHotFolderPolicy>();

export function setEngineHotFolderPolicy(st: EngineMutableState, policy: EngineHotFolderPolicy): void {
  engineHotFolderPolicyMap.set(st, { ...policy });
}

function hasAnyEnvSubdirOnDisk(baseDir: string): boolean {
  if (!baseDir || !fs.existsSync(baseDir)) return false;
  for (const stage of ["local", "prod"] as const) {
    const sub = path.join(baseDir, stage);
    if (!fs.existsSync(sub)) continue;
    try {
      if (fs.statSync(sub).isDirectory()) return true;
    } catch (err) {
      console.warn(`[workstation] stat hot-folder stage subdir failed (${sub}):`, errMsg(err));
    }
  }
  return false;
}

export function resolveEnvScopedHotFolderDir(
  baseDir: string,
  envStage: EnvStage,
  opts?: { scopeByEnv?: boolean },
): { hotFolderDir: string; scoped: boolean } {
  const clean = baseDir.trim();
  if (!clean) return { hotFolderDir: "", scoped: false };
  const baseName = path.basename(clean).toLowerCase();
  if (baseName === envStage) return { hotFolderDir: clean, scoped: true };
  const shouldScope =
    opts?.scopeByEnv === true
      ? true
      : opts?.scopeByEnv === false
        ? false
        : envStage !== "local" || hasAnyEnvSubdirOnDisk(clean);
  if (!shouldScope) return { hotFolderDir: clean, scoped: false };
  return { hotFolderDir: path.join(clean, envStage), scoped: true };
}

export function assertEnginePullAllowed(ctx: EngineContext, action: DoudianOutboundReadAction): void {
  const { st, deps } = ctx;
  if (st.config.channelDriver !== "ego_cdp") return;
  const origin = deps.doudianOrigin?.trim();
  if (!origin) return;
  const observedShopId = ctx.getObservedShopId();
  assertLiveDoudianPullAllowed({
    cloudEndpointUrl: st.config.cloudEndpointUrl.trim(),
    doudianOrigin: origin,
    action,
    envStage: ctx.getCloudEnvStage(),
    logicalShopId: st.config.doudianShopId,
    ...(observedShopId ? { observedShopId } : {}),
    shopProfiles: ctx.getShopProfiles(),
    shopBindings: ctx.getShopBindings(),
  });
}

function emitMakingRefundAlerts(
  ctx: EngineContext, ids: readonly string[],
  cardFor: (oid: string) => OrderFulfillmentCard | undefined, shouldEmit: boolean,
): void {
  if (ids.length === 0) return;
  for (const oid of ids) {
    const guard = evaluateAftersaleGuard(cardFor(oid) ?? { found: false, externalOrderId: oid });
    ctx.pushException({
      kind: "making_refund_alert", severity: "critical", title: `高危制作中退单 ${oid}（严防误同意）`,
      detail: guard.headline, externalOrderId: oid, evidenceCopy: [guard.headline, ...guard.bullets].join("\n"),
    });
  }
  ctx.notifyHumanAlert("making_refund", "无限天真 · 制作中紧急退单", `检测到 ${ids.length} 笔制作中退单（${ids[0]}），已自动冻结待核实`, "critical", [...ids].sort().join(","));
  if (shouldEmit) ctx.emit();
}

function emitQuarantinedCsvAlert(ctx: EngineContext, scan: CsvHotFolderScanResult): void {
  const qAlert = scan.quarantinedFiles?.length ? buildQuarantinedCsvAlertSpec(scan.quarantinedFiles) : null;
  if (!qAlert) return;
  ctx.pushException({ kind: "system_error", severity: "critical", title: qAlert.cardTitle, detail: qAlert.detail });
  ctx.notifyHumanAlert(qAlert.alertType, qAlert.alertTitle, qAlert.detail, "critical", qAlert.dedupeKey);
}

function emitHotFolderPoisonSkuAlerts(ctx: EngineContext, scan: CsvHotFolderScanResult): void {
  if (!scan.skippedOrderErrors?.length) return;
  const synthetic: OrdersPullResult = {
    driver: ctx.st.config.channelDriver, ordersCount: scan.committedOrders, aftersalesCount: scan.committedRefunds,
    skippedClosedAftersales: 0, highRiskMakingRefunds: [],
    committedSummary: { createdPackages: scan.committedOrders, mergedOrders: 0, cancelledPreMake: 0, skippedOrderErrors: scan.skippedOrderErrors },
  };
  for (const sp of buildPoisonOrderAlertSpecs(synthetic)) {
    ctx.log("warn", sp.detail);
    ctx.pushException({ kind: "system_error", severity: "critical", title: sp.cardTitle, detail: sp.detail });
    ctx.notifyHumanAlert(sp.alertType, sp.alertTitle, sp.detail, "critical", sp.dedupeKey);
  }
}

export async function handleCsvHotFolderPostIngestOp(
  ctx: EngineContext, token: BrowserLockToken, scan: CsvHotFolderScanResult, opts?: { skipAutoCancel?: boolean },
): Promise<{ highRiskMakingRefunds: string[]; highRiskMakingRefundCards: Record<string, OrderFulfillmentCard> }> {
  const { st, deps } = ctx;
  const highRiskMakingRefunds: string[] = [];
  const highRiskMakingRefundCards: Record<string, OrderFulfillmentCard> = {};
  if (st.cloud && scan.committedRefundExternalIds.length > 0) {
    const parentByExt = scan.committedRefundParentByExternalId ?? {};
    const lookupIds = [...new Set(scan.committedRefundExternalIds.flatMap((oid) => (parentByExt[oid] ? [oid, parentByExt[oid]!] : [oid])))];
    const cardMap = await batchLookupFulfillmentCards(st.cloud, lookupIds, () => ctx.isAborting());
    for (const oid of scan.committedRefundExternalIds) {
      const card = resolveRefundFulfillmentCard(cardMap, oid, parentByExt[oid]);
      if (isActiveHighRiskMakingCard(card)) { highRiskMakingRefunds.push(oid); highRiskMakingRefundCards[oid] = card!; }
    }
  }
  emitMakingRefundAlerts(ctx, highRiskMakingRefunds, (oid) => highRiskMakingRefundCards[oid], true);
  if (
    !opts?.skipAutoCancel && scan.cancelPickupPendingPackageIds.length > 0 &&
    st.config.autoCancelUnpickedRefunds !== false && st.cloud &&
    (st.config.channelDriver === "ego_cdp" || deps.usesBrowserForDispatch)
  ) {
    await ctx.processPendingAutoCancels(token, scan.cancelPickupPendingPackageIds);
  }
  return { highRiskMakingRefunds, highRiskMakingRefundCards };
}

export function executeHotFolderScanWithLockOp(
  ctx: EngineContext, token: BrowserLockToken, opts?: { deferPostIngest?: boolean; skipStabilityPaths?: ReadonlySet<string> },
): Promise<CsvHotFolderScanResult> {
  const { st, deps } = ctx;
  if (st.hotFolderScanPromise) return st.hotFolderScanPromise;
  const run = (async () => {
    const policy = engineHotFolderPolicyMap.get(st);
    const envStage = ctx.getCloudEnvStage();
    const rawBaseDir = (st.config.csvHotFolderDir ?? deps.opts.defaultHotFolderDir ?? "").trim();
    const { hotFolderDir, scoped } = resolveEnvScopedHotFolderDir(rawBaseDir, envStage, {
      ...(policy?.scopeByEnv !== undefined ? { scopeByEnv: policy.scopeByEnv } : {}),
    });
    const minFileStabilityMs =
      policy?.minFileStabilityMs !== undefined
        ? policy.minFileStabilityMs
        : scoped
          ? DEFAULT_HOT_FOLDER_STABILITY_MS
          : 0;
    const res = await scanAndIngestCsvHotFolder({
      hotFolderDir,
      cloud: st.cloud, doudianShopId: st.config.doudianShopId, processedHashes: st.processedCsvHashes,
      onProcessedHashesChange: (next) => { st.processedCsvHashes = next; deps.opts.onProcessedCsvHashesPersist?.(next); },
      nowFn: deps.nowFn,
      ...(minFileStabilityMs > 0 ? { minFileStabilityMs } : {}),
      ...(opts?.skipStabilityPaths?.size ? { skipStabilityPaths: opts.skipStabilityPaths } : {}),
    });
    st.processedCsvHashes = res.nextProcessedHashes;
    st.lastHotFolderScan = res;
    if (res.ingestedFiles.length) ctx.log("ok", `热文件夹入库 ${res.ingestedFiles.length} 份文件（订单 ${res.committedOrders} / 售后 ${res.committedRefunds} / 物流 ${res.committedLogistics} / 运费 ${res.committedBills}）`);
    emitHotFolderPoisonSkuAlerts(ctx, res);
    if (res.deferredUnpairedOrders.length) {
      st.consecutiveDeferredUnpairedScans++;
      ctx.log("warn", `热文件夹暂缓 ${res.deferredUnpairedOrders.length} 份未配对订单表（等待同批售后表）`);
      if (st.consecutiveDeferredUnpairedScans >= 2) {
        const severity = st.consecutiveDeferredUnpairedScans >= 3 ? "critical" : "warn";
        const detail = `热文件夹已连续 ${st.consecutiveDeferredUnpairedScans} 轮暂缓 ${res.deferredUnpairedOrders.length} 份未配对订单表（${res.deferredUnpairedOrders.slice(0, 3).map((d) => d.fileName).join("、")}），请确认同批售后 CSV 是否已导出`;
        ctx.pushException({ kind: "system_error", severity, title: "表格热文件夹订单连续未配对售后表", detail, sourcePhase: "sync_orders" });
        ctx.notifyHumanAlert("csv_unpaired_orders", "无限天真 · 表格订单连续未配对售后", detail, severity, res.deferredUnpairedOrders.map((d) => d.fileName).sort().slice(0, 3).join(","));
      }
    } else {
      st.consecutiveDeferredUnpairedScans = 0;
      st.exceptions = st.exceptions.filter((e) => !(e.kind === "system_error" && e.title === "表格热文件夹订单连续未配对售后表"));
    }
    if (res.warnings.length) ctx.log("warn", `热文件夹扫描跳过部分异常行（${res.warnings.length} 条警告）：${res.warnings.slice(0, 2).join("；")}`);
    if (res.errors.length) {
      const alert = buildHotFolderErrorAlert(res.errors);
      ctx.log("error", alert.detail);
      ctx.pushException({ kind: "system_error", severity: "critical", title: alert.title, detail: alert.detail });
      ctx.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单入库失败", alert.detail, "critical");
    } else {
      st.exceptions = st.exceptions.filter((e) => !(e.kind === "system_error" && e.title === "表格热文件夹解析或入库失败"));
    }
    if (!opts?.deferPostIngest) await handleCsvHotFolderPostIngestOp(ctx, token, res);
    ctx.emit();
    return res;
  })().finally(() => { if (st.hotFolderScanPromise === run) st.hotFolderScanPromise = undefined; });
  st.hotFolderScanPromise = run;
  return run;
}

export async function scanCsvHotFolderOp(ctx: EngineContext, opts?: { deferPostIngest?: boolean }): Promise<CsvHotFolderScanResult> {
  if (ctx.st.hotFolderScanPromise) return ctx.st.hotFolderScanPromise;
  return ctx.runExclusive("sync_orders", "正在扫描热文件夹表格并入库...", (token) => executeHotFolderScanWithLockOp(ctx, token, opts));
}

export function makeRiskPausedExportResult(ctx: EngineContext, reportKind: DoudianExportReportKind): DoudianExportTriggerResult {
  const paused = ctx.st.riskPaused!;
  return {
    ok: false, reportKind, status: "needs_human_verify", verifyType: paused.kind,
    ...(paused.exportPageUrl ? { exportPageUrl: paused.exportPageUrl } : {}),
    reason: `工作站处于风控熔断暂停态（${paused.reason}），已跳过抖店 ${reportKind} 导出`,
  };
}

export function getValidPendingExportTaskIdOp(ctx: EngineContext, reportKind: DoudianExportReportKind, nowMs = ctx.deps.nowFn()): string | undefined {
  const { st } = ctx;
  const tid = st.pendingExportTasks[reportKind]?.trim();
  if (!tid) return undefined;
  const meta = st.pendingExportTaskMeta[reportKind];
  if (meta && meta.taskId === tid && isPosNum(meta.createdAt) && nowMs - meta.createdAt > PENDING_EXPORT_TASK_TTL_MS) {
    setPendingExportTaskOp(ctx, reportKind, undefined);
    ctx.log("warn", `抖店 ${reportKind} 待续拉导出任务（${tid}）已超过 30 分钟有效期，自动清理并重新触发`);
    return undefined;
  }
  return tid;
}

export function setPendingExportTaskOp(ctx: EngineContext, reportKind: DoudianExportReportKind, taskId?: string): void {
  const { st, deps } = ctx;
  const clean = taskId?.trim(), prev = st.pendingExportTasks[reportKind];
  if (clean) {
    const existingMeta = st.pendingExportTaskMeta[reportKind];
    const createdAt = existingMeta && existingMeta.taskId === clean && isPosNum(existingMeta.createdAt) ? existingMeta.createdAt : deps.nowFn();
    if (prev === clean && existingMeta?.taskId === clean) return;
    st.pendingExportTasks = { ...st.pendingExportTasks, [reportKind]: clean };
    st.pendingExportTaskMeta = { ...st.pendingExportTaskMeta, [reportKind]: { taskId: clean, createdAt } };
  } else {
    if (prev === undefined && st.pendingExportTaskMeta[reportKind] === undefined) return;
    const next = { ...st.pendingExportTasks }, nextMeta = { ...st.pendingExportTaskMeta };
    delete next[reportKind]; delete nextMeta[reportKind];
    st.pendingExportTasks = next; st.pendingExportTaskMeta = nextMeta;
  }
  deps.opts.onPendingExportTasksPersist?.({ ...st.pendingExportTasks });
  deps.opts.onPendingExportTaskMetaPersist?.({ ...st.pendingExportTaskMeta });
}

export async function runExportAndIngestInternalOp(
  ctx: EngineContext, token: BrowserLockToken, reportKind: DoudianExportReportKind,
  lookbackDays?: number, opts?: { skipHotFolderScan?: boolean; resumeTaskId?: string; degradeOnlyOnVerify?: boolean },
): Promise<DoudianExportTriggerResult> {
  const { st, deps } = ctx;
  if (st.riskPaused) return makeRiskPausedExportResult(ctx, reportKind);
  await ctx.ensureLiveShopIdentity("抖店导出中心", token);
  assertEnginePullAllowed(ctx, "export_report");
  const resumeTaskId = opts?.resumeTaskId?.trim() || undefined;
  const nowMs = deps.nowFn(), cooldownUntil = st.exportCooldownUntil[reportKind] ?? 0;
  if (!resumeTaskId && cooldownUntil > nowMs) {
    return { ok: false, reportKind, status: "cooldown", reason: `抖店 ${reportKind} 导出处于冷却期内，请 ${Math.max(1, Math.ceil((cooldownUntil - nowMs) / 1000))} 秒后再试` };
  }
  const { startSec, endSec } = computeExportWindowSec(nowMs, lookbackDays);
  const policy = engineHotFolderPolicyMap.get(st);
  const rawBaseDir = (st.config.csvHotFolderDir ?? deps.opts.defaultHotFolderDir ?? ".local-dev/csv-hotfolder").trim();
  const { hotFolderDir: saveDir } = resolveEnvScopedHotFolderDir(rawBaseDir, ctx.getCloudEnvStage(), {
    ...(policy?.scopeByEnv !== undefined ? { scopeByEnv: policy.scopeByEnv } : {}),
  });
  const res = await deps.opts.egoDriver.triggerExportReport({ reportKind, startSec, endSec, saveDir, ...(resumeTaskId ? { resumeTaskId } : {}), lockToken: token });
  const setCooldown = (ms: number) => {
    st.exportCooldownUntil = { ...st.exportCooldownUntil, [reportKind]: deps.nowFn() + ms };
    deps.opts.onExportCooldownsPersist?.({ ...st.exportCooldownUntil });
  };
  const cooldownMs = res.status !== "failed" && (reportKind === "orders" || reportKind === "aftersales") ? 5 * 60_000 : 3 * 60_000;
  if (["downloaded", "queued", "cooldown", "failed"].includes(res.status)) setCooldown(cooldownMs);
  if (res.status === "queued" && res.taskId?.trim()) setPendingExportTaskOp(ctx, reportKind, res.taskId.trim());
  else if (res.status === "downloaded" || res.status === "failed") setPendingExportTaskOp(ctx, reportKind, undefined);
  if (res.status === "needs_human_verify") {
    if (res.verifyType === "password_zip" || res.verifyType === "not_allowed") setPendingExportTaskOp(ctx, reportKind, undefined);
    const kind: "captcha" | "auth_expired" = res.verifyType === "auth_expired" ? "auth_expired" : "captcha";
    if (opts?.degradeOnlyOnVerify && kind !== "auth_expired") {
      setCooldown(10 * 60_000);
      const detail = res.reason || `抖店 ${reportKind} 后台导出触发安全验证，已仅降级导出通道并保持自动巡航继续运行`;
      ctx.log("warn", detail);
      ctx.pushException({ kind: "system_error", severity: "warn", title: `抖店导出通道（${reportKind}）触发验证已降级`, detail, sourcePhase: "sync_orders" });
      ctx.notifyHumanAlert("export_verify_degraded", `无限天真 · 导出通道（${reportKind}）降级提醒`, detail, "warn", reportKind);
      ctx.emit();
      return res;
    }
    ctx.tripRisk(kind, res.reason || "请在抖店导出中心完成安全验证后恢复自动巡航", {
      title: `抖店导出（${reportKind}）触发人工验证`, pauseReason: res.reason || `抖店导出（${reportKind}）需要人工验证`,
      pauseOpts: {
        ...(res.verifyType ? { verifyType: res.verifyType } : {}), triggerSource: "export_center",
        ...(kind !== "auth_expired" ? { manualOnly: true } : {}), ...(res.exportPageUrl ? { exportPageUrl: res.exportPageUrl } : {}),
      },
    });
    return res;
  }
  if (res.status === "downloaded") {
    ctx.log("ok", `抖店导出文件已下载（${reportKind}）：${res.fileName ?? res.savedPath ?? ""}`);
    if (!opts?.skipHotFolderScan) {
      const skipStabilityPaths = res.savedPath ? new Set([path.resolve(res.savedPath)]) : undefined;
      try { await executeHotFolderScanWithLockOp(ctx, token, { ...(skipStabilityPaths ? { skipStabilityPaths } : {}) }); } catch (err) {
        if (classifyRiskOrAuthError(err)) throw err;
        const detail = `导出后自动扫描热文件夹异常：${errMsg(err)}`;
        ctx.log("error", detail);
        ctx.pushException({ kind: "system_error", severity: "critical", title: "导出后热文件夹扫描异常", detail });
        ctx.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单入库失败", detail, "critical");
      }
    }
  } else if (res.status === "queued") { ctx.log("info", `抖店导出任务已排队（${reportKind} · taskId=${res.taskId ?? "-"}），等待生成完成后入库`); ctx.emit(); }
  else { ctx.log("warn", `抖店导出未完成（${reportKind} · ${res.status}）：${res.reason ?? "未知原因"}`); ctx.emit(); }
  return res;
}

export async function triggerExportAndIngestOp(ctx: EngineContext, reportKind: DoudianExportReportKind, lookbackDays?: number): Promise<DoudianExportTriggerResult> {
  if (ctx.st.riskPaused) return makeRiskPausedExportResult(ctx, reportKind);
  const resumeTaskId = ctx.getValidPendingExportTaskId(reportKind);
  return ctx.runExclusive("sync_orders", `正在触发抖店 ${reportKind} 导出并入库...`, (token) =>
    runExportAndIngestInternalOp(ctx, token, reportKind, lookbackDays, resumeTaskId ? { resumeTaskId } : undefined),
  );
}

export async function resumePendingExportsAndScanOp(ctx: EngineContext): Promise<void> {
  const { st, deps } = ctx;
  const nowMs = deps.nowFn();
  const entries = EXPORT_REPORT_KINDS.map((kind) => [kind, ctx.getValidPendingExportTaskId(kind, nowMs)] as const)
    .filter((pair): pair is [DoudianExportReportKind, string] => Boolean(pair[1]?.trim()));
  if (entries.length === 0) {
    const scan = await ctx.scanCsvHotFolder();
    if (scan.errors.length > 0) {
      const errText = `热文件夹 CSV 解析或入库失败：${scan.errors.slice(0, 3).join("；")}`;
      ctx.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单入库失败", errText, "critical", "hotfolder_scan");
      throw new Error(errText);
    }
    return;
  }
  await ctx.runExclusive("sync_orders", "收到导出就绪推送，正在续拉导出文件并入库...", async (token) => {
    const resumeErrors: string[] = [];
    const downloadedPaths = new Set<string>();
    for (const [kind, taskId] of entries) {
      if (st.riskPaused || ctx.isAborting()) break;
      try {
        const r = await runExportAndIngestInternalOp(ctx, token, kind, undefined, { skipHotFolderScan: true, resumeTaskId: taskId, degradeOnlyOnVerify: true });
        if (r.status === "downloaded" && r.savedPath) downloadedPaths.add(path.resolve(r.savedPath));
        if (r.status === "failed") resumeErrors.push(`抖店 ${kind} 续拉导出失败：${r.reason ?? "未知原因"}`);
      } catch (err) {
        if (classifyRiskOrAuthError(err)) throw err;
        resumeErrors.push(`抖店 ${kind} 续拉导出异常：${errMsg(err)}`);
      }
    }
    const scanErrors: string[] = [];
    if (!st.riskPaused && !ctx.isAborting()) {
      const scan = await executeHotFolderScanWithLockOp(ctx, token, {
        deferPostIngest: true,
        ...(downloadedPaths.size > 0 ? { skipStabilityPaths: downloadedPaths } : {}),
      });
      await handleCsvHotFolderPostIngestOp(ctx, token, scan);
      if (scan.errors.length > 0) scanErrors.push(`导出后热文件夹扫描入库失败：${scan.errors.slice(0, 3).join("；")}`);
    }
    const allErrors = [...resumeErrors, ...scanErrors];
    if (allErrors.length > 0) {
      const errText = allErrors.join("；");
      ctx.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单入库失败", errText, "critical", entries.map(([k]) => k).sort().join(","));
      throw new Error(errText);
    }
  });
}

export async function hasCloudSafeStockDropOp(ctx: EngineContext): Promise<boolean> {
  const { st } = ctx;
  if (!st.cloud || st.lastSyncedTargetStockBySku.size === 0) return false;
  try {
    const horizonDays = isPosNum(st.cloudSettings?.dispatch?.douyinHorizonDays) ? st.cloudSettings.dispatch.douyinHorizonDays : 5;
    const plan = await st.cloud.invoke("admin.liveSafeStockPlan", { horizonDays, doudianShopId: st.config.doudianShopId });
    for (const [skuCode, lastTarget] of st.lastSyncedTargetStockBySku.entries()) {
      const entry = plan?.[skuCode];
      if (entry && typeof entry.totalSafeQty === "number" && Number.isFinite(entry.totalSafeQty) && entry.totalSafeQty < lastTarget) return true;
    }
    return false;
  } catch (err) { ctx.log("warn", `检测云端安全库存下降异常：${errMsg(err)}`); return false; }
}

function emitWalStuckAlert(ctx: EngineContext, entries: Parameters<typeof buildWalStuckExceptionPayloads>[0], title: string, detail: string): void {
  for (const card of buildWalStuckExceptionPayloads(entries)) ctx.pushException(card);
  ctx.notifyHumanAlert("dispatch_wal_stuck", title, detail, "critical");
}

function tripRiskFromClassified(ctx: EngineContext, rk: NonNullable<ReturnType<typeof classifyRiskOrAuthError>>, msg: string): void {
  ctx.tripRisk(rk.kind, msg, rk.source === "cloud" ? { title: "运营后台登录已过期，自动任务已暂停", pauseOpts: { source: "cloud" } } : undefined);
}

function handleReshipBlastBreakerError(ctx: EngineContext, blastErr: WorkstationBlastBreakerError): null {
  ctx.log("warn", blastErr.message);
  ctx.pushException({ kind: "dispatch_blocked", severity: "critical", title: "自动换快递出站配额熔断", detail: blastErr.message, sourcePhase: "auto_reship" });
  ctx.notifyHumanAlert("reship_blast_breaker", "无限天真 · 自动换快递熔断", blastErr.message, "critical");
  ctx.emit();
  return null;
}

export async function runAutoReshipIfEligibleOp(
  ctx: EngineContext, effectiveMode: WorkstationAutopilotMode = ctx.st.config.autopilotMode, lockToken?: BrowserLockToken,
  opts?: { waveUsed?: number },
): Promise<AutoReshipTasksResult | null> {
  const { st, deps } = ctx;
  const elig = decideAutoReshipEligibility({
    effectiveMode, channelDriver: st.config.channelDriver, riskPaused: Boolean(st.riskPaused),
    aborting: ctx.isAborting(), manualStopped: st.manualStopped, nowUtcMs: deps.nowFn(),
  });
  if (elig.kind === "block_experimental_openapi") { ctx.pushException({ kind: "system_error", severity: "warn", title: elig.title, detail: elig.detail, sourcePhase: "auto_reship" }); return null; }
  if (elig.kind !== "eligible") return null;
  const driver = deps.opts.egoDriver as EgoDriverWithR3Extensions;
  if (typeof driver?.executeAutoReshipTasks !== "function") return null;
  let waveUsed = Math.max(0, Math.floor(opts?.waveUsed ?? 0));
  try {
    consumeEngineBlastQuota(ctx, { kind: "reship", count: 1, waveUsed });
    waveUsed += 1;
  } catch (blastErr) {
    if (blastErr instanceof WorkstationBlastBreakerError) return handleReshipBlastBreakerError(ctx, blastErr);
    throw blastErr;
  }
  let reshipTasksInCall = 0;
  try {
    await ctx.ensureCloudEnvStageResolved();
    await ctx.ensureLiveShopIdentity("自动换快递", lockToken);
    const srcEndpoint = st.config.cloudEndpointUrl.trim(), srcStage = st.activeRunEnvStage ?? ctx.getCloudEnvStage();
    const srcShopId = normalizeDoudianShopId(st.config.doudianShopId);
    const checkSameCloudEnv = () =>
      st.config.cloudEndpointUrl.trim() === srcEndpoint &&
      ctx.getCloudEnvStage() === srcStage &&
      normalizeDoudianShopId(st.config.doudianShopId) === srcShopId;
    const res = await driver.executeAutoReshipTasks({
      shouldAbort: () => ctx.isAborting() || !checkSameCloudEnv(), checkSameCloudEnv, ...(lockToken ? { lockToken } : {}),
      assertWriteAllowed: (action, weaverNo) => {
        ctx.assertEngineWriteAllowed(action, { sourceCloudEndpointUrl: srcEndpoint, sourceEnvStage: srcStage, ...(weaverNo ? { target: { weaverNos: [weaverNo] } } : {}) });
        if (action === "cancel_pickup") {
          if (reshipTasksInCall > 0) {
            consumeEngineBlastQuota(ctx, { kind: "reship", count: 1, waveUsed, ...(weaverNo ? { ref: weaverNo } : {}) });
            waveUsed += 1;
          }
          reshipTasksInCall += 1;
        }
      },
    });
    if (res.attempted > 0) ctx.log(res.failed > 0 ? "warn" : "ok", `自动改派重发执行完成：尝试 ${res.attempted} 笔，成功改派 ${res.reshipped} 笔，已实揽跳过 ${res.alreadyPickedUp} 笔，失败 ${res.failed} 笔`);
    if (res.pendingWalEntries?.length) {
      emitWalStuckAlert(ctx, res.pendingWalEntries, "无限天真 · 自动换发 WAL 卡单阻断", `自动换发遗留 ${res.pendingWalEntries.length} 条未落库 WAL 检查点，已 Fail-Closed 锁止发件`);
    } else {
      ctx.clearResolvedDispatchWalCardsIfDiskClean();
    }
    if (res.failed > 0) {
      const failedItems = (res.details ?? []).filter((d) => d.outcome === "cancel_failed" || d.outcome === "rebook_failed");
      const failLines = failedItems.map((d) => `${d.weaverNo || d.packageId}(${d.oldTrackingNo}): ${d.reason || d.outcome}`).slice(0, 5).join("；");
      ctx.pushException({
        kind: "dispatch_blocked", severity: "warn", title: `自动改派重发有 ${res.failed} 笔失败待核查`,
        detail: failLines || `共尝试 ${res.attempted} 笔自动改派重发，其中 ${res.failed} 笔失败，请核查原运单与重发状态。`, sourcePhase: "auto_reship",
      });
      ctx.notifyHumanAlert("auto_reship_failed", `无限天真 · 自动改派重发 ${res.failed} 笔失败`, failLines || `共 ${res.failed} 笔自动改派重发失败，请尽快核查`, "warn", failedItems.map((d) => d.packageId).sort().join(",") || "batch");
      ctx.emit();
    } else if (res.attempted > 0) {
      const before = st.exceptions.length;
      st.exceptions = st.exceptions.filter((e) => !(e.kind === "dispatch_blocked" && (e.sourcePhase === "auto_reship" || e.title.startsWith("自动改派重发"))));
      if (st.exceptions.length !== before) ctx.emit();
    }
    return res;
  } catch (err) {
    if (err instanceof WorkstationBlastBreakerError) return handleReshipBlastBreakerError(ctx, err);
    const msg = errMsg(err), rk = classifyRiskOrAuthError(err);
    if (err instanceof DispatchWalStuckError) {
      emitWalStuckAlert(ctx, err.entries, "无限天真 · 自动换发 WAL 卡单阻断", err.message);
      ctx.emit();
    } else if (rk) {
      tripRiskFromClassified(ctx, rk, msg);
    } else {
      ctx.log("warn", `自动改派重发执行异常：${msg}`);
      ctx.pushException({ kind: "dispatch_blocked", severity: "warn", title: "自动改派重发执行异常", detail: msg, sourcePhase: "auto_reship" });
      ctx.notifyHumanAlert("auto_reship_error", "无限天真 · 自动改派重发执行异常", `自动改派重发执行异常（${msg.slice(0, 120)}），请尽快核查未揽收包裹`, "critical");
      if (isBrowserDisconnectError(err)) ctx.recordBrowserFailure();
      ctx.emit();
    }
    return null;
  }
}

export function clearResolvedDispatchWalCardsIfDiskCleanOp(ctx: EngineContext): void {
  const { st, deps } = ctx;
  if (deps.opts.egoDriver?.hasPendingDispatchCheckpoint?.()) return;
  const before = st.exceptions.length;
  st.exceptions = st.exceptions.filter((e) => e.kind !== "dispatch_wal_stuck");
  if (st.exceptions.length !== before) { ctx.syncHeartbeatAfterCriticalClear(); ctx.emit(); }
}

export async function processPendingAutoCancelsOp(ctx: EngineContext, _token: BrowserLockToken, pendingCancelIds?: readonly string[]): Promise<void> {
  const { st, deps } = ctx;
  try {
    if (st.config.channelDriver === "ego_cdp" && deps.opts.egoDriver.hasPendingDispatchCheckpoint()) await deps.opts.egoDriver.reconcilePendingDispatchWal(false);
    ctx.clearResolvedDispatchWalCardsIfDiskClean();
    const srcEndpoint = st.config.cloudEndpointUrl.trim();
    const ov = await st.cloud!.invoke("admin.overview", {});
    ctx.recordOverviewEnvStage(ov, srcEndpoint);
    const srcStage = st.activeRunEnvStage ?? ctx.getCloudEnvStage(), nowMs = deps.nowFn();
    ctx.pruneCancelPickupCooldowns(nowMs);
    const filterSet = pendingCancelIds ? new Set(pendingCancelIds) : null;
    const targetShopId = normalizeDoudianShopId(st.config.doudianShopId);
    const list = (ov?.aftersaleCases ?? []).filter((c) =>
      c.aftersaleState === "cancel_pickup_pending" && (c.channel === undefined || c.channel === "douyin_online") &&
      (!filterSet || filterSet.has(c.packageId)) && normalizeDoudianShopId(c.doudianShopId) === targetShopId,
    );
    let skippedCooldown = 0, anyRemainingOrFailed = false, cancelledInWave = 0;
    const cancelledTrackingNos = new Map<string, string>();
    for (const item of list) {
      const cleanTrackingNo = String(item.trackingNo ?? "").trim();
      const itemAction = decideAutoCancelItemAction({
        cooldownUntilMs: st.cancelPickupCooldownUntil.get(item.packageId), nowUtcMs: nowMs, abortRequested: st.abortRequested, riskPaused: Boolean(st.riskPaused),
        trackingNo: cleanTrackingNo, alreadyCancelledTrackingNos: cancelledTrackingNos, confirmedRefundOrderIds: item.confirmedRefundOrderIds,
        aftersaleOrderIds: item.aftersaleOrderIds, primaryOrderId: item.primaryOrderId, externalOrderIds: item.externalOrderIds, parentOrderIdByExtId: item.parentOrderIdByExtId,
      });
      if (itemAction.kind === "halt_loop") { anyRemainingOrFailed = true; break; }
      if (itemAction.kind === "skip_cooldown") { skippedCooldown++; anyRemainingOrFailed = true; continue; }
      if (itemAction.kind === "skip_empty_targets") continue;
      const targetOids = itemAction.targetOrderIds, displayOid = targetOids[0]!, weaverNo = String(item.weaverNo ?? "").trim();
      try {
        await ctx.ensureLiveShopIdentity("自动撤件", _token);
        ctx.assertEngineWriteAllowed("cancel_pickup", { sourceCloudEndpointUrl: srcEndpoint, sourceEnvStage: srcStage, ...(weaverNo ? { target: { weaverNos: [weaverNo] } } : {}) });
        if (itemAction.kind !== "reuse_cancelled_tracking") {
          consumeEngineBlastQuota(ctx, { kind: "cancel_pickup", count: 1, waveUsed: cancelledInWave, ref: item.packageId });
          cancelledInWave++;
        }
      } catch (fwErr) {
        const msg = errMsg(fwErr);
        ctx.log("warn", `已按环境安全红线或出站熔断跳过自动取消抖店未揽收寄件单（${displayOid}）：${msg}`);
        if (fwErr instanceof WorkstationBlastBreakerError) {
          ctx.pushException({ kind: "dispatch_blocked", severity: "critical", title: "自动撤件出站配额熔断", detail: msg, externalOrderId: displayOid });
          ctx.notifyHumanAlert("cancel_blast_breaker", "无限天真 · 自动撤件熔断", msg, "critical");
        }
        anyRemainingOrFailed = true;
        break;
      }
      try {
        let pkgOutcome: "cancelled" | "already_picked_up" | "cancel_failed" = "cancelled";
        const details: string[] = [];
        let hitRisk = false;
        if (itemAction.kind === "reuse_cancelled_tracking") {
          details.push(`同运单 ${itemAction.trackingNo} 已随同批退单取消（${itemAction.previousDetail}）`);
        } else {
          const egoDriverExt = deps.opts.egoDriver as EgoDriverWithR3Extensions;
          for (const oid of targetOids) {
            if (st.abortRequested || st.riskPaused) { anyRemainingOrFailed = true; hitRisk = true; break; }
            st.activeCancelPickupWeaverNo = weaverNo || undefined;
            let cRes: Awaited<ReturnType<DoudianEgoCdpDriver["cancelScheduledPickup"]>>;
            try { cRes = await egoDriverExt.cancelScheduledPickup({ externalOrderId: oid, trackingNo: item.trackingNo, ...(weaverNo ? { weaverNo } : {}), lockToken: _token }); }
            finally { st.activeCancelPickupWeaverNo = undefined; }
            const detailRisk = cRes.outcome !== "cancelled" ? classifyRiskOrAuthError(cRes.detail) : null;
            if (detailRisk) {
              anyRemainingOrFailed = true; hitRisk = true;
              ctx.tripRisk(detailRisk.kind, cRes.detail || "取消未揽收寄件单时触发登录或安全验证", {
                externalOrderId: oid, pauseReason: cRes.detail || `取消未揽收寄件单 ${oid} 触发${detailRisk.kind === "auth_expired" ? "登录失效" : "安全验证"}`,
                pauseOpts: { source: detailRisk.source },
              });
              break;
            }
            if (cRes.detail) details.push(targetOids.length > 1 ? `${oid}:${cRes.detail}` : cRes.detail);
            if (cRes.outcome === "already_picked_up") { pkgOutcome = "already_picked_up"; if (cleanTrackingNo) break; }
            else if (cleanTrackingNo && cRes.outcome === "cancelled" && pkgOutcome !== "already_picked_up") {
              pkgOutcome = "cancelled"; cancelledTrackingNos.set(cleanTrackingNo, cRes.detail || "已取消"); break;
            } else if (cRes.outcome === "cancel_failed" && pkgOutcome !== "already_picked_up") pkgOutcome = "cancel_failed";
          }
        }
        if (hitRisk) break;
        if (st.config.cloudEndpointUrl.trim() !== srcEndpoint || ctx.getCloudEnvStage() !== srcStage || normalizeDoudianShopId(st.config.doudianShopId) !== targetShopId) {
          anyRemainingOrFailed = true;
          ctx.log("warn", `自动撤件回执写入已拦截（${displayOid}）：执行期间后台库地址、环境或店铺发生切换`);
          break;
        }
        const combinedDetail = details.join("；");
        await st.cloud!.invoke("admin.confirmDouyinPickupCancelled", { packageId: item.packageId, outcome: pkgOutcome, reason: combinedDetail });
        const cooldownDecision = decideAutoCancelPostConfirmCooldown({ outcome: pkgOutcome, nowUtcMs: deps.nowFn() });
        if (cooldownDecision.kind === "clear_cooldown") st.cancelPickupCooldownUntil.delete(item.packageId);
        else { anyRemainingOrFailed = true; ctx.pruneCancelPickupCooldowns(cooldownDecision.retryAfterUtcMs - AUTO_CANCEL_COOLDOWN_MS); st.cancelPickupCooldownUntil.set(item.packageId, cooldownDecision.retryAfterUtcMs); }
        if (pkgOutcome === "cancelled") {
          ctx.log("ok", `已自动取消抖店未揽收寄件单 ${targetOids.join("、")}（包裹 ${item.packageId} 已转织女余货）`);
        } else {
          ctx.pushException({
            kind: "making_refund_alert", severity: "critical",
            title: pkgOutcome === "already_picked_up" ? `退单 ${displayOid} 已被揽收，已升格在途拦截` : `退单 ${displayOid} 自动取消寄件失败`,
            detail: combinedDetail, externalOrderId: displayOid,
          });
          ctx.notifyHumanAlert(
            pkgOutcome === "already_picked_up" ? "auto_cancel_picked_up" : "auto_cancel_failed",
            pkgOutcome === "already_picked_up" ? `无限天真 · 退单 ${displayOid} 已被揽收需在途拦截` : `无限天真 · 退单 ${displayOid} 自动取消寄件失败`,
            combinedDetail || "请立即前往运营总控台与抖店核查处理", "critical", item.packageId,
          );
        }
      } catch (itemErr) {
        anyRemainingOrFailed = true;
        const itemMsg = errMsg(itemErr), rk = classifyRiskOrAuthError(itemErr);
        if (rk) { tripRiskFromClassified(ctx, rk, itemMsg); break; }
        const n = deps.nowFn();
        ctx.pruneCancelPickupCooldowns(n);
        st.cancelPickupCooldownUntil.set(item.packageId, n + AUTO_CANCEL_COOLDOWN_MS);
        ctx.log("warn", `自动取消未揽收寄件单异常（包裹 ${item.packageId} · 单号 ${displayOid}）：${itemMsg}`);
        ctx.notifyHumanAlert("auto_cancel_error", `无限天真 · 退单 ${displayOid} 自动撤件异常`, `包裹 ${item.packageId} 自动撤件或回执写入异常（${itemMsg.slice(0, 120)}），请尽快在后台人工核实拦截`, "critical", item.packageId);
        continue;
      }
    }
    st.hasPendingAutoCancelRetry = anyRemainingOrFailed;
    if (skippedCooldown > 0) ctx.log("info", `${skippedCooldown} 笔未揽收退单处于 30 分钟冷却期内，本轮跳过重复页面检索（待处理项仍在后台收件箱）`);
  } catch (err) {
    st.hasPendingAutoCancelRetry = true;
    const msg = errMsg(err), rk = classifyRiskOrAuthError(err);
    if (err instanceof DispatchWalStuckError) {
      emitWalStuckAlert(ctx, err.entries, "无限天真 · 自动撤件前发件 WAL 卡单阻断", err.message);
      ctx.emit();
    } else if (rk) tripRiskFromClassified(ctx, rk, msg);
    else {
      ctx.log("warn", `自动取消未揽收寄件单巡检异常（待处理项仍在后台收件箱）：${msg}`);
      ctx.notifyHumanAlert("auto_cancel_cruise_error", "无限天真 · 自动撤件巡检异常", `自动取消未揽收寄件单巡检异常（${msg.slice(0, 120)}），待处理项仍在后台收件箱，请尽快核查`, "critical");
    }
  }
}

async function pullOrdersViaDriverOrAdapter(
  ctx: EngineContext, token: BrowserLockToken, opts: { forceFull?: boolean } | undefined,
  extra: { skipAftersalePull?: boolean; onSyncedDeltaProbe?: (s: NonNullable<EngineMutableState["lastSyncedDeltaProbe"]>) => void },
): Promise<OrdersPullResult> {
  const { st, deps } = ctx;
  if (st.config.channelDriver !== "ego_cdp" || Object.prototype.hasOwnProperty.call(deps.opts.adapter, "pullOrdersAndAftersales")) {
    return deps.opts.adapter.pullOrdersAndAftersales({ lockToken: token });
  }
  await ctx.ensureLiveShopIdentity("订单售后抓单", token);
  assertEnginePullAllowed(ctx, "pull_orders");
  let preWalOk = false;
  if (deps.opts.egoDriver.hasPendingDispatchCheckpoint?.()) {
    try {
      await deps.opts.egoDriver.reconcilePendingDispatchWal?.(false);
      preWalOk = true;
    } catch (walErr) {
      if (!(walErr instanceof DispatchWalStuckError)) throw walErr;
      emitWalStuckAlert(ctx, walErr.entries, "无限天真 · 抓单前发件 WAL 卡单阻断", walErr.message);
      preWalOk = true;
    }
  }
  return deps.opts.egoDriver.pullOrdersAndAftersales({
    forceFull: opts?.forceFull,
    priorDeltaProbe: st.lastSyncedDeltaProbe,
    skipPrePullWalReconcile: preWalOk,
    ...(extra.skipAftersalePull ? { skipAftersalePull: true } : {}),
    onDeltaProbe: (s) => { st.lastDeltaProbe = s; },
    ...(extra.onSyncedDeltaProbe ? { onSyncedDeltaProbe: extra.onSyncedDeltaProbe } : {}),
    lockToken: token,
  });
}

function createHotFolderBatchMerger(ctx: EngineContext, token: BrowserLockToken) {
  let totalOrders = 0, totalRefunds = 0, anyCsvCommitted = false;
  const refundExtIds = new Set<string>(), cancelPickupIds = new Set<string>();
  const refundParents: Record<string, string> = {};
  const toCombined = (scan: CsvHotFolderScanResult): CsvHotFolderScanResult => ({
    ...scan, committedOrders: totalOrders, committedRefunds: totalRefunds, committedRefundExternalIds: [...refundExtIds],
    ...(Object.keys(refundParents).length > 0 ? { committedRefundParentByExternalId: refundParents } : {}),
    cancelPickupPendingPackageIds: [...cancelPickupIds],
  });
  const absorb = async (scan: CsvHotFolderScanResult, errLabel: string, dedupeKey: string): Promise<void> => {
    totalOrders += scan.committedOrders;
    totalRefunds += scan.committedRefunds;
    if (scan.ingestedFiles.some((f) => f.kind === "orders" || f.kind === "refunds") || scan.committedOrders > 0 || scan.committedRefunds > 0) {
      anyCsvCommitted = true;
    }
    for (const id of scan.committedRefundExternalIds) refundExtIds.add(id);
    if (scan.committedRefundParentByExternalId) Object.assign(refundParents, scan.committedRefundParentByExternalId);
    for (const id of scan.cancelPickupPendingPackageIds) cancelPickupIds.add(id);
    emitQuarantinedCsvAlert(ctx, scan);
    if (scan.errors.length === 0) return;
    if (refundExtIds.size > 0) await handleCsvHotFolderPostIngestOp(ctx, token, toCombined(scan), { skipAutoCancel: true });
    const errText = `${errLabel}：${scan.errors.slice(0, 3).join("；")}`;
    ctx.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单入库失败", errText, "critical", dedupeKey);
    throw new Error(errText);
  };
  return {
    absorb, toCombined, cancelPickupIds,
    totals: () => ({ totalOrders, totalRefunds, anyCsvCommitted }),
  };
}

async function runExportStep(
  ctx: EngineContext, token: BrowserLockToken, kind: "orders" | "aftersales", lookbackDays: number, degradeOnlyOnVerify: boolean,
): Promise<DoudianExportTriggerResult> {
  const resumeTaskId = ctx.getValidPendingExportTaskId(kind);
  const res = await runExportAndIngestInternalOp(ctx, token, kind, lookbackDays, {
    skipHotFolderScan: true,
    ...(degradeOnlyOnVerify ? { degradeOnlyOnVerify: true } : {}),
    ...(resumeTaskId ? { resumeTaskId } : {}),
  });
  if (res.status === "needs_human_verify" && (!degradeOnlyOnVerify || res.verifyType === "auth_expired")) {
    const prefix = res.verifyType === "auth_expired" ? "AUTH_EXPIRED" : "CAPTCHA_REQUIRED";
    const fallback = degradeOnlyOnVerify ? `抖店 ${kind} 导出登录失效` : `抖店 ${kind} 导出触发人工验证`;
    throw new Error(`${prefix}: ${res.reason ?? fallback}`);
  }
  if (res.status === "failed") {
    const errText = `抖店 ${kind} 导出失败：${res.reason ?? "未知原因"}`;
    ctx.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单导出失败", errText, "critical", kind);
    throw new Error(errText);
  }
  return res;
}

const hasCsvKind = (scan: CsvHotFolderScanResult, kind: "orders" | "refunds") => scan.ingestedFiles.some((f) => f.kind === kind);

export async function runOrdersAndStockCruiseOp(
  ctx: EngineContext, opts?: { pullOnly?: boolean; forceFull?: boolean },
): Promise<{ orders: OrdersPullResult; stock?: StockSyncResult }> {
  const { st, deps } = ctx;
  if (!st.running && !st.riskProbeInFlight) ctx.assertNotRiskPaused("sync_orders");
  const suppressFirstIdle = !opts?.pullOnly, runStartEndpoint = st.config.cloudEndpointUrl.trim();
  const orders = await ctx.runExclusive("sync_orders", "正在旁路抓单与实时拦退...", async (token) => {
    const startedAt = deps.nowFn();
    const isExplicitScheduledCsv = st.config.syncMode === "scheduled_csv";
    const isAutoOverflow = !isExplicitScheduledCsv && st.config.syncMode !== "page_json" &&
      (Boolean(st.lastOrderPull?.overflowWarning?.overflow) || (st.lastOverflowAt > 0 && startedAt - st.lastOverflowAt < AUTO_OVERFLOW_STICKY_MS));
    let res: OrdersPullResult, csvPostIngestHandled = false;
    if (isExplicitScheduledCsv || isAutoOverflow) {
      const batch = createHotFolderBatchMerger(ctx, token);
      let scan = await executeHotFolderScanWithLockOp(ctx, token, { deferPostIngest: true });
      await batch.absorb(scan, "热文件夹 CSV 解析或入库失败", "hotfolder_scan");
      const hasPairedCsvAlready = hasCsvKind(scan, "orders") && hasCsvKind(scan, "refunds");
      let orderPullFromPage: OrdersPullResult | undefined;
      let aftersalesCsvSynced = hasCsvKind(scan, "refunds");
      if (isExplicitScheduledCsv) {
        if (!hasPairedCsvAlready && !st.riskPaused) {
          const ordRes = await runExportStep(ctx, token, "orders", 15, false);
          const afterRes = !st.riskPaused ? await runExportStep(ctx, token, "aftersales", 30, false) : undefined;
          const waitingOrd = ordRes.status === "queued" && scan.deferredUnpairedOrders.length === 0 && !hasCsvKind(scan, "orders");
          const waitingAfter = afterRes?.status === "queued" && !hasCsvKind(scan, "refunds");
          const dlPaths = new Set([ordRes, afterRes].filter((r) => r?.status === "downloaded" && r.savedPath).map((r) => path.resolve(r!.savedPath!)));
          if ((ordRes.status === "downloaded" || afterRes?.status === "downloaded") && !waitingOrd && !waitingAfter && !st.riskPaused) {
            scan = await executeHotFolderScanWithLockOp(ctx, token, { deferPostIngest: true, ...(dlPaths.size > 0 ? { skipStabilityPaths: dlPaths } : {}) });
            await batch.absorb(scan, "导出后热文件夹扫描入库失败", "post_export_scan");
          }
        }
      } else if (!hasPairedCsvAlready && !st.riskPaused && isBackgroundAutoExportAllowed("aftersales") && !aftersalesCsvSynced) {
        const afterRes = await runExportStep(ctx, token, "aftersales", 30, true);
        if (afterRes.status === "downloaded" && !st.riskPaused) {
          const dlPaths = afterRes.savedPath ? new Set([path.resolve(afterRes.savedPath)]) : undefined;
          scan = await executeHotFolderScanWithLockOp(ctx, token, { deferPostIngest: true, ...(dlPaths ? { skipStabilityPaths: dlPaths } : {}) });
          await batch.absorb(scan, "导出后热文件夹扫描入库失败", "post_export_scan");
          const dlName = afterRes.savedPath ? path.basename(afterRes.savedPath) : (afterRes.fileName ?? "");
          const wasQuarantined = Boolean(dlName && scan.quarantinedFiles?.some((q) => q.fileName === dlName));
          if (!wasQuarantined && (hasCsvKind(scan, "refunds") || scan.skippedDuplicateFiles > 0)) aftersalesCsvSynced = true;
        }
      }
      const { highRiskMakingRefunds, highRiskMakingRefundCards } = await handleCsvHotFolderPostIngestOp(ctx, token, batch.toCombined(scan), { skipAutoCancel: true });
      if (isAutoOverflow && !hasPairedCsvAlready && !st.riskPaused && !hasCsvKind(scan, "orders")) {
        if (!aftersalesCsvSynced) {
          ctx.log("warn", "售后导出通道本轮未完成同步（排队/冷却/验证降级），按 Fail-Closed 暂缓本轮订单分页入库防漏拦退单");
        } else {
          orderPullFromPage = await pullOrdersViaDriverOrAdapter(ctx, token, opts, { skipAftersalePull: true });
          for (const id of orderPullFromPage.committedSummary?.cancelPickupPendingPackageIds ?? []) batch.cancelPickupIds.add(id);
        }
      }
      const { totalOrders, totalRefunds, anyCsvCommitted } = batch.totals();
      const allHighRisk = [...new Set([...highRiskMakingRefunds, ...(orderPullFromPage?.highRiskMakingRefunds ?? [])])];
      const allHighRiskCards: Record<string, OrderFulfillmentCard> = { ...(orderPullFromPage?.highRiskMakingRefundCards ?? {}), ...highRiskMakingRefundCards };
      csvPostIngestHandled = true;
      res = {
        driver: st.config.channelDriver,
        ordersCount: totalOrders + (orderPullFromPage?.ordersCount ?? 0),
        aftersalesCount: totalRefunds + (orderPullFromPage?.aftersalesCount ?? 0),
        skippedClosedAftersales: orderPullFromPage?.skippedClosedAftersales ?? 0,
        highRiskMakingRefunds: allHighRisk,
        ...(orderPullFromPage?.missingSkuOrderIds?.length ? { missingSkuOrderIds: orderPullFromPage.missingSkuOrderIds } : {}),
        ...(orderPullFromPage?.isolatedOrderIds?.length ? { isolatedOrderIds: orderPullFromPage.isolatedOrderIds } : {}),
        ...(Object.keys(allHighRiskCards).length > 0 ? { highRiskMakingRefundCards: allHighRiskCards } : {}),
        captureMetrics: {
          orderPagesCaptured: orderPullFromPage?.captureMetrics?.orderPagesCaptured ?? 0,
          orderCaptureMethod: isExplicitScheduledCsv || hasPairedCsvAlready || !orderPullFromPage ? "scheduled_csv" : (orderPullFromPage.captureMetrics?.orderCaptureMethod ?? "direct_fetch"),
          aftersalePagesCaptured: 0, aftersaleCaptureMethod: "scheduled_csv", durationMs: Math.max(0, deps.nowFn() - startedAt),
        },
        committedSummary: {
          createdPackages: totalOrders + (orderPullFromPage?.committedSummary?.createdPackages ?? 0),
          mergedOrders: orderPullFromPage?.committedSummary?.mergedOrders ?? 0,
          cancelledPreMake: orderPullFromPage?.committedSummary?.cancelledPreMake ?? 0,
          ...(orderPullFromPage?.committedSummary?.skippedOrderErrors?.length ? { skippedOrderErrors: orderPullFromPage.committedSummary.skippedOrderErrors } : {}),
          ...(anyCsvCommitted || batch.cancelPickupIds.size > 0 ? { cancelPickupPendingPackageIds: [...batch.cancelPickupIds] } : {}),
        },
      };
    } else {
      try {
        res = await pullOrdersViaDriverOrAdapter(ctx, token, opts, {
          onSyncedDeltaProbe: (s) => { st.lastSyncedDeltaProbe = s; ctx.saveDeltaProbe(s); },
        });
      } catch (err) {
        if ((st.config.syncMode ?? "auto") === "auto" && /truncated|截断/i.test(errMsg(err))) {
          st.lastOverflowAt = deps.nowFn();
          ctx.log("warn", `页面直抓触发分页截断，已记录溢出时间戳以自动切换后台售后导出（订单保持分页直抓）：${errMsg(err)}`);
          ctx.notifyHumanAlert("overflow_csv", "无限天真 · 已触发自动切换表格导单", `页面直抓分页截断（${errMsg(err).slice(0, 80)}），工作站将在后续巡航自动切换后台售后导表`, "warn");
        }
        throw err;
      }
    }
    ctx.resetBrowserFailures();
    st.initialCruiseCompleted = true;
    ctx.clearResolvedDispatchWalCardsIfDiskClean();
    st.lastOrderPull = res;
    if (res.highRiskMakingRefunds.length > 0 && !csvPostIngestHandled) {
      const prefetched = res.highRiskMakingRefundCards ?? {};
      const missingIds = res.highRiskMakingRefunds.filter((oid) => !prefetched[oid]);
      const extraMap = missingIds.length > 0 && st.cloud ? await batchLookupFulfillmentCards(st.cloud, missingIds) : new Map<string, OrderFulfillmentCard>();
      emitMakingRefundAlerts(ctx, res.highRiskMakingRefunds, (oid) => prefetched[oid] ?? extraMap.get(oid), false);
    }
    if (res.overflowWarning?.overflow) {
      st.lastOverflowAt = deps.nowFn();
      ctx.log("warn", `单量接近/超出页面直抓阈值（${res.overflowWarning.utilizationPct}%）：${res.overflowWarning.reason ?? "建议切定时导出 CSV"}`);
      ctx.notifyHumanAlert("overflow_csv", "无限天真 · 建议切换表格导单", `当前单量已达页面直调阈值 ${res.overflowWarning.utilizationPct}%，请前往总控台切定时导表`, "warn");
    }
    const pendingCancelIds = res.committedSummary?.cancelPickupPendingPackageIds, nowCancelCheckMs = deps.nowFn();
    const hasExpiredCancelCooldown = [...st.cancelPickupCooldownUntil.values()].some((until) => until <= nowCancelCheckMs);
    const hasUnexpiredCancelCooldown = [...st.cancelPickupCooldownUntil.values()].some((until) => until > nowCancelCheckMs);
    const hasDueAutoCancel = hasExpiredCancelCooldown || (st.hasPendingAutoCancelRetry && !hasUnexpiredCancelCooldown);
    const canRunAutoCancel = st.config.autoCancelUnpickedRefunds !== false && Boolean(st.cloud) && (st.config.channelDriver === "ego_cdp" || deps.usesBrowserForDispatch);
    if (canRunAutoCancel && res.captureMetrics?.deltaProbeShortCircuited && !hasDueAutoCancel && !st.cloudHasPendingCancelPickup) await ctx.sendCloudHeartbeat();
    const triggeredByCloudPending = st.cloudHasPendingCancelPickup;
    if (canRunAutoCancel && (hasDueAutoCancel || triggeredByCloudPending || (!res.captureMetrics?.deltaProbeShortCircuited && (pendingCancelIds === undefined || pendingCancelIds.length > 0)))) {
      if (triggeredByCloudPending) st.cloudHasPendingCancelPickup = false;
      await ctx.processPendingAutoCancels(token, hasDueAutoCancel || triggeredByCloudPending ? undefined : pendingCancelIds);
    }
    if (!st.riskPaused && !ctx.isAborting()) {
      await ctx.runAutoReshipIfEligible(st.config.autopilotMode, token);
      if (!opts?.pullOnly && st.config.autopilotEnabled && st.cloud && !st.riskPaused && !ctx.isAborting() && st.config.cloudEndpointUrl.trim() === runStartEndpoint) {
        await maybeAutoSyncPendingWeaverAddresses({
          cloud: st.cloud, now: deps.nowFn(), channelDriver: st.config.channelDriver, shopId: st.config.doudianShopId, state: st.addressAutoSyncState,
          prepare: (a) => {
            const blocked = guardAddressPrefillDrift(ctx, a);
            return blocked ? Promise.resolve(blocked) : deps.opts.adapter.prepareWeaverAddressSync(a, { lockToken: token });
          },
          onAlert: (title, detail, key) => { ctx.pushException({ kind: "system_error", severity: "warn", title, detail, sourcePhase: "address_sync" }); ctx.notifyHumanAlert("address_sync", title, detail, "warn", key); },
        });
      }
    }
    ctx.log("ok", res.captureMetrics?.deltaProbeShortCircuited
      ? `订单售后轻探针命中零增量短路（${res.captureMetrics.durationMs ?? 0}ms），已跳过全量翻页`
      : `订单售后同步完成：订单 ${res.ordersCount}，有效售后 ${res.aftersalesCount}，高危制作中退单 ${res.highRiskMakingRefunds.length}`);
    return res;
  }, { suppressOnIdleOnSuccess: suppressFirstIdle });

  for (const sp of buildPoisonOrderAlertSpecs(orders)) {
    ctx.log("warn", sp.detail); ctx.pushException({ kind: "system_error", severity: "critical", title: sp.cardTitle, detail: sp.detail });
    ctx.notifyHumanAlert(sp.alertType, sp.alertTitle, sp.detail, "critical", sp.dedupeKey); ctx.emit();
  }
  if (opts?.pullOnly) return { orders };
  if (!st.config.enableAutoStockCruise || !st.cloud || st.riskPaused || st.manualStopped || ctx.isRunning()) { ctx.fireOnIdleIfReady(); return { orders }; }
  const nowStockMs = deps.nowFn(), stockElapsedDue = st.lastAutoStockCruiseAt === 0 || nowStockMs >= st.nextAutoStockCruiseAt;
  if (!stockElapsedDue && !(await hasCloudSafeStockDropOp(ctx))) {
    if (orders.captureMetrics?.deltaProbeShortCircuited) ctx.log("info", "订单售后零增量，本轮跳过自动库存巡航（降低抖店商品接口频次防风控）");
    ctx.fireOnIdleIfReady();
    return { orders };
  }
  return { orders, stock: await ctx.runSafeStockCruise() };
}

export async function runSafeStockCruiseOp(ctx: EngineContext, opts?: { horizonDays?: number; shareWeights?: Record<string, number> }): Promise<StockSyncResult> {
  const { st, deps } = ctx;
  ctx.assertNotRiskPaused("stock_update");
  return ctx.runExclusive("sync_stock", "正在按产能水位与免税红线校准抖店库存...", async (token) => {
    const planSrc = st.config.cloudEndpointUrl.trim(), initialStage = st.activeRunEnvStage ?? ctx.getCloudEnvStage();
    const stockOrigin = ctx.resolveFirewallDoudianOrigin("stock_update");
    await ctx.ensureLiveShopIdentity("安全库存巡航", token);
    if (stockOrigin && !isLoopbackHttpUrl(stockOrigin) && resolveEffectiveWriteStage({ cloudEndpointUrl: planSrc, envStage: initialStage }) === "local") {
      ctx.assertEngineWriteAllowed("stock_update", { sourceCloudEndpointUrl: planSrc, sourceEnvStage: initialStage });
    }
    if (!st.cloud) throw new Error("未连接云端后台，无法获取安全库存水位");
    const cloudSnap = await resolveSafeStockCloudSettings({
      syncCloudSettings: () => ctx.syncCloudSettings(), cachedSettings: st.cloudSettings,
      isRiskOrAuthError: (err) => Boolean(classifyRiskOrAuthError(err)), onTransientFallback: (msg) => ctx.log("warn", msg),
    });
    const horizonDays = opts?.horizonDays ?? (isPosNum(cloudSnap?.dispatch?.douyinHorizonDays) ? cloudSnap.dispatch.douyinHorizonDays : 5);
    const warnThresholdFen = isPosNum(cloudSnap?.entity?.monthlyRevenueTaxAlertFen) ? cloudSnap.entity.monthlyRevenueTaxAlertFen : undefined;
    const hardStopFen = isPosNum(cloudSnap?.entity?.taxBrakeFen) ? cloudSnap.entity.taxBrakeFen : undefined;
    const [plan, overview, assets] = await Promise.all([
      st.cloud.invoke(
        "admin.liveSafeStockPlan", { horizonDays, ...(opts?.shareWeights ? { shareWeights: opts.shareWeights } : {}), doudianShopId: st.config.doudianShopId },
      ),
      st.cloud.invoke("admin.overview", {}),
      st.cloud.invoke("admin.listCatalogStudioAssets", {}),
    ]);
    ctx.recordOverviewEnvStage(overview, planSrc);
    const planSrcStage = st.activeRunEnvStage ?? ctx.getCloudEnvStage(), currentMonthSalesFen = Number(overview?.currentMonthSalesFen ?? 0);
    const { targets, brakeHitReason } = computeSafeStockCruiseTargets({
      plan, assets, currentMonthSalesFen, legalEntityId: cloudSnap?.entity?.legalEntityId, warnThresholdFen, hardStopFen, shareWeights: opts?.shareWeights,
    });
    if (brakeHitReason) {
      const taxSeverity = currentMonthSalesFen >= (hardStopFen ?? 9_500_000) ? "critical" : "warn";
      ctx.pushException({ kind: "tax_redline", severity: taxSeverity, title: "个体户月度免税红线自动刹车已触发", detail: brakeHitReason });
      ctx.notifyHumanAlert("tax_redline", "无限天真 · 月度免税红线自动刹车已触发", brakeHitReason, taxSeverity);
    }
    ctx.assertEngineWriteAllowed("stock_update", {
      sourceCloudEndpointUrl: planSrc, sourceEnvStage: planSrcStage,
      target: { productIds: targets.map((t) => t.productId).filter((s): s is string => Boolean(s)), skuCodes: targets.map((t) => t.skuCode).filter(Boolean) },
    });
    const cliff = evaluateStockCliffProtection({
      targets, prevTargetBySku: st.lastSyncedTargetStockBySku, taxBrakeHit: Boolean(brakeHitReason),
    });
    if (cliff.blocked && cliff.reason) {
      recordEngineStockCliffBlocked(ctx, cliff.reason);
      const blockedRes: StockSyncResult = { driver: st.config.channelDriver, updated: 0, skippedAligned: 0, readbackMismatches: [cliff.reason], details: [] };
      st.lastStockSync = blockedRes;
      ctx.log("error", cliff.reason);
      ctx.pushException({ kind: "stock_mismatch", severity: "critical", title: "安全库存断崖清零保护已拦停写入", detail: cliff.reason, fallbackXlsxAction: "stock" });
      ctx.notifyHumanAlert("stock_cliff_blocked", "无限天真 · 库存断崖清零熔断", cliff.reason, "critical");
      return blockedRes;
    }
    const res = await deps.opts.adapter.syncProductSafeStocks(targets, { lockToken: token });
    const syncedAt = deps.nowFn();
    st.lastStockSync = res; st.lastAutoStockCruiseAt = syncedAt;
    if (res.readbackMismatches.length > 0) {
      st.nextAutoStockCruiseAt = syncedAt + 10 * 60_000;
      const mismatchDetail = res.readbackMismatches.slice(0, 3).join("；");
      ctx.pushException({ kind: "stock_mismatch", severity: "warn", title: `库存自动校准存在 ${res.readbackMismatches.length} 项未对齐`, detail: mismatchDetail, fallbackXlsxAction: "stock" });
      ctx.notifyHumanAlert("stock_mismatch", `无限天真 · 库存校准 ${res.readbackMismatches.length} 项未对齐`, mismatchDetail, "critical", [...res.readbackMismatches].sort().slice(0, 5).join(","));
      recordEngineReadbackOutcome(ctx, { ok: false, failureCount: res.readbackMismatches.length, reason: mismatchDetail });
      for (const d of res.details ?? []) {
        if (d.action === "updated" || d.action === "skipped_aligned") {
          const target = targets.find((t) => t.skuCode === d.skuCode);
          if (target) st.lastSyncedTargetStockBySku.set(target.skuCode, target.targetStock);
        }
      }
    } else {
      st.nextAutoStockCruiseAt = syncedAt + 60 * 60_000;
      recordEngineReadbackOutcome(ctx, { ok: true });
      for (const t of targets) st.lastSyncedTargetStockBySku.set(t.skuCode, t.targetStock);
    }
    deps.opts.onStockCruiseStatePersist?.({ lastAutoStockCruiseAt: st.lastAutoStockCruiseAt, lastSyncedTargetStockBySku: Object.fromEntries(st.lastSyncedTargetStockBySku.entries()) });
    ctx.log("ok", `安全库存巡航完成：更新 ${res.updated} 款，已对齐 ${res.skippedAligned} 款，异常 ${res.readbackMismatches.length} 项`);
    return res;
  });
}
