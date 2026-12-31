import {
  DOUDIAN_API_ENDPOINTS,
  assertOutboundDoudianOrderId,
  classifyWorkstationFault,
  doesAftersaleRowMatchTargetOrder,
  formatOutboundDoudianOrderIds,
  normalizeCarrierCode,
  normalizeDoudianShopId,
  parseDoudianExternalOrderId,
  stripSyntheticChildSuffix,
  toOutboundDoudianOrderId,
  type DoudianOutboundOrderId,
  type EnvStage,
} from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { BrowserLockToken } from "../browserSession.ts";
import {
  buildParentOrderIdByTarget,
  commitDouyinBatchToCloud,
  evaluateDispatchSnapshots,
} from "../domainHelpers.ts";
import {
  toAutoReshipOutcome,
  toCancelPickupOutcome,
  toDispatchExecutionOutcome,
} from "../ego/bookingOutcome.ts";
import type {
  CancelPickupExecutionResult,
  EgoBrowserTransport,
} from "../egoDriver.ts";
import { errMsg } from "../fsUtils.ts";
import {
  mergeDoudianAftersaleResponses,
  mergeDoudianParcelResponses,
  type ParsedAftersaleRow,
} from "../jsonParsers.ts";
import {
  decideAutoReshipPostBookOutcome,
  decideAutoReshipPostCancelStep,
  decideAutoReshipPreCancelGate,
} from "../kernel/dispatchReship.kernel.ts";
import { failedOutcome, okOutcome, unknownOutcome } from "../outcome.ts";
import { rethrowIfDoudianRiskError } from "../rules/doudianRiskRules.ts";
import {
  assertPersistentDispatchWalPath,
  hasSubmittingDispatchCheckpoint,
  normalizeDispatchWalPath,
  removeDispatchCheckpoint,
  upsertDispatchCheckpoint,
} from "../stateStore.ts";
import { buildAutoReshipBaseInput, runAutoReshipPrequote } from "./autoReshipPrequote.ts";
import { assertValidAftersaleCapture } from "./cdpCatalogAndPullOps.ts";
import {
  assertCaptureHealthy,
  assertMatchedJson,
  isRiskOrAuthFault,
  type AutoReshipDetail,
  type AutoReshipResult,
  type CaptureEndpointFn,
  type CdpDispatchConfig,
  type DryRunOnlinePostParams,
  type DryRunOnlinePostResult,
  type WorkstationCloudClient,
} from "./cdpDriverTypes.ts";
import {
  collectPendingReshipWalEntries,
  extractFailedLogisticsImportIds,
} from "./dispatchWalReconciler.ts";

export async function cancelScheduledPickupOp(
  deps: {
    transport: EgoBrowserTransport;
    getLocators: () => DoudianLocatorsConfig;
  },
  params: {
    externalOrderId: DoudianOutboundOrderId;
    trackingNo?: string;
    weaverNo?: string;
    lockToken: BrowserLockToken;
  },
): Promise<CancelPickupExecutionResult> {
  const outboundOrderId: DoudianOutboundOrderId = assertOutboundDoudianOrderId(params.externalOrderId);
  const raw: CancelPickupExecutionResult = (await deps.transport.cancelOnlinePostPickup?.({
    externalOrderId: outboundOrderId,
    trackingNo: params.trackingNo,
    ...(params.weaverNo ? { weaverNo: params.weaverNo } : {}),
    locators: deps.getLocators().writers.onlinePost,
    lockToken: params.lockToken,
  })) ?? { outcome: "cancel_failed", detail: "当前传输层未启用自动取消寄件能力，请人工去抖店取消" };
  return { ...raw, writeOutcome: toCancelPickupOutcome(raw) };
}

