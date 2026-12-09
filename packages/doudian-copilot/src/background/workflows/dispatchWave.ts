import { decideDispatchRecovery, querySafeRecoveryModel, shouldTripCircuitBreaker } from "../../core/autonomy.ts";
import { deduplicateScrapedLogistics, getCstDateKey } from "../../core/extractors.ts";
import type {
  CopilotSettings, DispatchGatePayload, DoudianAddressTodoItem,
  DoudianDispatchGroupItem, FourGateAssertionReport, ScrapedShippedRow,
} from "../../core/types.ts";
import {
  CONFIRM_WAIT_LEASE_TTL_MS, IDLE_TASK_TEXT, appendLog, callCloud, ensureDoudianPage,
  ensureHydrated, expireStaleAwaitingConfirmIfNeeded, getLiveState, handleAuthErrorIfDetected,
  hydrateBackgroundPageOnce, isPausedPhase, loadDailyProgress, loadSettings, notifyOperatorAlert, openCleanPage, pauseAutopilot,
  pauseForBlockingAlert, persistAutopilotState, releaseWorkflowLock, removeException,
  saveDailyProgress, sendTabCommandToId, setWavePhase, sleepHumanPace, swSleep, tripCircuitBreaker,
  tryAcquireWorkflowLockSync, upsertException, withWorkflow,
} from "../runtime.ts";
import {
  queryAftersalesForOrdersAndFlagMakingAlerts, syncAddressTodoExceptions,
} from "./syncAndReconcile.ts";

const DISPATCH_TOKEN_HEADROOM_MS = 30 * 60_000;

interface PrepareGroupResponse {
  report: FourGateAssertionReport;
  steps: string[];
  duplicateAddressDetected?: boolean;
  verifiedUniqueAddressCount?: number;
  matchedAddressOptions?: string[];
  foundOrderIds?: string[];
  missingOrderIds?: string[];
  riskFlaggedOrders?: Array<{ orderId: string; reasons: string[] }>;
  rowRefundedOrderIds?: string[];
}

async function pauseForIncompleteAftersaleCheck(
  afRes: Awaited<ReturnType<typeof queryAftersalesForOrdersAndFlagMakingAlerts>>,
): Promise<{ ok: false; summary: string }> {
  const alert = afRes.completeness.blockingAlerts[0];
  if (alert) {
    return pauseForBlockingAlert(alert, "aftersale_list", {
      captchaId: "captcha:pre_dispatch_refund",
      authTitle: "抖店登录已失效，发件退单核验已暂停",
      captchaTitle: "发件核验退单时遇抖店安全验证，已暂停发件",
      detail: `页面提示「${alert}」，处理后点「继续自动跑」确保绝不误发退单。`,
      authSummary: "抖店登录已失效已暂停发件",
      captchaSummary: "退单核验遇安全验证已暂停",
    });
  }
  await pauseAutopilot("paused_circuit_breaker", {
    id: "system:pre_dispatch_refund_incomplete",
    kind: "system_error",
    severity: "critical",
    title: "发件退单核验页未完整加载或状态不可识别，已暂停发件防误发",
    detail: afRes.completeGuard.blockReason ?? "为保证已退货绝不发货，已暂停本轮发件。",
    targetPageKind: "aftersale_list",
  });
  return { ok: false, summary: afRes.completeGuard.blockReason ?? "退单页未完整加载已暂停发件" };
}

async function recordBlockedRefundForGroup(
  g: DoudianDispatchGroupItem,
  hitRefunds: readonly string[],
  prefix: string,
  countWeaverSkipped: boolean,
): Promise<void> {
  const state = getLiveState();
  if (countWeaverSkipped) state.waveSkippedWeavers++;
  const curDaily = await loadDailyProgress();
  await saveDailyProgress({ refundsBlockedCount: curDaily.refundsBlockedCount + hitRefunds.length });
  await upsertException({
    id: `refund_block:${g.weaverId}`,
    kind: "refund_blocked",
    severity: "critical",
    title: `已拦停退货/退款单发件：${g.doudianAddressAlias}`,
    detail: `订单 ${hitRefunds.join("、")} 在抖店已有退货/退款记录，已强制剔除不发件，其余正常单不受影响。`,
    weaverId: g.weaverId,
    weaverNo: g.weaverNo,
    externalOrderId: hitRefunds[0],
    targetPageKind: "aftersale_list",
  });
  await appendLog("warn", "L0", `${prefix}${g.doudianAddressAlias}（${hitRefunds.join("、")}）`);
}