export async function executeAutoReshipTasksOp(
  deps: {
    transport: EgoBrowserTransport;
    cloud?: WorkstationCloudClient;
    walPath: string | null | undefined;
    nowFn: () => number;
    waybillRetryDelaysMs: readonly number[];
    getLocators: () => DoudianLocatorsConfig;
    getDispatchConfig: () => CdpDispatchConfig;
    getCloudEnvStage?: () => EnvStage | undefined;
    getShouldAbort: () => (() => boolean) | undefined;
    captureEndpoint: CaptureEndpointFn;
    hasPendingDispatchCheckpoint: () => boolean;
    reconcilePendingDispatchWal: (forceReconcile: boolean) => Promise<void>;
    cancelScheduledPickup: (params: {
      externalOrderId: DoudianOutboundOrderId;
      trackingNo?: string;
      weaverNo?: string;
      lockToken: BrowserLockToken;
    }) => Promise<CancelPickupExecutionResult>;
  },
  opts: {
    shouldAbort?: () => boolean;
    assertWriteAllowed?: (action: "cancel_pickup" | "dispatch_submit", weaverNo: string) => void;
    checkSameCloudEnv?: () => boolean;
  } | undefined,
  lockToken: BrowserLockToken,
): Promise<AutoReshipResult> {
  const details: AutoReshipDetail[] = [];
  let attempted = 0, reshipped = 0, alreadyPickedUp = 0, failed = 0;
  const finishReship = () => {
    const pendingWalEntries = collectPendingReshipWalEntries(deps.walPath);
    const failureSummary = details.filter((d) => d.outcome === "cancel_failed" || d.outcome === "rebook_failed").map((d) => d.reason || d.outcome).slice(0, 3).join("；");
    return {
      attempted, reshipped, alreadyPickedUp, failed, details,
      outcome: toAutoReshipOutcome({ attempted, reshipped, alreadyPickedUp, failed, hasPendingWal: pendingWalEntries.length > 0, failureSummary }),
      ...(pendingWalEntries.length > 0 ? { pendingWalEntries } : {}),
    };
  };
  const shouldAbort = () => Boolean(opts?.shouldAbort?.() || deps.getShouldAbort()?.());
  if (!deps.cloud || shouldAbort()) {
    return finishReship();
  }
  if (opts?.checkSameCloudEnv && !opts.checkSameCloudEnv()) {
    throw new Error("CLOUD_ENV_MISMATCH: 云端环境已切换，中止自动换发");
  }
  if (deps.hasPendingDispatchCheckpoint() || hasSubmittingDispatchCheckpoint(deps.walPath)) {
    await deps.reconcilePendingDispatchWal(false);
  }
  const cfg = deps.getDispatchConfig();
  const walScopeFields = {
    ...(cfg.doudianShopId ? { doudianShopId: normalizeDoudianShopId(cfg.doudianShopId) } : {}),
    ...(deps.getCloudEnvStage?.() ? { cloudEnvStage: deps.getCloudEnvStage() } : {}),
  };
  const snap = await deps.cloud.invoke("admin.getCopilotStateSnapshot", cfg.doudianShopId ? { doudianShopId: cfg.doudianShopId } : {});
  const tasks = Array.isArray(snap?.autoReshipTasks) ? snap.autoReshipTasks : [];
  if (tasks.length === 0) return finishReship();

  const parentMapByOrderId = new Map<string, string>();
  try {
    const queueRes = await deps.cloud.invoke(
      "admin.listDoudianDispatchQueue",
      { ...(cfg.doudianShopId ? { doudianShopId: cfg.doudianShopId } : {}), onlyEligibleNow: false },
    );
    for (const g of queueRes?.groups ?? []) {
      for (const [childId, parentId] of Object.entries(buildParentOrderIdByTarget(g))) {
        parentMapByOrderId.set(childId, parentId);
      }
    }
  } catch (err) {
    if (classifyWorkstationFault(err).code === "CLOUD_AUTH_EXPIRED") throw err;
  }

  const nowFn = deps.nowFn;
  let fallbackAftersaleScan: { rows: ParsedAftersaleRow[]; unrecognizedStatusCount: number } | null = null;
  for (const task of tasks) {
    if (shouldAbort()) break;
    if (opts?.checkSameCloudEnv && !opts.checkSameCloudEnv()) {
      throw new Error("CLOUD_ENV_MISMATCH: 云端环境已切换，中止自动换发");
    }
    const rawExternalOrderIds = (task.externalOrderIds ?? []).map((s) => String(s ?? "").trim()).filter(Boolean);
    const targetOrderIds = [...new Set(rawExternalOrderIds)];
    const oldTrackingNo = String(task.trackingNo ?? "").trim();
    const weaverNo = String(task.weaverNo ?? "").trim();
    attempted++;
    const basicGate = decideAutoReshipPreCancelGate({ targetOrderIds, oldTrackingNo, unrecognizedAftersaleStatusCount: 0, usedFallbackAftersaleScan: false, matchedActiveRefundCount: 0, cancelOnly: Boolean(task.cancelOnly) });
    if (basicGate.kind === "block_before_cancel") {
      failed++;
      details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "cancel_failed", reason: basicGate.reason, writeOutcome: failedOutcome(basicGate.reason) });
      continue;
    }

    const taskParentMap: Record<string, string> = {};
    const taskParents = (task.parentExternalOrderIds ?? []).map((s) => String(s ?? "").trim()).filter(Boolean);
    if (taskParents.length === rawExternalOrderIds.length && taskParents.length > 0) {
      for (let i = 0; i < rawExternalOrderIds.length; i++) {
        const cid = rawExternalOrderIds[i]!;
        const pid = taskParents[i]!;
        if (pid && pid !== cid) taskParentMap[cid] = pid;
      }
    } else if (taskParents.length === 1) {
      for (const cid of targetOrderIds) {
        if (taskParents[0]! !== cid) taskParentMap[cid] = taskParents[0]!;
      }
    }
    for (const oid of targetOrderIds) {
      if (!taskParentMap[oid]) {
        const mapped = parentMapByOrderId.get(oid);
        if (mapped && mapped !== oid) taskParentMap[oid] = mapped;
      }
    }
    const hasTaskParentMap = Object.keys(taskParentMap).length > 0;

    // 取消原运单前先做实时退单核对（含无 queryAftersalesByOrderIds 时的全量售后回退扫描）
    const liveRefundedOrderIds: string[] = [];
    let activeRefundRows: ParsedAftersaleRow[] = [];
    let unrecognizedAftersaleStatusCount = 0;
    const usedFallbackAftersaleScan = typeof deps.transport.queryAftersalesByOrderIds !== "function";
    if (!usedFallbackAftersaleScan) {
      const queryIds: DoudianOutboundOrderId[] = formatOutboundDoudianOrderIds(
        targetOrderIds.flatMap((oid) => [oid, taskParentMap[oid]].filter((x): x is string => Boolean(x))),
      );
      if (queryIds.length > 0) {
        const cap = await deps.transport.queryAftersalesByOrderIds!(queryIds);
        assertCaptureHealthy(cap, "换发取消前实时退单核对");
        const merged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(cap, "换发取消前实时退单核对"));
        unrecognizedAftersaleStatusCount = merged.unrecognizedStatusCount;
        activeRefundRows = merged.rows;
      }
    } else {
      if (!fallbackAftersaleScan) {
        const afterStart30dSec = Math.floor(nowFn() / 1000) - 30 * 86400;
        const cap = await deps.captureEndpoint("aftersaleList", "换发取消前全量售后巡检", {
          paginate: true, maxPages: 30, preferMaxPageSize: true, stopBeforeEpochSec: afterStart30dSec, applyTimeStartSec: afterStart30dSec,
        });
        const merged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(cap, "换发取消前全量售后巡检"));
        fallbackAftersaleScan = { rows: merged.rows, unrecognizedStatusCount: merged.unrecognizedStatusCount };
      }
      unrecognizedAftersaleStatusCount = fallbackAftersaleScan.unrecognizedStatusCount;
      activeRefundRows = fallbackAftersaleScan.rows;
    }
    for (const r of activeRefundRows) {
      const ext = r.externalOrderId?.trim() ?? "";
      const parsed = parseDoudianExternalOrderId(ext, r.parentExternalOrderId);
      if (ext) liveRefundedOrderIds.push(ext);
      if (parsed.kind === "parent_or_single" || parsed.kind === "synthetic_slot") liveRefundedOrderIds.push(parsed.parentId);
    }
    const matchedRows = activeRefundRows.filter((r) =>
      targetOrderIds.some((oid) => doesAftersaleRowMatchTargetOrder({ externalOrderId: oid, parentExternalOrderId: taskParentMap[oid] }, r)),
    );
    const aftersaleGate = decideAutoReshipPreCancelGate({ targetOrderIds, oldTrackingNo, unrecognizedAftersaleStatusCount, usedFallbackAftersaleScan, matchedActiveRefundCount: matchedRows.length, cancelOnly: Boolean(task.cancelOnly) });
    if (aftersaleGate.kind === "block_before_cancel") {
      if (aftersaleGate.syncRefunds && matchedRows.length > 0) {
        await commitDouyinBatchToCloud({
          cloud: deps.cloud, orderRows: [], refundRows: matchedRows, doudianShopId: cfg.doudianShopId,
          chunkSize: 250, autoDispatchNow: false, skipWhenAllEmpty: true,
        });
      }
      failed++;
      details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "cancel_failed", reason: aftersaleGate.reason, writeOutcome: failedOutcome(aftersaleGate.reason) });
      continue;
    }

    const excludedCarriers = [...new Set([...(task.excludedCarriers ?? []), ...(task.failedCarrierCode ? [task.failedCarrierCode] : [])].map((s) => String(s ?? "").trim()).filter(Boolean))];
    const blockedCarriers = [...new Set((task.blockedCarriers ?? []).map((s) => String(s ?? "").trim()).filter(Boolean))];
    const outboundTargetIds: DoudianOutboundOrderId[] = [...new Set(targetOrderIds.map((oid) => toOutboundDoudianOrderId(oid, taskParentMap[oid])))];
    const reshipInput = !task.cancelOnly ? buildAutoReshipBaseInput({ task, targetOrderIds: outboundTargetIds, taskParentMap, hasTaskParentMap, cfg, liveRefundedOrderIds, excludedCarriers, blockedCarriers }) : undefined;
    if (reshipInput) {
      const pre = await runAutoReshipPrequote({ transport: deps.transport, input: reshipInput, locators: deps.getLocators().writers.onlinePost, lockToken, shouldAbort, preferDirectRpc: cfg.onlinePostDirectRpc });
      const preGate = decideAutoReshipPreCancelGate({ targetOrderIds, oldTrackingNo, unrecognizedAftersaleStatusCount: 0, usedFallbackAftersaleScan: false, matchedActiveRefundCount: 0, cancelOnly: false, prequoteVerdict: pre.verdict, prequoteReason: pre.reason });
      if (preGate.kind === "abort_risk") throw new Error(preGate.reason);
      if (preGate.kind === "block_before_cancel") {
        failed++;
        details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "cancel_failed", reason: preGate.reason, writeOutcome: failedOutcome(preGate.reason) });
        continue;
      }
    }

    const reshipPersistentWalPath = task.cancelOnly
      ? normalizeDispatchWalPath(deps.walPath)
      : assertPersistentDispatchWalPath(deps.walPath, "自动换发重约");
    opts?.assertWriteAllowed?.("cancel_pickup", weaverNo);
    const cancelTargetOrderId: DoudianOutboundOrderId = toOutboundDoudianOrderId(
      taskParentMap[targetOrderIds[0]!] ?? targetOrderIds[0]!,
      taskParentMap[targetOrderIds[0]!],
    );
    const cRes = await deps.cancelScheduledPickup({
      externalOrderId: cancelTargetOrderId,
      trackingNo: oldTrackingNo,
      ...(weaverNo ? { weaverNo } : {}),
      lockToken,
    });
    if (cRes.outcome !== "cancelled") rethrowIfDoudianRiskError(cRes.detail);
    const reshipCpKey = `reship:${task.packageId}`;
    const recordCancelOnly = async (reason: string): Promise<{ ok: true } | { ok: false; error: string }> => {
      try {
        await deps.cloud!.invoke("admin.recordAutoReshipCancelOnly", {
          packageId: task.packageId, ...(task.failedCarrierCode ? { failedCarrierCode: task.failedCarrierCode } : {}),
          expectedTrackingNo: oldTrackingNo, reason,
        });
        return { ok: true };
      } catch (err) {
        if (classifyWorkstationFault(err).code === "CLOUD_AUTH_EXPIRED") throw err;
        return { ok: false, error: errMsg(err) };
      }
    };
    const postCancelStep = decideAutoReshipPostCancelStep({
      cancelOutcome: cRes.outcome, cancelDetail: cRes.detail, cancelOnly: Boolean(task.cancelOnly),
      shouldAbort: shouldAbort(), sameCloudEnv: !opts?.checkSameCloudEnv || opts.checkSameCloudEnv(),
    });
    if (postCancelStep.kind === "sync_already_picked_up") {
      try {
        const up = await deps.cloud.invoke("admin.importDouyinLogistics", {
          rows: targetOrderIds.map((externalOrderId) => ({
            externalOrderId,
            ...(taskParentMap[externalOrderId] ? { parentExternalOrderId: taskParentMap[externalOrderId] } : {}),
            trackingNo: oldTrackingNo,
            ...(task.failedCarrierCode ? { carrierCode: task.failedCarrierCode } : {}),
            pickedUpAtMs: nowFn(),
          })),
        });
        const parsedUp = extractFailedLogisticsImportIds(up, targetOrderIds);
        if (parsedUp.notFoundCount > 0 || parsedUp.hasAnyCasConflict) {
          failed++;
          const reason = `包裹已揽收但云端未命中或冲突（notFound=${(up?.notFoundIds ?? []).join(",")}, conflict=${(up?.casConflictExternalOrderIds ?? up?.casConflictIds ?? []).join(",")}）`;
          details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "cancel_failed", reason, writeOutcome: unknownOutcome(reason) });
          continue;
        }
      } catch (err) {
        const fc = classifyWorkstationFault(err).code;
        if (fc === "DOUDIAN_AUTH_EXPIRED" || fc === "CLOUD_AUTH_EXPIRED" || fc === "DOUDIAN_RISK_CHALLENGE" || fc === "DOUDIAN_RATE_LIMITED") throw err;
        failed++;
        const reason = `包裹已揽收但云端同步揽收状态失败：${errMsg(err)}`;
        details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "cancel_failed", reason, writeOutcome: unknownOutcome(reason) });
        continue;
      }
      alreadyPickedUp++;
      details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "already_picked_up", reason: cRes.detail, writeOutcome: okOutcome({ outcome: "already_picked_up" }) });
      continue;
    }
    if (postCancelStep.kind === "fail_cancel") {
      failed++;
      const cancelOut = toCancelPickupOutcome(cRes);
      details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "cancel_failed", reason: cRes.detail, writeOutcome: cancelOut.status === "unknown" ? cancelOut : failedOutcome(postCancelStep.reason) });
      continue;
    }
    if (postCancelStep.kind === "reset_cancel_only_pickup") {
      try {
        await deps.cloud.invoke("admin.resetCancelledDouyinPickup", { packageId: task.packageId, trackingNo: oldTrackingNo, reason: task.reason || "织女抖店地址变更自动撤旧单释放替换锁" });
        reshipped++;
        details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "reshipped", reason: task.reason || "已自动取消旧址待揽收运单并释放地址替换锁", writeOutcome: okOutcome({ outcome: "reshipped" }) });
      } catch (err) {
        if (classifyWorkstationFault(err).code === "CLOUD_AUTH_EXPIRED") throw err;
        failed++;
        const reason = `已取消旧址运单 ${oldTrackingNo} 但云端重置失败：${errMsg(err)}`;
        details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "rebook_failed", reason, writeOutcome: unknownOutcome(reason) });
      }
      continue;
    }
    if (postCancelStep.kind === "abort_after_cancel_record_cancel_only") {
      const cancelOnlyRes = await recordCancelOnly(postCancelStep.reason);
      if (postCancelStep.isEnvMismatch) throw new Error("CLOUD_ENV_MISMATCH: 云端环境已切换，中止自动换发重约");
      const cancelOnlyWarn = cancelOnlyRes.ok ? "" : `（警告：原运单已在抖店取消，但上报云端 recordAutoReshipCancelOnly 失败：${cancelOnlyRes.error}）`;
      failed++;
      const reason = `收到停止指令，取消原运单后未执行重约，已降级待重约${cancelOnlyWarn}`;
      details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "rebook_failed", reason, writeOutcome: failedOutcome(reason) });
      break;
    }

    try {
      opts?.assertWriteAllowed?.("dispatch_submit", weaverNo);
    } catch (err) {
      await recordCancelOnly(`写防火墙拦截重约：${errMsg(err)}`);
      throw err;
    }

    let reshipWalWriteAttempted = false;
    let reshipWalWritten = false;
    let exec: Awaited<ReturnType<EgoBrowserTransport["executeOnlinePostGroup"]>>;
    try {
      exec = await deps.transport.executeOnlinePostGroup({
        input: reshipInput!,
        locators: deps.getLocators().writers.onlinePost,
        lockToken,
        shouldAbort,
        beforeSubmitClick: async () => {
          reshipWalWriteAttempted = true;
          upsertDispatchCheckpoint(reshipPersistentWalPath, {
            checkpointKey: reshipCpKey,
            status: "submitting",
            ...walScopeFields,
            weaverId: task.weaverId,
            weaverNo,
            targetOrderIds: [...targetOrderIds],
            ...(hasTaskParentMap ? { parentOrderIdByTarget: taskParentMap } : {}),
            packageId: task.packageId,
            ...(oldTrackingNo ? { previousTrackingNo: oldTrackingNo } : {}),
            ...(task.failedCarrierCode ? { failedCarrierCode: task.failedCarrierCode } : {}),
            updatedAt: nowFn(),
          });
          reshipWalWritten = true;
        },
      });
    } catch (rebookErr) {
      if (reshipWalWriteAttempted && !reshipWalWritten) {
        await recordCancelOnly(`换发重约写发件 WAL 失败，原运单已取消：${errMsg(rebookErr)}`);
      }
      throw rebookErr;
    }

    const execOutcome = toDispatchExecutionOutcome(exec);
    const isAmbiguousExec = Boolean(exec.ambiguous) || execOutcome.status === "unknown";
    const matchedWaybill = (exec.capturedWaybills ?? []).find(
      (w) => (targetOrderIds.includes(w.externalOrderId.trim()) || outboundTargetIds.includes(w.externalOrderId.trim() as DoudianOutboundOrderId)) && w.trackingNo.trim() && w.trackingNo.trim() !== oldTrackingNo,
    );
    let newTrackingNo = matchedWaybill?.trackingNo.trim()
      || exec.capturedTrackingNos.map((t) => t.trim()).find((t) => Boolean(t) && t !== oldTrackingNo);
    let newCarrierCode = matchedWaybill?.carrierCode?.trim()
      || normalizeCarrierCode(exec.secondSnapshot?.selectedCarrierText || exec.firstSnapshot?.selectedCarrierText);

    const evalPostBook = (backfillAttempted: boolean) =>
      decideAutoReshipPostBookOutcome({
        submitted: exec.submitted, ok: exec.ok, ambiguous: isAmbiguousExec,
        failedOrderIds: exec.failedOrderIds, error: exec.error, newTrackingNo, newCarrierCode,
        authRedirected: exec.authRedirected, captchaDetected: exec.captchaDetected, backfillAttempted,
      });

    let postBook = evalPostBook(false);
    if (postBook.kind === "abort_risk") {
      if (postBook.shouldClearWalAndRecordCancelOnly) {
        if (deps.walPath) removeDispatchCheckpoint(deps.walPath, task.weaverId, { checkpointKey: reshipCpKey });
        await recordCancelOnly(exec.error || (exec.authRedirected ? "AUTH_EXPIRED" : "CAPTCHA_REQUIRED"));
      }
      throw new Error(postBook.error);
    }

    if (postBook.kind === "needs_parcel_backfill") {
      const candidateTokens = new Set(targetOrderIds.flatMap((oid) => [oid, stripSyntheticChildSuffix(oid), taskParentMap[oid]].filter((x): x is string => Boolean(x))));
      for (const delayMs of deps.waybillRetryDelaysMs) {
        if (newTrackingNo || shouldAbort()) break;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        try {
          const pcCap = await deps.captureEndpoint("parcelCenter", "换发重约运单回补", { paginate: true, maxPages: 3, noAutoRecover: true });
          const pcValid = assertMatchedJson(pcCap, DOUDIAN_API_ENDPOINTS.parcelPackageList, "换发重约运单回补", "包裹", "跳过无效响应并重试");
          const pcMerged = mergeDoudianParcelResponses(pcValid);
          const recovered = pcMerged.logisticsRows.find((r) => {
            const tn = String(r.trackingNo ?? "").trim();
            const oidHit = candidateTokens.has(r.externalOrderId.trim()) || Boolean(r.parentExternalOrderId && candidateTokens.has(r.parentExternalOrderId.trim()));
            return oidHit && Boolean(tn) && tn !== oldTrackingNo;
          });
          if (recovered?.trackingNo) {
            newTrackingNo = recovered.trackingNo.trim();
            if (!newCarrierCode && recovered.carrierCode) newCarrierCode = recovered.carrierCode;
          }
        } catch (backfillErr) {
          if (isRiskOrAuthFault(backfillErr)) throw backfillErr;
        }
      }
      postBook = evalPostBook(true);
    }

    if (postBook.kind === "record_reship") {
      const confirmedTrack = postBook.newTrackingNo;
      const confirmedCarrier = postBook.newCarrierCode;
      if (deps.walPath) {
        upsertDispatchCheckpoint(deps.walPath, {
          checkpointKey: reshipCpKey, ...walScopeFields, weaverId: task.weaverId, weaverNo, targetOrderIds: [...targetOrderIds],
          ...(hasTaskParentMap ? { parentOrderIdByTarget: taskParentMap } : {}),
          packageId: task.packageId,
          ...(oldTrackingNo ? { previousTrackingNo: oldTrackingNo } : {}),
          ...(task.failedCarrierCode ? { failedCarrierCode: task.failedCarrierCode } : {}),
          status: "pending_waybill_upload", trackingNos: [confirmedTrack],
          waybills: targetOrderIds.map((oid) => ({ externalOrderId: oid, trackingNo: confirmedTrack, ...(confirmedCarrier ? { carrierCode: confirmedCarrier } : {}) })),
          updatedAt: nowFn(),
        });
      }
      try {
        await deps.cloud.invoke("admin.recordAutoReship", {
          packageId: task.packageId, ...(task.failedCarrierCode ? { failedCarrierCode: task.failedCarrierCode } : {}),
          newTrackingNo: confirmedTrack, ...(confirmedCarrier ? { newCarrierCode: confirmedCarrier } : {}),
        });
        if (deps.walPath) removeDispatchCheckpoint(deps.walPath, task.weaverId, { checkpointKey: reshipCpKey });
        reshipped++;
        details.push({
          packageId: task.packageId, weaverNo, oldTrackingNo, newTrackingNo: confirmedTrack,
          ...(confirmedCarrier ? { newCarrierCode: confirmedCarrier } : {}),
          outcome: "reshipped", ...(task.reason ? { reason: task.reason } : {}),
          writeOutcome: okOutcome({ outcome: "reshipped", newTrackingNo: confirmedTrack, ...(confirmedCarrier ? { newCarrierCode: confirmedCarrier } : {}) }),
        });
      } catch (err) {
        const fc = classifyWorkstationFault(err).code;
        if (fc === "DOUDIAN_AUTH_EXPIRED" || fc === "CLOUD_AUTH_EXPIRED" || fc === "DOUDIAN_RISK_CHALLENGE" || fc === "DOUDIAN_RATE_LIMITED") throw err;
        let rollbackCancelErr = "";
        if (/INVALID_STATE_TRANSITION|状态已变更|已取消|售后/.test(errMsg(err))) {
          let cancelNewRes: CancelPickupExecutionResult | undefined;
          try {
            cancelNewRes = await deps.cancelScheduledPickup({ externalOrderId: cancelTargetOrderId, trackingNo: confirmedTrack, ...(weaverNo ? { weaverNo } : {}), lockToken });
            if (cancelNewRes?.outcome === "cancelled" && deps.walPath) {
              removeDispatchCheckpoint(deps.walPath, task.weaverId, { checkpointKey: reshipCpKey });
            }
          } catch (cancelErr) {
            rollbackCancelErr = `（且回滚取消新运单失败：${errMsg(cancelErr)}）`;
          }
          if (cancelNewRes?.outcome === "cancelled") {
            await recordCancelOnly("自动换发遇并发售后回滚取消新旧运单，释放待揽收运单号");
          }
        }
        failed++;
        const reason = `新运单 ${confirmedTrack} 已生成但云端登记换发失败：${errMsg(err)}${rollbackCancelErr}`;
        details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, newTrackingNo: confirmedTrack, ...(confirmedCarrier ? { newCarrierCode: confirmedCarrier } : {}), outcome: "rebook_failed", reason, writeOutcome: unknownOutcome(reason) });
      }
    } else if (postBook.kind === "fail_rebook") {
      let cancelOnlyWarn = "";
      if (postBook.shouldClearWalAndRecordCancelOnly) {
        if (deps.walPath) removeDispatchCheckpoint(deps.walPath, task.weaverId, { checkpointKey: reshipCpKey });
        const cancelOnlyRes = await recordCancelOnly(postBook.cancelOnlyReason);
        if (!cancelOnlyRes.ok) {
          cancelOnlyWarn = `（警告：原运单已在抖店取消，但上报云端 recordAutoReshipCancelOnly 失败：${cancelOnlyRes.error}）`;
        }
      }
      failed++;
      const reason = `${postBook.baseReason}${cancelOnlyWarn}`;
      details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "rebook_failed", reason, writeOutcome: postBook.isUncertain ? unknownOutcome(reason) : failedOutcome(reason) });
    }
  }

  return finishReship();
}