export async function captureShippedWaybillsBestEffort(
  settings: CopilotSettings,
  maxPages = 5,
  opts?: {
    targetOrderIds?: readonly string[];
    maxAttempts?: number;
    retryDelayMs?: number;
    switchBackToPending?: boolean;
    restorePhase?: "dispatching";
  },
): Promise<string> {
  const state = getLiveState();
  const rawExpected = opts?.targetOrderIds ?? state.submittedOrderIds ?? [];
  if (!state.submittedAny && rawExpected.length === 0) return "";
  let tabId: number | undefined;
  try {
    const expectedIds = [...new Set(rawExpected.map((s) => s.trim()).filter((s) => /^\d{15,22}$/.test(s)))];
    await setWavePhase("capturing_waybills", "正在自动切「已寄件」回传已下单运单号给织女…");
    const ensured = await ensureDoudianPage("online_post", 4200, state.pinnedTabId);
    tabId = ensured.tabId;
    state.pinnedTabId = tabId;
    await sendTabCommandToId(tabId, { type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "shipped" } }).catch(() => {});

    // Doudian allocates carrier waybill numbers asynchronously (3-12s after 寄件并发货).
    // Poll 已寄件 until every submitted orderId has a live non-cancelled waybill (or retry cap is reached).
    const collectedRows: ScrapedShippedRow[] = [];
    const seenExpected = new Set<string>();
    const maxAttempts = opts?.maxAttempts ?? (expectedIds.length > 0 ? 4 : 1);
    const retryDelayMs = opts?.retryDelayMs ?? 2500;
    const useTargetedFilter = expectedIds.length > 0 && expectedIds.length <= 20;

    for (let attempt = 1; attempt <= maxAttempts && !state.stopRequested; attempt++) {
      if (attempt > 1) {
        const missingNow = expectedIds.filter((id) => !seenExpected.has(id));
        await setWavePhase(
          "capturing_waybills",
          `等待快递分配剩余 ${missingNow.length} 个运单号（第 ${attempt}/${maxAttempts} 次刷新已寄件）…`,
        );
        await swSleep(retryDelayMs);
      }
      const queryOrderIds = useTargetedFilter && (attempt < maxAttempts || Boolean(opts?.targetOrderIds)) ? expectedIds : undefined;
      const scraped = await sendTabCommandToId<{ rows: ScrapedShippedRow[] }>(tabId, {
        type: "P0_SCRAPE_SHIPPED_WAYBILLS",
        payload: queryOrderIds ? { maxPages: 1, orderIds: queryOrderIds } : { maxPages },
      });
      for (const r of scraped.rows ?? []) {
        collectedRows.push(r);
        for (const oid of r.externalOrderIds ?? []) {
          if (expectedIds.includes(oid)) seenExpected.add(oid);
        }
      }
      if (expectedIds.length === 0 || seenExpected.size >= expectedIds.length) break;
    }

    const deduped = deduplicateScrapedLogistics(collectedRows);
    const rowsToUpload = opts?.targetOrderIds && expectedIds.length > 0
      ? deduped.rows.filter((r) => expectedIds.includes(r.externalOrderId))
      : deduped.rows;
    if (rowsToUpload.length > 0) {
      const res = await callCloud<{ pickupScheduledUpdated: number }>(settings, "admin.importDouyinLogistics", { rows: rowsToUpload });
      // ONLY clear uploaded orderIds AFTER cloud import succeeds!
      const uploadedOrderIds = new Set(rowsToUpload.map((r) => r.externalOrderId));
      const remainingOrderIds = (state.submittedOrderIds ?? []).filter((id) => !uploadedOrderIds.has(id));
      state.submittedOrderIds = remainingOrderIds;
      state.submittedAny = remainingOrderIds.length > 0;
      await persistAutopilotState();

      const curDaily = await loadDailyProgress();
      const waybillMsg = `，自动回传运单 ${rowsToUpload.length} 个（待揽 ${res.pickupScheduledUpdated}）`;
      await saveDailyProgress({
        shippedAt: Date.now(),
        shippedWaybillCount: curDaily.shippedWaybillCount + Math.max(res.pickupScheduledUpdated, seenExpected.size || rowsToUpload.length),
        shippedSummary: `已完成 ${state.waveCompletedWeavers} 位织女${waybillMsg}`,
      });
      await appendLog("ok", "L0", `自动回传运单完成：抓取 ${rowsToUpload.length} 个（新增待揽入库 ${res.pickupScheduledUpdated} 个）`);
      return waybillMsg;
    }
  } catch (err) {
    await appendLog("warn", "L0", `回传已寄件运单跳过：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (opts?.switchBackToPending && tabId !== undefined) {
      await sendTabCommandToId(tabId, { type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "pending" } }).catch(() => {});
    }
    if (opts?.restorePhase === "dispatching" && state.phase === "capturing_waybills") {
      state.phase = "dispatching";
      await persistAutopilotState();
    }
  }
  return "";
}

async function reconcileMissingOrdersOnDemand(params: {
  settings: CopilotSettings;
  tabId: number;
  group: DoudianDispatchGroupItem;
  missingIds: readonly string[];
}): Promise<
  | { ok: false; summary: string }
  | { ok: true; shippedIds: string[]; refundedIds: string[]; unexplainedIds: string[] }
> {
  const { settings, tabId, group: g, missingIds } = params;
  const shippedIds = new Set<string>();
  const refundedIds = new Set<string>();

  // 1. Check 已寄件 for already-shipped valid waybills (sync back to backend if found!)
  await setWavePhase("dispatching", `缺单核查：正在「已寄件」核对 ${g.doudianAddressAlias} 缺失的 ${missingIds.length} 笔单…`);
  try {
    await sendTabCommandToId(tabId, { type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "shipped" } }).catch(() => {});
    const shippedRes = await sendTabCommandToId<{ rows: ScrapedShippedRow[] }>(tabId, {
      type: "P0_SCRAPE_SHIPPED_WAYBILLS",
      payload: { maxPages: 1, orderIds: [...missingIds] },
    });
    const deduped = deduplicateScrapedLogistics(shippedRes.rows ?? []);
    const matchedRows = deduped.rows.filter((r) => missingIds.includes(r.externalOrderId));
    if (matchedRows.length > 0) {
      await callCloud(settings, "admin.importDouyinLogistics", { rows: matchedRows });
      for (const r of matchedRows) shippedIds.add(r.externalOrderId);
      await appendLog("ok", "L0", `缺单归因：${g.doudianAddressAlias} 有 ${shippedIds.size} 笔已在「已寄件」，已补回流运单并自动剔除`);
    }
  } finally {
    await sendTabCommandToId(tabId, { type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "pending" } }).catch(() => {});
  }

  // 1.5 Check 包裹中心 for orders already shipped outside `在线寄件` (e.g. manual `发货` / `手工打单`)
  const missingAfterShippedTab = missingIds.filter((id) => !shippedIds.has(id));
  if (missingAfterShippedTab.length > 0) {
    try {
      await setWavePhase("dispatching", `缺单核查：正在「包裹中心」核对 ${missingAfterShippedTab.length} 笔缺失订单是否已线下发货…`);
      const parcelTabId = await openCleanPage("parcel_center", undefined, { background: true, avoidTabId: tabId });
      let parcelRes = await sendTabCommandToId<{ rows: ScrapedShippedRow[]; completeness?: { tableHeaderPresent?: boolean; explicitEmptyStateVisible?: boolean } }>(parcelTabId, {
        type: "P0_SCRAPE_PARCEL_CENTER_DOM",
        payload: { maxPages: 2, lookbackDays: 14, orderIds: missingAfterShippedTab },
      }).catch(() => ({ rows: [] as ScrapedShippedRow[], completeness: undefined }));
      if (
        (parcelRes.rows?.length ?? 0) === 0 &&
        parcelRes.completeness &&
        !parcelRes.completeness.tableHeaderPresent &&
        !parcelRes.completeness.explicitEmptyStateVisible
      ) {
        if (await hydrateBackgroundPageOnce(parcelTabId, "parcel_center")) {
          parcelRes = await sendTabCommandToId<{ rows: ScrapedShippedRow[]; completeness?: { tableHeaderPresent?: boolean; explicitEmptyStateVisible?: boolean } }>(parcelTabId, {
            type: "P0_SCRAPE_PARCEL_CENTER_DOM",
            payload: { maxPages: 2, lookbackDays: 14, orderIds: missingAfterShippedTab },
          }).catch(() => ({ rows: [] as ScrapedShippedRow[], completeness: undefined }));
        }
      }
      const deduped = deduplicateScrapedLogistics(parcelRes.rows ?? []);
      const matchedParcelRows = deduped.rows.filter((r) => missingAfterShippedTab.includes(r.externalOrderId));
      if (matchedParcelRows.length > 0) {
        await callCloud(settings, "admin.importDouyinLogistics", { rows: matchedParcelRows });
        for (const r of matchedParcelRows) shippedIds.add(r.externalOrderId);
        await appendLog("ok", "L0", `缺单归因（包裹中心）：${g.doudianAddressAlias} 有 ${matchedParcelRows.length} 笔已通过其他渠道发货，已自动回流运单并剔除`);
      }
    } catch { }
  }

  // 2. For any still-unexplained missing IDs, run targeted batch search on aftersale/list
  const stillMissing = missingIds.filter((id) => !shippedIds.has(id));
  if (stillMissing.length > 0) {
    await setWavePhase("pre_dispatch_refund_check", `缺单核查：正在「售后管理」秒查 ${stillMissing.length} 笔消失单号…`);
    const afRes = await queryAftersalesForOrdersAndFlagMakingAlerts(settings, stillMissing, { avoidTabId: tabId, syncToBackend: true });
    if (!afRes.completeGuard.canCommit) return pauseForIncompleteAftersaleCheck(afRes);
    await removeException("system:pre_dispatch_refund_incomplete");
    for (const r of afRes.rows) refundedIds.add(r.externalOrderId);
  }

  const unexplainedIds = missingIds.filter((id) => !shippedIds.has(id) && !refundedIds.has(id));
  return { ok: true, shippedIds: [...shippedIds], refundedIds: [...refundedIds], unexplainedIds };
}

export function filterAndQuarantineDispatchGroups(groups: readonly DoudianDispatchGroupItem[]): {
  runnable: DoudianDispatchGroupItem[];
  quarantined: DoudianDispatchGroupItem[];
  skippedAlreadyScheduledCount: number;
} {
  const runnable: DoudianDispatchGroupItem[] = [];
  const quarantined: DoudianDispatchGroupItem[] = [];
  let skippedAlreadyScheduledCount = 0;

  for (const g of groups) {
    const unscheduledPackages = (g.packages ?? []).filter((p) => p.shipmentStatus !== "pickup_scheduled" && !p.trackingNo);
    const computedIds = [...new Set(unscheduledPackages.flatMap((p) => p.externalOrderIds ?? []).map((s) => s.trim()).filter(Boolean))];
    const orderIds = typeof g.unscheduledCommaOrderIds === "string"
      ? g.unscheduledCommaOrderIds.split(",").map((s) => s.trim()).filter(Boolean)
      : computedIds;
    if (orderIds.length === 0) { skippedAlreadyScheduledCount++; continue; }
    const comma = orderIds.join(",");
    const normalized: DoudianDispatchGroupItem = {
      ...g,
      packageCount: unscheduledPackages.length > 0 ? unscheduledPackages.length : orderIds.length,
      commaOrderIds: comma,
      unscheduledCommaOrderIds: comma,
      packages: unscheduledPackages,
    };
    (g.doudianAddrSyncState !== "synced" ? quarantined : runnable).push(normalized);
  }
  return { runnable, quarantined, skippedAlreadyScheduledCount };
}

const buildGatePayload = (
  cfg: CopilotSettings,
  targetOrderIds: string[],
  weaverNo: string,
  maxFreightFen: number,
  addrScan?: {
    duplicateAddressDetected?: boolean;
    verifiedUniqueAddressCount?: number;
    matchedAddressOptions?: string[];
    blockedCarriers?: string[];
    excludedCarriers?: string[];
    preferJdUrgentRelay?: boolean;
  },
): DispatchGatePayload => ({
  targetOrderIds, weaverNo, primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier,
  maxFreightFen, knownRefundedOrderIds: getLiveState().liveRefundedOrderIds, ...addrScan,
});

async function finalizeWaveAndCaptureWaybills(settings: CopilotSettings): Promise<{ ok: boolean; summary: string }> {
  const state = getLiveState();
  const stopped = Boolean(state.stopRequested);
  const waybillMsg = state.submittedAny ? await captureShippedWaybillsBestEffort(settings, stopped ? 1 : 5) : "";

  const { waveCompletedWeavers: completed, waveSkippedWeavers: skipped } = state;
  if (!stopped && !isPausedPhase(state.phase)) {
    await saveDailyProgress({ dispatchAttemptedDateKey: getCstDateKey() });
  }
  Object.assign(state, {
    running: false, phase: "idle", pendingConfirm: null, queue: [], cursor: 0, leaseUntilMs: undefined,
    currentTaskText: stopped ? "已人工暂停 · 随时可重新启动" : IDLE_TASK_TEXT,
  });
  await persistAutopilotState();
  return {
    ok: !stopped,
    summary: stopped ? `已人工急停：已完成 ${completed} 位，跳过 ${skipped} 位${waybillMsg}` : `本轮发件结束：成功 ${completed} 位，跳过入异常箱 ${skipped} 位${waybillMsg}`,
  };
}

async function executeVerifiedSubmitForGroup(params: {
  tabId: number;
  group: DoudianDispatchGroupItem;
  settings: CopilotSettings;
  gatePayload: DispatchGatePayload;
}): Promise<{ ok: boolean; circuitTripped: boolean }> {
  const { tabId, group: g, settings, gatePayload } = params;
  const state = getLiveState();
  await setWavePhase("dispatching", `双快照终检通过，正在提交 ${g.doudianAddressAlias}…`);

  const submitRes = await sendTabCommandToId<{ submitted: boolean; ambiguous?: boolean; reason: string; report: FourGateAssertionReport }>(tabId, {
    type: "P0_VERIFY_AND_SUBMIT_DISPATCH",
    payload: { ...gatePayload, armedByMode: settings.autopilotMode === "full_auto" ? "full_auto" : "confirm_countdown" },
  });

  if (submitRes.submitted) {
    state.submittedAny = true;
    state.submittedOrderIds = [...new Set([...(state.submittedOrderIds ?? []), ...gatePayload.targetOrderIds])];
    state.waveCompletedWeavers++;
    state.consecutiveFailures = 0;
    const curDaily = await loadDailyProgress();
    await saveDailyProgress({ shippedWeaverIds: [...curDaily.shippedWeaverIds, g.weaverId] });
    await removeException(`freight_over_limit:${g.weaverId}`);
    await removeException(`dispatch_blocked:${g.weaverId}`);
    await appendLog("ok", "L0", `✅ 自动发件成功：${g.doudianAddressAlias}（${submitRes.report.selectedCarrierText} ¥${((submitRes.report.estimatedFreightFen ?? 0) / 100).toFixed(2)}）`);
    await persistAutopilotState();
    // Immediately capture and upload this weaver's waybills so weavers don't wait for the entire wave to finish
    await captureShippedWaybillsBestEffort(settings, 1, {
      targetOrderIds: gatePayload.targetOrderIds,
      maxAttempts: 2,
      retryDelayMs: 1200,
      switchBackToPending: true,
      restorePhase: "dispatching",
    });
    return { ok: true, circuitTripped: false };
  }

  state.waveSkippedWeavers++;
  state.consecutiveFailures++;
  await upsertException({
    id: `dispatch_blocked:${g.weaverId}`, kind: "dispatch_blocked", severity: submitRes.ambiguous ? "critical" : "warn",
    title: submitRes.ambiguous ? `${g.doudianAddressAlias} 下单结果未确认（请人工核验防重发）` : `${g.doudianAddressAlias} 提交前二次复核或抖店拦截`,
    detail: submitRes.reason, weaverId: g.weaverId, weaverNo: g.weaverNo, targetPageKind: "online_post",
  });
  await appendLog("warn", "L0", `下单未确认/拦截 ${g.doudianAddressAlias}：${submitRes.reason}`);

  if (shouldTripCircuitBreaker(state.consecutiveFailures, settings.consecutiveFailLimit)) {
    if (state.submittedAny) await captureShippedWaybillsBestEffort(settings, 2);
    await tripCircuitBreaker(`连续 ${state.consecutiveFailures} 位织女下单失败/拦截，已触发熔断暂停`, "防止抖店接口报错或页面改版导致批量误判，请核对左侧「在线寄件」页面后再恢复。");
    return { ok: false, circuitTripped: true };
  }
  return { ok: false, circuitTripped: false };
}

export async function advanceWaveStep(settings?: CopilotSettings): Promise<{ ok: boolean; summary: string }> {
  await ensureHydrated();
  const cfg = settings ?? (await loadSettings());
  const state = getLiveState();
  const queue = state.queue ?? [];
  let cursor = state.cursor ?? 0;
  if (cursor >= queue.length) return finalizeWaveAndCaptureWaybills(cfg);

  state.running = true;
  await setWavePhase("dispatching", state.currentTaskText);
  const { tabId } = await ensureDoudianPage("online_post", 4200, state.pinnedTabId);
  state.pinnedTabId = tabId;
  await sendTabCommandToId(tabId, { type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "pending" } }).catch(() => {});

  while (cursor < queue.length) {
    if (state.stopRequested) { await appendLog("warn", "L3", "收到人工急停信号，终止剩余发件队列"); break; }
    const g = queue[cursor]!;
    const maxFreightFen = state.overrideMaxFreightFen ?? cfg.maxFreightFen;
    let activeOrderIds = g.commaOrderIds.split(",").map((s) => s.trim()).filter(Boolean);
    state.cursor = cursor;
    await setWavePhase("dispatching", `(${cursor + 1}/${queue.length}) 正在处理 ${g.doudianAddressAlias}…`);

    // 1. Strip any orders already known refunded (partial removal: do NOT punish other normal orders of the same weaver!)
    const knownRefundSet = new Set(state.liveRefundedOrderIds);
    const preHitRefunds = activeOrderIds.filter((id) => knownRefundSet.has(id));
    if (preHitRefunds.length > 0) {
      activeOrderIds = activeOrderIds.filter((id) => !knownRefundSet.has(id));
      await recordBlockedRefundForGroup(g, preHitRefunds, "⛔ 已剔除退单不发件：", activeOrderIds.length === 0);
      if (activeOrderIds.length === 0) {
        state.cursor = ++cursor;
        await persistAutopilotState();
        continue;
      }
      await appendLog("info", "L0", `${g.doudianAddressAlias} 剔除 ${preHitRefunds.length} 笔退单后，继续发其余 ${activeOrderIds.length} 笔正常单`);
    }

    const groupExcludedCarriers = [...new Set((g.packages ?? []).flatMap((p) => p.excludedCarriers ?? []))];
    const prepareForIds = (ids: string[]) =>
      sendTabCommandToId<PrepareGroupResponse>(tabId, {
        type: "P0_PREPARE_DISPATCH_GROUP",
        payload: {
          ...buildGatePayload(cfg, ids, g.weaverNo, maxFreightFen, {
            blockedCarriers: g.blockedCarriers,
            excludedCarriers: groupExcludedCarriers.length > 0 ? groupExcludedCarriers : undefined,
            preferJdUrgentRelay: g.preferJdUrgentRelay,
          }),
          commaOrderIds: ids.join(","),
          doudianAddressAlias: g.doudianAddressAlias,
        },
      });

    let prep = await prepareForIds(activeOrderIds);

    // 2. Handle missing orders (on-demand attribution in 已寄件 / aftersale_list), row refunds & buyer-risk flags
    let needsReprepare = false;
    let hasUnexplainedMissing = false;

    const missingIds = (prep.missingOrderIds ?? []).filter((id) => activeOrderIds.includes(id));
    if (missingIds.length > 0 && !state.stopRequested) {
      const attr = await reconcileMissingOrdersOnDemand({ settings: cfg, tabId, group: g, missingIds });
      if (!attr.ok) return attr;
      if (attr.refundedIds.length > 0) {
        const remainingAfterRefund = activeOrderIds.filter((id) => !attr.refundedIds.includes(id) && !attr.shippedIds.includes(id));
        await recordBlockedRefundForGroup(g, attr.refundedIds, "⛔ 缺单按需核查确认秒退已剔除：", remainingAfterRefund.length === 0);
      }
      if (attr.unexplainedIds.length > 0) {
        hasUnexplainedMissing = true;
        await appendLog("warn", "L0", `⚠️ ${g.doudianAddressAlias} 订单 ${attr.unexplainedIds.join("、")} 在待寄件、已寄件和售后页均未查到`);
      } else {
        const dropSet = new Set([...attr.shippedIds, ...attr.refundedIds]);
        activeOrderIds = activeOrderIds.filter((id) => !dropSet.has(id));
        if (activeOrderIds.length === 0) {
          state.cursor = ++cursor;
          await persistAutopilotState();
          continue;
        }
        needsReprepare = true;
      }
    }

    const rowRefundIds = (prep.rowRefundedOrderIds ?? []).filter((id) => activeOrderIds.includes(id));
    if (!hasUnexplainedMissing && rowRefundIds.length > 0) {
      activeOrderIds = activeOrderIds.filter((id) => !rowRefundIds.includes(id));
      await recordBlockedRefundForGroup(g, rowRefundIds, "⛔ 待寄件行内命中售后标记已剔除：", activeOrderIds.length === 0);
      if (activeOrderIds.length === 0) {
        state.cursor = ++cursor;
        await persistAutopilotState();
        continue;
      }
      needsReprepare = true;
    }

    const riskFlagged = (prep.riskFlaggedOrders ?? []).filter((r) => activeOrderIds.includes(r.orderId));
    if (!hasUnexplainedMissing && riskFlagged.length > 0) {
      const flaggedIds = new Set(riskFlagged.map((r) => r.orderId));
      const detailText = riskFlagged.map((r) => `${r.orderId}（${r.reasons.join("、")}）`).join("；");
      await upsertException({
        id: `order_risk:${g.weaverId}`,
        kind: "dispatch_blocked",
        severity: "warn",
        title: `含买家留言或改址/风控标记，已转人工核对：${g.doudianAddressAlias}`,
        detail: `${detailText}。已暂停自动发这 ${riskFlagged.length} 笔，请在抖店确认无误后再发。`,
        weaverId: g.weaverId,
        weaverNo: g.weaverNo,
        externalOrderId: riskFlagged[0]!.orderId,
        targetPageKind: "online_post",
      });
      await appendLog("warn", "L3", `⚠️ 拦截留言/改址风险单：${g.doudianAddressAlias} -> ${detailText}`);
      activeOrderIds = activeOrderIds.filter((id) => !flaggedIds.has(id));
      if (activeOrderIds.length === 0) {
        state.waveSkippedWeavers++;
        state.cursor = ++cursor;
        await persistAutopilotState();
        continue;
      }
      needsReprepare = true;
    }

    if (needsReprepare && !state.stopRequested) {
      await setWavePhase("dispatching", `(${cursor + 1}/${queue.length}) 剔除异常单后重新核验 ${g.doudianAddressAlias}（剩余 ${activeOrderIds.length} 笔）…`);
      prep = await prepareForIds(activeOrderIds);
    }

    const targetOrderIds = activeOrderIds;
    let report = prep.report;
    const addrScan = {
      duplicateAddressDetected: Boolean(prep.duplicateAddressDetected),
      verifiedUniqueAddressCount: prep.verifiedUniqueAddressCount,
      matchedAddressOptions: prep.matchedAddressOptions,
      blockedCarriers: g.blockedCarriers,
      excludedCarriers: groupExcludedCarriers.length > 0 ? groupExcludedCarriers : undefined,
      preferJdUrgentRelay: g.preferJdUrgentRelay,
    };
    const gatePayload = buildGatePayload(cfg, targetOrderIds, g.weaverNo, maxFreightFen, addrScan);
    const decide = (modelProposal?: Parameters<typeof decideDispatchRecovery>[0]["modelProposal"]) =>
      decideDispatchRecovery({ report, weaverAlias: g.doudianAddressAlias, primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier, maxFreightFen, l1MinConfidence: cfg.l1MinConfidence, modelProposal });

    const isImmediateBlock = () => {
      const quick = decide();
      return quick.route === "escalate_l3" && ["captcha", "auth_expired", "refund_blocked"].includes(quick.kind);
    };
    if (!report.allGreen && !state.stopRequested && !isImmediateBlock()) {
      const failedGates = report.gates.filter((gt) => !gt.passed);
      if (
        cfg.fallbackCarrier && report.selectedCarrierText &&
        !report.selectedCarrierText.includes(cfg.fallbackCarrier) &&
        failedGates.some((gt) => gt.id === "carrier_rule" || gt.id === "freight_and_clean")
      ) {
        await appendLog("info", "L0", `${g.doudianAddressAlias} 尝试切乡镇兜底快递「${cfg.fallbackCarrier}」重验 5 锁`);
        await sendTabCommandToId(tabId, { type: "P0_SELECT_CARRIER", payload: { carrierName: cfg.fallbackCarrier } });
        report = await sendTabCommandToId<FourGateAssertionReport>(tabId, { type: "P0_RUN_FOUR_GATES", payload: gatePayload });
      }
      for (const layer of ["L1", "L2"] as const) {
        if (report.allGreen || state.stopRequested || isImmediateBlock()) break;
        const modelUrl = layer === "L1" ? cfg.l1FastModelUrl : cfg.l2SlowModelUrl;
        if (!modelUrl) continue;
        const curFailed = report.gates.filter((gt) => !gt.passed);
        await appendLog("info", layer, `调用 ${layer} 模型尝试排除页面异常（仅脱敏结构）…`);
        const proposal = await querySafeRecoveryModel({
          url: modelUrl, apiKey: layer === "L1" ? cfg.l1FastModelKey : cfg.l2SlowModelKey, layer, pageKind: "online_post",
          failedGates: curFailed.map((gt) => ({ id: gt.id, detail: gt.detail })), visibleAlerts: report.blockingAlerts,
          allowedCarriers: [cfg.primaryCarrier, cfg.fallbackCarrier].filter(Boolean),
        });
        const recovery = decide(proposal);
        if (recovery.route !== "retry_after_l0_action") break;
        await sendTabCommandToId(tabId, recovery.action === "close_benign_popup" ? { type: "P0_CLOSE_BENIGN_POPUPS" } : { type: "P0_SELECT_CARRIER", payload: { carrierName: recovery.value } });
        await appendLog("info", layer, `${layer} 执行「${recovery.action}」后强制回 L0 重验 5 重硬锁`);
        report = await sendTabCommandToId<FourGateAssertionReport>(tabId, { type: "P0_RUN_FOUR_GATES", payload: gatePayload });
      }
    }
    if (state.stopRequested) break;

    const finalDecision = decide();
    if (finalDecision.route === "escalate_l3") {
      state.waveSkippedWeavers++;
      state.consecutiveFailures++;
      const exc = {
        id: finalDecision.kind === "auth_expired" ? "auth:expired" : `${finalDecision.kind}:${g.weaverId}`,
        kind: finalDecision.kind, severity: finalDecision.severity, title: finalDecision.title, detail: finalDecision.detail,
        weaverId: g.weaverId, weaverNo: g.weaverNo, externalOrderId: targetOrderIds[0],
        suggestedFreightFen: finalDecision.suggestedFreightFen, targetPageKind: "online_post" as const,
      };
      await appendLog("warn", "L3", `转入异常箱：${finalDecision.title}`);
      if (finalDecision.pauseWave) {
        await pauseAutopilot(finalDecision.kind === "auth_expired" ? "paused_auth_expired" : "paused_captcha", exc);
        return { ok: false, summary: finalDecision.title };
      }
      await upsertException(exc);
      if (shouldTripCircuitBreaker(state.consecutiveFailures, cfg.consecutiveFailLimit)) {
        if (state.submittedAny) await captureShippedWaybillsBestEffort(cfg, 2);
        await tripCircuitBreaker(`连续 ${state.consecutiveFailures} 位织女未通过安全锁，已触发熔断暂停`, "防止抖店页面改版导致批量误判，请先看左侧「在线寄件」页面状态，确认正常后点恢复。");
        return { ok: false, summary: "连续失败触发熔断，已安全停机" };
      }
      state.cursor = ++cursor;
      await persistAutopilotState();
      continue;
    }

    const activePackages = (g.packages ?? []).filter((p) => p.externalOrderIds.some((id) => targetOrderIds.includes(id)));
    const riskWarning =
      g.riskLevel === "collision_high_risk" && targetOrderIds.length > 1
        ? "同城多款混发高危组：请核对织女各包裹袋码再确认发出"
        : activePackages.length > 1 && activePackages.some((p) => !p.bagQrCode)
          ? "多包组合存在未扫袋码包裹：请确认织女已封袋贴码后再发出"
          : undefined;

    if (cfg.autopilotMode === "assist_fill" || cfg.autopilotMode === "confirm_countdown" || Boolean(riskWarning)) {
      state.running = true;
      state.cursor = cursor;
      state.pendingConfirm = {
        weaverId: g.weaverId, weaverNo: g.weaverNo, alias: g.doudianAddressAlias, packageCount: targetOrderIds.length,
        commaOrderIds: targetOrderIds.join(","), targetOrderIds, carrierText: report.selectedCarrierText,
        estimatedFreightFen: report.estimatedFreightFen,
        ...(report.maxSinglePackageFreightFen !== undefined ? { maxSinglePackageFreightFen: report.maxSinglePackageFreightFen } : {}),
        maxFreightFen, ...(riskWarning ? { riskWarning } : {}), ...addrScan, createdAt: Date.now(),
      };
      const sendWebhook = state.confirmWebhookSentWaveId !== state.waveId;
      state.confirmWebhookSentWaveId = state.waveId;
      await setWavePhase(
        "awaiting_confirm",
        riskWarning
          ? `高危组需人工确认：${riskWarning}`
          : cfg.autopilotMode === "assist_fill"
            ? "5 盏锁全绿（仅填单模式）：请在左侧点下单后回来点继续"
            : "5 盏锁全绿：等你点一下「立即发出」",
        CONFIRM_WAIT_LEASE_TTL_MS,
      );
      void notifyOperatorAlert({
        id: `awaiting_confirm:${state.waveId ?? g.weaverId}`,
        kind: "dispatch_blocked",
        severity: "warn",
        title: `${riskWarning ? "高危组待人工确认" : "待你确认发件"}（${cursor + 1}/${queue.length}）：${g.doudianAddressAlias}`,
        detail: `${targetOrderIds.length} 包已过 5 重硬锁（${report.selectedCarrierText} 总报价 ¥${((report.estimatedFreightFen ?? 0) / 100).toFixed(2)}）${riskWarning ? `；${riskWarning}` : ""}，请在 30 分钟内确认。`,
        createdAt: Date.now(),
        weaverId: g.weaverId,
        weaverNo: g.weaverNo,
        targetPageKind: "online_post",
      }, { sendWebhook });
      return { ok: true, summary: `已就绪 ${g.doudianAddressAlias}（${cursor + 1}/${queue.length}），等待人工确认` };
    }

    await setWavePhase("pre_dispatch_refund_check", `自动下单前秒查目标单售后状态：${g.doudianAddressAlias}…`);
    let afRes: Awaited<ReturnType<typeof queryAftersalesForOrdersAndFlagMakingAlerts>>;
    try {
      afRes = await queryAftersalesForOrdersAndFlagMakingAlerts(cfg, targetOrderIds, { avoidTabId: tabId, syncToBackend: true });
    } catch (err) {
      if (await handleAuthErrorIfDetected(err)) throw err;
      await pauseAutopilot("paused_circuit_breaker", {
        id: "system:pre_dispatch_refund_incomplete",
        kind: "system_error",
        severity: "critical",
        title: "自动下单前售后核验调用失败，已暂停发件防误发",
        detail: err instanceof Error ? err.message : String(err),
        targetPageKind: "aftersale_list",
      });
      return { ok: false, summary: "自动下单前售后核验失败，已暂停发件" };
    }
    if (!afRes.completeGuard.canCommit) {
      return pauseForIncompleteAftersaleCheck(afRes);
    }
    await removeException("system:pre_dispatch_refund_incomplete");
    const afRefundSet = new Set([...state.liveRefundedOrderIds, ...afRes.rows.map((r) => r.externalOrderId)]);
    const hitAfRefunds = targetOrderIds.filter((id) => afRefundSet.has(id));
    if (hitAfRefunds.length > 0) {
      await recordBlockedRefundForGroup(g, hitAfRefunds, "⛔ 自动下单前按单秒查拦截退单不发件：", true);
      state.cursor = ++cursor;
      await persistAutopilotState();
      continue;
    }

    const execRes = await executeVerifiedSubmitForGroup({ tabId, group: g, settings: cfg, gatePayload });
    if (execRes.circuitTripped) return { ok: false, summary: "连续失败触发熔断，已安全停机" };
    state.cursor = ++cursor;
    await persistAutopilotState();
    if (execRes.ok && cursor < queue.length && !state.stopRequested) await sleepHumanPace(cfg);
  }
  return finalizeWaveAndCaptureWaybills(cfg);
}

export function runDispatchWave(opts?: { singleWeaverId?: string; overrideMaxFreightFen?: number }): Promise<{ ok: boolean; summary: string }> {
  return withWorkflow(
    "dispatch_wave",
    { phase: "dispatching", taskText: "正在拉取待发织女队列并校验店铺安全开关…", minHeadroomMs: DISPATCH_TOKEN_HEADROOM_MS, busyError: "已有自动发件任务正在运行", keepAwaitingConfirm: true },
    async ({ settings, state }) => {
      const switchViolations = state.exceptions.filter((e) => e.kind === "switch_violation");
      if (switchViolations.length > 0) {
        const msg = `存在 ${switchViolations.length} 项未修复的店铺防呆开关告警（${switchViolations[0]!.title}），已阻止发件以防合单撞车或退错仓`;
        await appendLog("warn", "L0", `⛔ ${msg}`);
        return { ok: false, summary: msg };
      }

      Object.assign(state, {
        waveId: `wave_${Date.now()}`, consecutiveFailures: 0, waveCompletedWeavers: 0, waveSkippedWeavers: 0,
        waveTotalWeavers: 0, queue: [], cursor: 0, submittedAny: false,
        submittedOrderIds: Array.isArray(state.submittedOrderIds) ? state.submittedOrderIds : [],
        overrideMaxFreightFen: opts?.overrideMaxFreightFen,
        pendingConfirm: null, confirmWebhookSentWaveId: undefined,
      });
      await persistAutopilotState();
      if (state.stopRequested) return finalizeWaveAndCaptureWaybills(settings);

      const queueRes = await callCloud<{ groups: DoudianDispatchGroupItem[]; addressTodos: DoudianAddressTodoItem[] }>(
        settings, "admin.listDoudianDispatchQueue", { doudianShopId: settings.doudianShopId, onlyEligibleNow: !opts?.singleWeaverId },
      );
      await syncAddressTodoExceptions(queueRes.addressTodos ?? []);
      const scoped = opts?.singleWeaverId ? (queueRes.groups ?? []).filter((g) => g.weaverId === opts.singleWeaverId) : (queueRes.groups ?? []);
      const { runnable, quarantined, skippedAlreadyScheduledCount } = filterAndQuarantineDispatchGroups(scoped);

      for (const q of quarantined) {
        state.waveSkippedWeavers++;
        const todoMatch = (queueRes.addressTodos ?? []).find((t) => t.userId === q.weaverId || t.weaverNo === q.weaverNo);
        await upsertException({
          id: todoMatch ? `addr_todo:${todoMatch.userId}` : `addr_blocked:${q.weaverId}`, kind: "addr_onboarding", severity: "critical",
          title: `发件地址未同步/已改址，已拦停发件：${q.doudianAddressAlias}`,
          detail: `织女短码 ${q.weaverNo} 当前地址状态为「${q.doudianAddrSyncState}」，必须先在抖店地址库重录并标可用后才可发件！`,
          weaverId: q.weaverId, weaverNo: q.weaverNo, userId: q.weaverId, targetPageKind: "address_list", ...(todoMatch ? { addressTodo: todoMatch } : {}),
        });
        await appendLog("warn", "L0", `⛔ 拦截未同步/改址织女不发件：${q.doudianAddressAlias}（${q.doudianAddrSyncState}）`);
      }
      if (skippedAlreadyScheduledCount > 0) await appendLog("info", "L0", `已自动过滤 ${skippedAlreadyScheduledCount} 位仅含已预约取件（pickup_scheduled）的织女`);

      Object.assign(state, { queue: runnable, cursor: 0, waveTotalWeavers: runnable.length });
      if (runnable.length === 0) {
        await saveDailyProgress({ dispatchAttemptedDateKey: getCstDateKey() });
        const msg = quarantined.length > 0 ? `无安全可发织女（${quarantined.length} 位因地址未同步/改址已转入异常箱）` : "当前暂无待发抖店包裹";
        await appendLog("ok", "L0", msg);
        return { ok: true, summary: msg };
      }
      await persistAutopilotState();
      return advanceWaveStep(settings);
    },
  );
}

export async function handleConfirmPendingDispatch(decision: "submit" | "skip"): Promise<{ acknowledged: boolean; summary: string }> {
  if (!tryAcquireWorkflowLockSync("dispatch_wave")) throw new Error("发件步骤正在处理中，请稍候");
  try {
    if (await expireStaleAwaitingConfirmIfNeeded(Date.now(), { ignoreLock: true })) {
      return { acknowledged: false, summary: "该待确认发件已超过 30 分钟有效期，已自动结束以防数据过期，请点「立即跑一轮自动发件」重新核验" };
    }
    const state = getLiveState();
    const pc = state.pendingConfirm;
    const queue = state.queue ?? [];
    const cursor = state.cursor ?? 0;
    if (!pc || cursor >= queue.length) {
      Object.assign(state, { pendingConfirm: null, running: false, phase: "idle", leaseUntilMs: undefined });
      await persistAutopilotState();
      return { acknowledged: false, summary: "当前无待确认的发件任务" };
    }

    const settings = await loadSettings();
    const g = queue[cursor]!;
    state.pendingConfirm = null;
    state.leaseUntilMs = Date.now() + 90_000;
    await persistAutopilotState();

    let needPace = false;
    if (decision === "skip") {
      state.waveSkippedWeavers++;
      await appendLog("info", "L3", `人工跳过：${g.doudianAddressAlias}`);
    } else if (settings.autopilotMode === "assist_fill") {
      state.waveCompletedWeavers++;
      state.consecutiveFailures = 0;
      state.submittedAny = true;
      state.submittedOrderIds = [...new Set([...(state.submittedOrderIds ?? []), ...pc.targetOrderIds])];
      await saveDailyProgress({ shippedWeaverIds: [...(await loadDailyProgress()).shippedWeaverIds, g.weaverId] });
      await appendLog("ok", "L0", `人工确认完成下单：${g.doudianAddressAlias}`);
      await persistAutopilotState();
      await captureShippedWaybillsBestEffort(settings, 1, {
        targetOrderIds: pc.targetOrderIds,
        maxAttempts: 2,
        retryDelayMs: 1200,
        switchBackToPending: true,
        restorePhase: "dispatching",
      });
    } else {
      await setWavePhase("pre_dispatch_refund_check", `提交前秒查目标单售后状态：${g.doudianAddressAlias}…`);
      const afRes = await queryAftersalesForOrdersAndFlagMakingAlerts(settings, pc.targetOrderIds, { avoidTabId: state.pinnedTabId, syncToBackend: true });
      if (!afRes.completeGuard.canCommit) {
        const paused = await pauseForIncompleteAftersaleCheck(afRes);
        return { acknowledged: true, summary: paused.summary };
      }
      await removeException("system:pre_dispatch_refund_incomplete");

      const refundedSet = new Set([...state.liveRefundedOrderIds, ...afRes.rows.map((r) => r.externalOrderId)]);
      const hitRefunds = pc.targetOrderIds.filter((id) => refundedSet.has(id));
      if (hitRefunds.length > 0) {
        await recordBlockedRefundForGroup(g, hitRefunds, "⛔ 确认提交前按单秒查拦截退单不发件：", true);
      } else {
        const { tabId } = await ensureDoudianPage("online_post", 4200, state.pinnedTabId);
        state.pinnedTabId = tabId;
        const confirmExcludedCarriers = [...new Set((g.packages ?? []).flatMap((p) => p.excludedCarriers ?? []))];
        const gatePayload = buildGatePayload(settings, pc.targetOrderIds, g.weaverNo, pc.maxFreightFen, {
          duplicateAddressDetected: pc.duplicateAddressDetected,
          verifiedUniqueAddressCount: pc.verifiedUniqueAddressCount,
          matchedAddressOptions: pc.matchedAddressOptions,
          blockedCarriers: g.blockedCarriers,
          excludedCarriers: confirmExcludedCarriers.length > 0 ? confirmExcludedCarriers : undefined,
          preferJdUrgentRelay: g.preferJdUrgentRelay,
        });
        const execRes = await executeVerifiedSubmitForGroup({ tabId, group: g, settings, gatePayload });
        if (execRes.circuitTripped) return { acknowledged: true, summary: "连续失败触发熔断，已安全停机" };
        needPace = execRes.ok;
      }
    }

    state.cursor = cursor + 1;
    await persistAutopilotState();
    if (needPace && state.cursor < queue.length && !state.stopRequested) await sleepHumanPace(settings);
    return { acknowledged: true, summary: (await advanceWaveStep(settings)).summary };
  } catch (err) {
    const handledAuth = await handleAuthErrorIfDetected(err);
    const state = getLiveState();
    const msg = err instanceof Error ? err.message : String(err);
    if (!handledAuth && !isPausedPhase(state.phase)) {
      Object.assign(state, {
        running: false,
        phase: "idle",
        pendingConfirm: null,
        leaseUntilMs: undefined,
        lastError: msg,
        currentTaskText: IDLE_TASK_TEXT,
      });
      await upsertException({
        id: "system:confirm_dispatch_error",
        kind: "system_error",
        severity: "critical",
        title: "确认发件执行出错，已安全停止本步",
        detail: `${msg.slice(0, 120)}（请核对左侧「在线寄件」页面状态后再恢复）`,
        targetPageKind: "online_post",
      });
      await appendLog("error", "L0", `确认发件异常中止：${msg}`);
    }
    throw err;
  } finally {
    releaseWorkflowLock("dispatch_wave");
  }
}

export async function requestStopAutopilot(): Promise<void> {
  await ensureHydrated();
  Object.assign(getLiveState(), {
    stopRequested: true, pendingConfirm: null, queue: [], cursor: 0, running: false,
    phase: "idle", leaseUntilMs: undefined, currentTaskText: "已人工暂停 · 随时可重新启动",
  });
  await persistAutopilotState();
}