export async function dryRunOnlinePostSingleOrderOp(
  deps: {
    transport: EgoBrowserTransport;
    getLocators: () => DoudianLocatorsConfig;
    getDispatchConfig: () => CdpDispatchConfig;
  },
  params: DryRunOnlinePostParams,
  lockToken: BrowserLockToken,
): Promise<DryRunOnlinePostResult> {
  const cfg = deps.getDispatchConfig();
  const excluded = [...new Set((params.group.packages ?? []).flatMap((p) => p.excludedCarriers ?? []))];
  const groupParentMap = buildParentOrderIdByTarget(params.group);
  const outboundOrderId = toOutboundDoudianOrderId(params.orderId, groupParentMap[params.orderId]);
  const mappedParent = groupParentMap[params.orderId];
  const singleParentMap = mappedParent && mappedParent !== outboundOrderId ? { [outboundOrderId]: mappedParent } : undefined;
  const exec = await deps.transport.executeOnlinePostGroup({
    input: {
      weaverId: params.group.weaverId, weaverNo: params.group.weaverNo, doudianAddressAlias: params.group.doudianAddressAlias,
      targetOrderIds: [outboundOrderId],
      ...(singleParentMap ? { parentOrderIdByTarget: singleParentMap } : {}),
      primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier,
      blockedCarriers: params.group.blockedCarriers, ...(excluded.length > 0 ? { excludedCarriers: excluded } : {}),
      preferJdUrgentRelay: params.group.preferJdUrgentRelay, maxFreightFen: cfg.maxFreightFen,
      knownRefundedOrderIds: [...params.liveRefundedOrderIds], mode: "assist_fill", dryRunReset: true,
    },
    locators: deps.getLocators().writers.onlinePost,
    lockToken,
  });
  const { gate1, doubleSnapshotFailReason } = evaluateDispatchSnapshots({
    targetOrderIds: [outboundOrderId], group: params.group, primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier,
    maxFreightFen: cfg.maxFreightFen, liveRefundedOrderIds: params.liveRefundedOrderIds, excludedCarriers: excluded,
    ...(singleParentMap ? { parentOrderIdByTarget: singleParentMap } : {}),
    firstSnapshot: exec.firstSnapshot, secondSnapshot: exec.secondSnapshot, checkSecondEvenIfFirstFailed: true,
  });
  const blockingReasons: string[] = [];
  if (!gate1.allGreen) for (const g of gate1.gates) if (!g.passed && g.detail) blockingReasons.push(g.detail);
  if (doubleSnapshotFailReason) blockingReasons.push(doubleSnapshotFailReason);
  if (exec.submitted) blockingReasons.push("演练安全断言异常：dryRun 触发了提交");

  return {
    ok: blockingReasons.length === 0 && !exec.submitted,
    orderId: params.orderId, weaverId: params.group.weaverId, weaverNo: params.group.weaverNo,
    doudianAddressAlias: params.group.doudianAddressAlias,
    selectedAddressText: exec.firstSnapshot.selectedAddressText,
    selectedCarrierText: exec.firstSnapshot.selectedCarrierText,
    estimatedFreightFen: exec.firstSnapshot.estimatedFreightFen,
    maxFreightFen: cfg.maxFreightFen,
    allGatesGreen: blockingReasons.length === 0,
    blockingReasons,
    submitted: Boolean(exec.submitted),
    resetDone: Boolean(exec.resetDone),
  };
}
