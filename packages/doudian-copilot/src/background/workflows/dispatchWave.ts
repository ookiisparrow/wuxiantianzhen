import { decideDispatchRecovery, querySafeRecoveryModel, shouldTripCircuitBreaker } from "../../core/autonomy.ts";
import { getCstDateKey } from "../../core/extractors.ts";
import type {
  CopilotSettings, DispatchGatePayload, DoudianAddressTodoItem,
  DoudianDispatchGroupItem, FourGateAssertionReport, ScrapedShippedRow,
} from "../../core/types.ts";
import {
  CONFIRM_WAIT_LEASE_TTL_MS, IDLE_TASK_TEXT, appendLog, callCloud, ensureDoudianPage, ensureHydrated, errText,
  expireStaleAwaitingConfirmIfNeeded, getLiveState, handleAuthErrorIfDetected, isPausedPhase, loadDailyProgress,
  loadSettings, notifyOperatorAlert, openCleanPage, pauseAutopilot, pauseForBlockingAlert, persistAutopilotState,
  releaseWorkflowLock, removeException, saveDailyProgress, scrapeWithHydrateRetry, sendTabCommandToId, setWavePhase,
  sleepHumanPace, swSleep, switchPostTab, syncLogisticsRows, tripCircuitBreaker, tryAcquireWorkflowLockSync,
  upsertException, withWorkflow,
} from "../runtime.ts";
import { queryAftersalesForOrdersAndFlagMakingAlerts, syncAddressTodoExceptions } from "./syncAndReconcile.ts";

interface PrepareGroupResponse {
  report: FourGateAssertionReport; steps: string[]; duplicateAddressDetected?: boolean; verifiedUniqueAddressCount?: number;
  matchedAddressOptions?: string[]; foundOrderIds?: string[]; missingOrderIds?: string[];
  riskFlaggedOrders?: Array<{ orderId: string; reasons: string[] }>; rowRefundedOrderIds?: string[];
}

async function pauseForIncompleteAftersaleCheck(afRes: Awaited<ReturnType<typeof queryAftersalesForOrdersAndFlagMakingAlerts>>): Promise<{ ok: false; summary: string }> {
  const alert = afRes.completeness.blockingAlerts[0];
  if (alert) return pauseForBlockingAlert(alert, "aftersale_list", { captchaId: "captcha:pre_dispatch_refund", authTitle: "抖店登录已失效，发件退单核验已暂停", captchaTitle: "发件核验退单时遇抖店安全验证，已暂停发件", detail: `页面提示「${alert}」，处理后点「继续自动跑」确保绝不误发退单。`, authSummary: "抖店登录已失效已暂停发件", captchaSummary: "退单核验遇安全验证已暂停" });
  await pauseAutopilot("paused_circuit_breaker", { id: "system:pre_dispatch_refund_incomplete", kind: "system_error", severity: "critical", title: "发件退单核验页未完整加载或状态不可识别，已暂停发件防误发", detail: afRes.completeGuard.blockReason ?? "为保证已退货绝不发货，已暂停本轮发件。", targetPageKind: "aftersale_list" });
  return { ok: false, summary: afRes.completeGuard.blockReason ?? "退单页未完整加载已暂停发件" };
}

async function checkPreDispatchAftersales(settings: CopilotSettings, targetOrderIds: readonly string[], avoidTabId: number | undefined, phaseText: string, failClosedPause = false) {
  await setWavePhase("pre_dispatch_refund_check", phaseText);
  let afRes: Awaited<ReturnType<typeof queryAftersalesForOrdersAndFlagMakingAlerts>>;
  try { afRes = await queryAftersalesForOrdersAndFlagMakingAlerts(settings, targetOrderIds, { avoidTabId, syncToBackend: true }); }
  catch (err) {
    if (!failClosedPause || (await handleAuthErrorIfDetected(err))) throw err;
    await pauseAutopilot("paused_circuit_breaker", { id: "system:pre_dispatch_refund_incomplete", kind: "system_error", severity: "critical", title: "自动下单前售后核验调用失败，已暂停发件防误发", detail: errText(err), targetPageKind: "aftersale_list" });
    return { ok: false as const, summary: "自动下单前售后核验失败，已暂停发件" };
  }
  if (!afRes.completeGuard.canCommit) return pauseForIncompleteAftersaleCheck(afRes);
  await removeException("system:pre_dispatch_refund_incomplete");
  const refundSet = new Set([...getLiveState().liveRefundedOrderIds, ...afRes.rows.map((r) => r.externalOrderId)]);
  return { ok: true as const, hitRefunds: targetOrderIds.filter((id) => refundSet.has(id)) };
}

async function recordBlockedRefundForGroup(g: DoudianDispatchGroupItem, hitRefunds: readonly string[], prefix: string, countSkipped: boolean): Promise<void> {
  if (countSkipped) getLiveState().waveSkippedWeavers++;
  await saveDailyProgress({ refundsBlockedCount: (await loadDailyProgress()).refundsBlockedCount + hitRefunds.length });
  await upsertException({ id: `refund_block:${g.weaverId}`, kind: "refund_blocked", severity: "critical", title: `已拦停退货/退款单发件：${g.doudianAddressAlias}`, detail: `订单 ${hitRefunds.join("、")} 在抖店已有退货/退款记录，已强制剔除不发件，其余正常单不受影响。`, weaverId: g.weaverId, weaverNo: g.weaverNo, externalOrderId: hitRefunds[0], targetPageKind: "aftersale_list" });
  await appendLog("warn", "L0", `${prefix}${g.doudianAddressAlias}（${hitRefunds.join("、")}）`);
}

async function maybeTripCircuit(settings: CopilotSettings, title: string, detail: string): Promise<boolean> {
  const state = getLiveState();
  if (!shouldTripCircuitBreaker(state.consecutiveFailures, settings.consecutiveFailLimit)) return false;
  if (state.submittedAny) await captureShippedWaybillsBestEffort(settings, 2);
  await tripCircuitBreaker(title, detail);
  return true;
}

async function recordSubmittedWeaver(settings: CopilotSettings, g: DoudianDispatchGroupItem, orderIds: readonly string[], logMsg: string): Promise<void> {
  const state = getLiveState();
  state.waveCompletedWeavers++;
  Object.assign(state, { submittedAny: true, submittedOrderIds: [...new Set([...(state.submittedOrderIds ?? []), ...orderIds])], consecutiveFailures: 0 });
  await saveDailyProgress({ shippedWeaverIds: [...(await loadDailyProgress()).shippedWeaverIds, g.weaverId] });
  await appendLog("ok", "L0", logMsg); await persistAutopilotState();
  await captureShippedWaybillsBestEffort(settings, 1, { targetOrderIds: orderIds, maxAttempts: 2, retryDelayMs: 1200, switchBackToPending: true, restorePhase: "dispatching" });
}

export async function captureShippedWaybillsBestEffort(
  settings: CopilotSettings, maxPages = 5,
  opts?: { targetOrderIds?: readonly string[]; maxAttempts?: number; retryDelayMs?: number; switchBackToPending?: boolean; restorePhase?: "dispatching" },
): Promise<string> {
  const state = getLiveState(), rawExpected = opts?.targetOrderIds ?? state.submittedOrderIds ?? [];
  if (!state.submittedAny && !rawExpected.length) return "";
  let tabId: number | undefined;
  try {
    const expectedIds = [...new Set(rawExpected.map((s) => s.trim()).filter((s) => /^\d{15,22}$/.test(s)))];
    await setWavePhase("capturing_waybills", "正在自动切「已寄件」回传已下单运单号给织女…");
    tabId = state.pinnedTabId = (await ensureDoudianPage("online_post", 4200, state.pinnedTabId)).tabId;
    await switchPostTab(tabId, "shipped");
    const collected: ScrapedShippedRow[] = [], seenExpected = new Set<string>();
    const maxAttempts = opts?.maxAttempts ?? (expectedIds.length ? 4 : 1), retryDelayMs = opts?.retryDelayMs ?? 2500, useTargeted = expectedIds.length > 0 && expectedIds.length <= 20;
    for (let attempt = 1; attempt <= maxAttempts && !state.stopRequested; attempt++) {
      if (attempt > 1) { await setWavePhase("capturing_waybills", `等待快递分配剩余 ${expectedIds.filter((id) => !seenExpected.has(id)).length} 个运单号（第 ${attempt}/${maxAttempts} 次刷新已寄件）…`); await swSleep(retryDelayMs); }
      const qIds = useTargeted && (attempt < maxAttempts || Boolean(opts?.targetOrderIds)) ? expectedIds : undefined;
      const scraped = await sendTabCommandToId<{ rows: ScrapedShippedRow[] }>(tabId, { type: "P0_SCRAPE_SHIPPED_WAYBILLS", payload: qIds ? { maxPages: 1, orderIds: qIds } : { maxPages } });
      for (const r of scraped.rows ?? []) { collected.push(r); for (const oid of r.externalOrderIds ?? []) if (expectedIds.includes(oid)) seenExpected.add(oid); }
      if (!expectedIds.length || seenExpected.size >= expectedIds.length) break;
    }
    const synced = await syncLogisticsRows<{ pickupScheduledUpdated: number }>(settings, collected, opts?.targetOrderIds && expectedIds.length ? expectedIds : undefined);
    if (synced.rows.length && synced.result) {
      const uploaded = new Set(synced.rows.map((r) => r.externalOrderId)), rem = (state.submittedOrderIds ?? []).filter((id) => !uploaded.has(id));
      Object.assign(state, { submittedOrderIds: rem, submittedAny: rem.length > 0 }); await persistAutopilotState();
      const curDaily = await loadDailyProgress(), waybillMsg = `，自动回传运单 ${synced.rows.length} 个（待揽 ${synced.result.pickupScheduledUpdated}）`;
      await saveDailyProgress({ shippedAt: Date.now(), shippedWaybillCount: curDaily.shippedWaybillCount + Math.max(synced.result.pickupScheduledUpdated, seenExpected.size || synced.rows.length), shippedSummary: `已完成 ${state.waveCompletedWeavers} 位织女${waybillMsg}` });
      await appendLog("ok", "L0", `自动回传运单完成：抓取 ${synced.rows.length} 个（新增待揽入库 ${synced.result.pickupScheduledUpdated} 个）`);
      return waybillMsg;
    }
  } catch (err) { await appendLog("warn", "L0", `回传已寄件运单跳过：${errText(err)}`); }
  finally {
    if (opts?.switchBackToPending && tabId !== undefined) await switchPostTab(tabId, "pending");
    if (opts?.restorePhase === "dispatching" && state.phase === "capturing_waybills") { state.phase = "dispatching"; await persistAutopilotState(); }
  }
  return "";
}

async function reconcileMissingOrdersOnDemand(params: { settings: CopilotSettings; tabId: number; group: DoudianDispatchGroupItem; missingIds: readonly string[] }) {
  const { settings, tabId, group: g, missingIds } = params, shippedIds = new Set<string>(), refundedIds = new Set<string>();
  await setWavePhase("dispatching", `缺单核查：正在「已寄件」核对 ${g.doudianAddressAlias} 缺失的 ${missingIds.length} 笔单…`);
  try {
    await switchPostTab(tabId, "shipped");
    const synced = await syncLogisticsRows(settings, (await sendTabCommandToId<{ rows: ScrapedShippedRow[] }>(tabId, { type: "P0_SCRAPE_SHIPPED_WAYBILLS", payload: { maxPages: 1, orderIds: [...missingIds] } })).rows, missingIds);
    if (synced.rows.length) { synced.rows.forEach((r) => shippedIds.add(r.externalOrderId)); await appendLog("ok", "L0", `缺单归因：${g.doudianAddressAlias} 有 ${shippedIds.size} 笔已在「已寄件」，已补回流运单并自动剔除`); }
  } finally { await switchPostTab(tabId, "pending"); }

  const afterShipped = missingIds.filter((id) => !shippedIds.has(id));
  if (afterShipped.length) {
    try {
      await setWavePhase("dispatching", `缺单核查：正在「包裹中心」核对 ${afterShipped.length} 笔缺失订单是否已线下发货…`);
      const pTab = await openCleanPage("parcel_center", undefined, { background: true, avoidTabId: tabId });
      const pRes = await scrapeWithHydrateRetry(pTab, "parcel_center", () => sendTabCommandToId<{ rows: ScrapedShippedRow[]; completeness?: { tableHeaderPresent?: boolean; explicitEmptyStateVisible?: boolean } }>(pTab, { type: "P0_SCRAPE_PARCEL_CENTER_DOM", payload: { maxPages: 2, lookbackDays: 14, orderIds: afterShipped } }).catch(() => ({ rows: [] as ScrapedShippedRow[], completeness: undefined })));
      const synced = await syncLogisticsRows(settings, pRes.rows, afterShipped);
      if (synced.rows.length) { synced.rows.forEach((r) => shippedIds.add(r.externalOrderId)); await appendLog("ok", "L0", `缺单归因（包裹中心）：${g.doudianAddressAlias} 有 ${synced.rows.length} 笔已通过其他渠道发货，已自动回流运单并剔除`); }
    } catch {}
  }
  const stillMissing = missingIds.filter((id) => !shippedIds.has(id));
  if (stillMissing.length) {
    await setWavePhase("pre_dispatch_refund_check", `缺单核查：正在「售后管理」秒查 ${stillMissing.length} 笔消失单号…`);
    const afRes = await queryAftersalesForOrdersAndFlagMakingAlerts(settings, stillMissing, { avoidTabId: tabId, syncToBackend: true });
    if (!afRes.completeGuard.canCommit) return pauseForIncompleteAftersaleCheck(afRes);
    await removeException("system:pre_dispatch_refund_incomplete");
    afRes.rows.forEach((r) => refundedIds.add(r.externalOrderId));
  }
  return { ok: true as const, shippedIds: [...shippedIds], refundedIds: [...refundedIds], unexplainedIds: missingIds.filter((id) => !shippedIds.has(id) && !refundedIds.has(id)) };
}

export function filterAndQuarantineDispatchGroups(groups: readonly DoudianDispatchGroupItem[]) {
  const runnable: DoudianDispatchGroupItem[] = [], quarantined: DoudianDispatchGroupItem[] = [];
  let skippedAlreadyScheduledCount = 0;
  for (const g of groups) {
    const unscheduled = (g.packages ?? []).filter((p) => p.shipmentStatus !== "pickup_scheduled" && !p.trackingNo);
    const orderIds = typeof g.unscheduledCommaOrderIds === "string"
      ? g.unscheduledCommaOrderIds.split(",").map((s) => s.trim()).filter(Boolean)
      : [...new Set(unscheduled.flatMap((p) => p.externalOrderIds ?? []).map((s) => s.trim()).filter(Boolean))];
    if (!orderIds.length) { skippedAlreadyScheduledCount++; continue; }
    const comma = orderIds.join(",");
    (g.doudianAddrSyncState !== "synced" ? quarantined : runnable).push({ ...g, packageCount: unscheduled.length || orderIds.length, commaOrderIds: comma, unscheduledCommaOrderIds: comma, packages: unscheduled });
  }
  return { runnable, quarantined, skippedAlreadyScheduledCount };
}

const buildGatePayload = (cfg: CopilotSettings, targetOrderIds: string[], weaverNo: string, maxFreightFen: number, addrScan?: Partial<DispatchGatePayload>): DispatchGatePayload => ({
  targetOrderIds, weaverNo, primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier, maxFreightFen, knownRefundedOrderIds: getLiveState().liveRefundedOrderIds, ...addrScan,
});

async function finalizeWaveAndCaptureWaybills(settings: CopilotSettings): Promise<{ ok: boolean; summary: string }> {
  const state = getLiveState(), stopped = Boolean(state.stopRequested), waybillMsg = state.submittedAny ? await captureShippedWaybillsBestEffort(settings, stopped ? 1 : 5) : "";
  const { waveCompletedWeavers: okCnt, waveSkippedWeavers: skipCnt } = state;
  if (!stopped && !isPausedPhase(state.phase)) await saveDailyProgress({ dispatchAttemptedDateKey: getCstDateKey() });
  Object.assign(state, { running: false, phase: "idle", pendingConfirm: null, queue: [], cursor: 0, leaseUntilMs: undefined, currentTaskText: stopped ? "已人工暂停 · 随时可重新启动" : IDLE_TASK_TEXT });
  await persistAutopilotState();
  return { ok: !stopped, summary: stopped ? `已人工急停：已完成 ${okCnt} 位，跳过 ${skipCnt} 位${waybillMsg}` : `本轮发件结束：成功 ${okCnt} 位，跳过入异常箱 ${skipCnt} 位${waybillMsg}` };
}

async function executeVerifiedSubmitForGroup(params: { tabId: number; group: DoudianDispatchGroupItem; settings: CopilotSettings; gatePayload: DispatchGatePayload }): Promise<{ ok: boolean; circuitTripped: boolean }> {
  const { tabId, group: g, settings, gatePayload } = params, state = getLiveState();
  await setWavePhase("dispatching", `双快照终检通过，正在提交 ${g.doudianAddressAlias}…`);
  const res = await sendTabCommandToId<{ submitted: boolean; ambiguous?: boolean; reason: string; report: FourGateAssertionReport }>(tabId, {
    type: "P0_VERIFY_AND_SUBMIT_DISPATCH", payload: { ...gatePayload, armedByMode: settings.autopilotMode === "full_auto" ? "full_auto" : "confirm_countdown" },
  });
  if (res.submitted) {
    await removeException(`freight_over_limit:${g.weaverId}`); await removeException(`dispatch_blocked:${g.weaverId}`);
    await recordSubmittedWeaver(settings, g, gatePayload.targetOrderIds, `✅ 自动发件成功：${g.doudianAddressAlias}（${res.report.selectedCarrierText} ¥${((res.report.estimatedFreightFen ?? 0) / 100).toFixed(2)}）`);
    return { ok: true, circuitTripped: false };
  }
  state.waveSkippedWeavers++; state.consecutiveFailures++;
  await upsertException({ id: `dispatch_blocked:${g.weaverId}`, kind: "dispatch_blocked", severity: res.ambiguous ? "critical" : "warn", title: res.ambiguous ? `${g.doudianAddressAlias} 下单结果未确认（请人工核验防重发）` : `${g.doudianAddressAlias} 提交前二次复核或抖店拦截`, detail: res.reason, weaverId: g.weaverId, weaverNo: g.weaverNo, targetPageKind: "online_post" });
  await appendLog("warn", "L0", `下单未确认/拦截 ${g.doudianAddressAlias}：${res.reason}`);
  return { ok: false, circuitTripped: await maybeTripCircuit(settings, `连续 ${state.consecutiveFailures} 位织女下单失败/拦截，已触发熔断暂停`, "防止抖店接口报错或页面改版导致批量误判，请核对左侧「在线寄件」页面后再恢复。") };
}

export async function advanceWaveStep(settings?: CopilotSettings): Promise<{ ok: boolean; summary: string }> {
  await ensureHydrated();
  const cfg = settings ?? (await loadSettings()), state = getLiveState(), queue = state.queue ?? [];
  let cursor = state.cursor ?? 0;
  if (cursor >= queue.length) return finalizeWaveAndCaptureWaybills(cfg);

  state.running = true; await setWavePhase("dispatching", state.currentTaskText);
  const tabId = state.pinnedTabId = (await ensureDoudianPage("online_post", 4200, state.pinnedTabId)).tabId;
  await switchPostTab(tabId, "pending");
  const nextGroup = async (incSkip = false) => { if (incSkip) state.waveSkippedWeavers++; state.cursor = ++cursor; await persistAutopilotState(); };

  while (cursor < queue.length) {
    if (state.stopRequested) { await appendLog("warn", "L3", "收到人工急停信号，终止剩余发件队列"); break; }
    const g = queue[cursor]!, maxFreightFen = state.overrideMaxFreightFen ?? cfg.maxFreightFen;
    let activeIds = g.commaOrderIds.split(",").map((s) => s.trim()).filter(Boolean);
    state.cursor = cursor; await setWavePhase("dispatching", `(${cursor + 1}/${queue.length}) 正在处理 ${g.doudianAddressAlias}…`);

    const knownSet = new Set(state.liveRefundedOrderIds), preHit = activeIds.filter((id) => knownSet.has(id));
    if (preHit.length) {
      activeIds = activeIds.filter((id) => !knownSet.has(id));
      await recordBlockedRefundForGroup(g, preHit, "⛔ 已剔除退单不发件：", !activeIds.length);
      if (!activeIds.length) { await nextGroup(); continue; }
      await appendLog("info", "L0", `${g.doudianAddressAlias} 剔除 ${preHit.length} 笔退单后，继续发其余 ${activeIds.length} 笔正常单`);
    }

    const groupExcluded = [...new Set((g.packages ?? []).flatMap((p) => p.excludedCarriers ?? []))];
    const prepareForIds = (ids: string[]) => sendTabCommandToId<PrepareGroupResponse>(tabId, {
      type: "P0_PREPARE_DISPATCH_GROUP",
      payload: { ...buildGatePayload(cfg, ids, g.weaverNo, maxFreightFen, { blockedCarriers: g.blockedCarriers, excludedCarriers: groupExcluded.length ? groupExcluded : undefined, preferJdUrgentRelay: g.preferJdUrgentRelay }), commaOrderIds: ids.join(","), doudianAddressAlias: g.doudianAddressAlias },
    });
    let prep = await prepareForIds(activeIds), needsReprepare = false, hasUnexplained = false;

    const missingIds = (prep.missingOrderIds ?? []).filter((id) => activeIds.includes(id));
    if (missingIds.length && !state.stopRequested) {
      const attr = await reconcileMissingOrdersOnDemand({ settings: cfg, tabId, group: g, missingIds });
      if (!attr.ok) return attr;
      if (attr.refundedIds.length) await recordBlockedRefundForGroup(g, attr.refundedIds, "⛔ 缺单按需核查确认秒退已剔除：", !activeIds.some((id) => !attr.refundedIds.includes(id) && !attr.shippedIds.includes(id)));
      if (attr.unexplainedIds.length) { hasUnexplained = true; await appendLog("warn", "L0", `⚠️ ${g.doudianAddressAlias} 订单 ${attr.unexplainedIds.join("、")} 在待寄件、已寄件和售后页均未查到`); }
      else {
        const dropSet = new Set([...attr.shippedIds, ...attr.refundedIds]);
        activeIds = activeIds.filter((id) => !dropSet.has(id));
        if (!activeIds.length) { await nextGroup(); continue; }
        needsReprepare = true;
      }
    }
    const rowRefundIds = (prep.rowRefundedOrderIds ?? []).filter((id) => activeIds.includes(id));
    if (!hasUnexplained && rowRefundIds.length) {
      activeIds = activeIds.filter((id) => !rowRefundIds.includes(id));
      await recordBlockedRefundForGroup(g, rowRefundIds, "⛔ 待寄件行内命中售后标记已剔除：", !activeIds.length);
      if (!activeIds.length) { await nextGroup(); continue; }
      needsReprepare = true;
    }
    const riskFlagged = (prep.riskFlaggedOrders ?? []).filter((r) => activeIds.includes(r.orderId));
    if (!hasUnexplained && riskFlagged.length) {
      const flaggedIds = new Set(riskFlagged.map((r) => r.orderId)), detailText = riskFlagged.map((r) => `${r.orderId}（${r.reasons.join("、")}）`).join("；");
      await upsertException({ id: `order_risk:${g.weaverId}`, kind: "dispatch_blocked", severity: "warn", title: `含买家留言或改址/风控标记，已转人工核对：${g.doudianAddressAlias}`, detail: `${detailText}。已暂停自动发这 ${riskFlagged.length} 笔，请在抖店确认无误后再发。`, weaverId: g.weaverId, weaverNo: g.weaverNo, externalOrderId: riskFlagged[0]!.orderId, targetPageKind: "online_post" });
      await appendLog("warn", "L3", `⚠️ 拦截留言/改址风险单：${g.doudianAddressAlias} -> ${detailText}`);
      activeIds = activeIds.filter((id) => !flaggedIds.has(id));
      if (!activeIds.length) { await nextGroup(true); continue; }
      needsReprepare = true;
    }
    if (needsReprepare && !state.stopRequested) { await setWavePhase("dispatching", `(${cursor + 1}/${queue.length}) 剔除异常单后重新核验 ${g.doudianAddressAlias}（剩余 ${activeIds.length} 笔）…`); prep = await prepareForIds(activeIds); }

    const targetOrderIds = activeIds;
    let report = prep.report;
    const addrScan = { duplicateAddressDetected: Boolean(prep.duplicateAddressDetected), verifiedUniqueAddressCount: prep.verifiedUniqueAddressCount, matchedAddressOptions: prep.matchedAddressOptions, blockedCarriers: g.blockedCarriers, excludedCarriers: groupExcluded.length ? groupExcluded : undefined, preferJdUrgentRelay: g.preferJdUrgentRelay };
    const gatePayload = buildGatePayload(cfg, targetOrderIds, g.weaverNo, maxFreightFen, addrScan);
    const decide = (modelProposal?: Parameters<typeof decideDispatchRecovery>[0]["modelProposal"]) => decideDispatchRecovery({ report, weaverAlias: g.doudianAddressAlias, primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier, maxFreightFen, l1MinConfidence: cfg.l1MinConfidence, modelProposal });
    const isHardBlock = () => { const q = decide(); return q.route === "escalate_l3" && ["captcha", "auth_expired", "refund_blocked"].includes(q.kind); };

    if (!report.allGreen && !state.stopRequested && !isHardBlock()) {
      const failed = report.gates.filter((gt) => !gt.passed);
      if (cfg.fallbackCarrier && report.selectedCarrierText && !report.selectedCarrierText.includes(cfg.fallbackCarrier) && failed.some((gt) => gt.id === "carrier_rule" || gt.id === "freight_and_clean")) {
        await appendLog("info", "L0", `${g.doudianAddressAlias} 尝试切乡镇兜底快递「${cfg.fallbackCarrier}」重验 5 锁`);
        await sendTabCommandToId(tabId, { type: "P0_SELECT_CARRIER", payload: { carrierName: cfg.fallbackCarrier } });
        report = await sendTabCommandToId<FourGateAssertionReport>(tabId, { type: "P0_RUN_FOUR_GATES", payload: gatePayload });
      }
      for (const layer of ["L1", "L2"] as const) {
        if (report.allGreen || state.stopRequested || isHardBlock()) break;
        const modelUrl = layer === "L1" ? cfg.l1FastModelUrl : cfg.l2SlowModelUrl;
        if (!modelUrl) continue;
        await appendLog("info", layer, `调用 ${layer} 模型尝试排除页面异常（仅脱敏结构）…`);
        const proposal = await querySafeRecoveryModel({ url: modelUrl, apiKey: layer === "L1" ? cfg.l1FastModelKey : cfg.l2SlowModelKey, layer, pageKind: "online_post", failedGates: report.gates.filter((gt) => !gt.passed).map((gt) => ({ id: gt.id, detail: gt.detail })), visibleAlerts: report.blockingAlerts, allowedCarriers: [cfg.primaryCarrier, cfg.fallbackCarrier].filter(Boolean) });
        const recovery = decide(proposal);
        if (recovery.route !== "retry_after_l0_action") break;
        await sendTabCommandToId(tabId, recovery.action === "close_benign_popup" ? { type: "P0_CLOSE_BENIGN_POPUPS" } : { type: "P0_SELECT_CARRIER", payload: { carrierName: recovery.value } });
        await appendLog("info", layer, `${layer} 执行「${recovery.action}」后强制回 L0 重验 5 重硬锁`);
        report = await sendTabCommandToId<FourGateAssertionReport>(tabId, { type: "P0_RUN_FOUR_GATES", payload: gatePayload });
      }
    }
    if (state.stopRequested) break;

    const finalDec = decide();
    if (finalDec.route === "escalate_l3") {
      state.waveSkippedWeavers++; state.consecutiveFailures++;
      const exc = { id: finalDec.kind === "auth_expired" ? "auth:expired" : `${finalDec.kind}:${g.weaverId}`, kind: finalDec.kind, severity: finalDec.severity, title: finalDec.title, detail: finalDec.detail, weaverId: g.weaverId, weaverNo: g.weaverNo, externalOrderId: targetOrderIds[0], suggestedFreightFen: finalDec.suggestedFreightFen, targetPageKind: "online_post" as const };
      await appendLog("warn", "L3", `转入异常箱：${finalDec.title}`);
      if (finalDec.pauseWave) { await pauseAutopilot(finalDec.kind === "auth_expired" ? "paused_auth_expired" : "paused_captcha", exc); return { ok: false, summary: finalDec.title }; }
      await upsertException(exc);
      if (await maybeTripCircuit(cfg, `连续 ${state.consecutiveFailures} 位织女未通过安全锁，已触发熔断暂停`, "防止抖店页面改版导致批量误判，请先看左侧「在线寄件」页面状态，确认正常后点恢复。")) return { ok: false, summary: "连续失败触发熔断，已安全停机" };
      await nextGroup(); continue;
    }

    const activePkgs = (g.packages ?? []).filter((p) => p.externalOrderIds.some((id) => targetOrderIds.includes(id)));
    const riskWarning = g.riskLevel === "collision_high_risk" && targetOrderIds.length > 1
      ? "同城多款混发高危组：请核对织女各包裹袋码再确认发出"
      : activePkgs.length > 1 && activePkgs.some((p) => !p.bagQrCode) ? "多包组合存在未扫袋码包裹：请确认织女已封袋贴码后再发出" : undefined;

    if (cfg.autopilotMode === "assist_fill" || cfg.autopilotMode === "confirm_countdown" || Boolean(riskWarning)) {
      const sendWebhook = state.confirmWebhookSentWaveId !== state.waveId;
      Object.assign(state, { running: true, cursor, confirmWebhookSentWaveId: state.waveId, pendingConfirm: { weaverId: g.weaverId, weaverNo: g.weaverNo, alias: g.doudianAddressAlias, packageCount: targetOrderIds.length, commaOrderIds: targetOrderIds.join(","), targetOrderIds, carrierText: report.selectedCarrierText, estimatedFreightFen: report.estimatedFreightFen, ...(report.maxSinglePackageFreightFen !== undefined ? { maxSinglePackageFreightFen: report.maxSinglePackageFreightFen } : {}), maxFreightFen, ...(riskWarning ? { riskWarning } : {}), ...addrScan, createdAt: Date.now() } });
      await setWavePhase("awaiting_confirm", riskWarning ? `高危组需人工确认：${riskWarning}` : cfg.autopilotMode === "assist_fill" ? "5 盏锁全绿（仅填单模式）：请在左侧点下单后回来点继续" : "5 盏锁全绿：等你点一下「立即发出」", CONFIRM_WAIT_LEASE_TTL_MS);
      void notifyOperatorAlert({ id: `awaiting_confirm:${state.waveId ?? g.weaverId}`, kind: "dispatch_blocked", severity: "warn", title: `${riskWarning ? "高危组待人工确认" : "待你确认发件"}（${cursor + 1}/${queue.length}）：${g.doudianAddressAlias}`, detail: `${targetOrderIds.length} 包已过 5 重硬锁（${report.selectedCarrierText} 总报价 ¥${((report.estimatedFreightFen ?? 0) / 100).toFixed(2)}）${riskWarning ? `；${riskWarning}` : ""}，请在 30 分钟内确认。`, createdAt: Date.now(), weaverId: g.weaverId, weaverNo: g.weaverNo, targetPageKind: "online_post" }, { sendWebhook });
      return { ok: true, summary: `已就绪 ${g.doudianAddressAlias}（${cursor + 1}/${queue.length}），等待人工确认` };
    }

    const afCheck = await checkPreDispatchAftersales(cfg, targetOrderIds, tabId, `自动下单前秒查目标单售后状态：${g.doudianAddressAlias}…`, true);
    if (!afCheck.ok) return afCheck;
    if (afCheck.hitRefunds.length) { await recordBlockedRefundForGroup(g, afCheck.hitRefunds, "⛔ 自动下单前按单秒查拦截退单不发件：", true); await nextGroup(); continue; }

    const execRes = await executeVerifiedSubmitForGroup({ tabId, group: g, settings: cfg, gatePayload });
    if (execRes.circuitTripped) return { ok: false, summary: "连续失败触发熔断，已安全停机" };
    await nextGroup();
    if (execRes.ok && cursor < queue.length && !state.stopRequested) await sleepHumanPace(cfg);
  }
  return finalizeWaveAndCaptureWaybills(cfg);
}

export function runDispatchWave(opts?: { singleWeaverId?: string; overrideMaxFreightFen?: number }): Promise<{ ok: boolean; summary: string }> {
  return withWorkflow("dispatch_wave", { phase: "dispatching", taskText: "正在拉取待发织女队列并校验店铺安全开关…", minHeadroomMs: 30 * 60_000, busyError: "已有自动发件任务正在运行", keepAwaitingConfirm: true }, async ({ settings, state }) => {
    const switchViolations = state.exceptions.filter((e) => e.kind === "switch_violation");
    if (switchViolations.length) {
      const msg = `存在 ${switchViolations.length} 项未修复的店铺防呆开关告警（${switchViolations[0]!.title}），已阻止发件以防合单撞车或退错仓`;
      await appendLog("warn", "L0", `⛔ ${msg}`); return { ok: false, summary: msg };
    }
    Object.assign(state, { waveId: `wave_${Date.now()}`, consecutiveFailures: 0, waveCompletedWeavers: 0, waveSkippedWeavers: 0, waveTotalWeavers: 0, queue: [], cursor: 0, submittedAny: false, submittedOrderIds: Array.isArray(state.submittedOrderIds) ? state.submittedOrderIds : [], overrideMaxFreightFen: opts?.overrideMaxFreightFen, pendingConfirm: null, confirmWebhookSentWaveId: undefined });
    await persistAutopilotState();
    if (state.stopRequested) return finalizeWaveAndCaptureWaybills(settings);

    const queueRes = await callCloud<{ groups: DoudianDispatchGroupItem[]; addressTodos: DoudianAddressTodoItem[] }>(settings, "admin.listDoudianDispatchQueue", { doudianShopId: settings.doudianShopId, onlyEligibleNow: !opts?.singleWeaverId });
    await syncAddressTodoExceptions(queueRes.addressTodos ?? []);
    const scoped = opts?.singleWeaverId ? (queueRes.groups ?? []).filter((g) => g.weaverId === opts.singleWeaverId) : (queueRes.groups ?? []);
    const { runnable, quarantined, skippedAlreadyScheduledCount } = filterAndQuarantineDispatchGroups(scoped);
    for (const q of quarantined) {
      state.waveSkippedWeavers++;
      const todo = (queueRes.addressTodos ?? []).find((t) => t.userId === q.weaverId || t.weaverNo === q.weaverNo);
      await upsertException({ id: todo ? `addr_todo:${todo.userId}` : `addr_blocked:${q.weaverId}`, kind: "addr_onboarding", severity: "critical", title: `发件地址未同步/已改址，已拦停发件：${q.doudianAddressAlias}`, detail: `织女短码 ${q.weaverNo} 当前地址状态为「${q.doudianAddrSyncState}」，必须先在抖店地址库重录并标可用后才可发件！`, weaverId: q.weaverId, weaverNo: q.weaverNo, userId: q.weaverId, targetPageKind: "address_list", ...(todo ? { addressTodo: todo } : {}) });
      await appendLog("warn", "L0", `⛔ 拦截未同步/改址织女不发件：${q.doudianAddressAlias}（${q.doudianAddrSyncState}）`);
    }
    if (skippedAlreadyScheduledCount) await appendLog("info", "L0", `已自动过滤 ${skippedAlreadyScheduledCount} 位仅含已预约取件（pickup_scheduled）的织女`);
    Object.assign(state, { queue: runnable, cursor: 0, waveTotalWeavers: runnable.length });
    if (!runnable.length) {
      await saveDailyProgress({ dispatchAttemptedDateKey: getCstDateKey() });
      const msg = quarantined.length ? `无安全可发织女（${quarantined.length} 位因地址未同步/改址已转入异常箱）` : "当前暂无待发抖店包裹";
      await appendLog("ok", "L0", msg); return { ok: true, summary: msg };
    }
    await persistAutopilotState();
    return advanceWaveStep(settings);
  });
}

export async function handleConfirmPendingDispatch(decision: "submit" | "skip"): Promise<{ acknowledged: boolean; summary: string }> {
  if (!tryAcquireWorkflowLockSync("dispatch_wave")) throw new Error("发件步骤正在处理中，请稍候");
  try {
    if (await expireStaleAwaitingConfirmIfNeeded(Date.now(), { ignoreLock: true })) return { acknowledged: false, summary: "该待确认发件已超过 30 分钟有效期，已自动结束以防数据过期，请点「立即跑一轮自动发件」重新核验" };
    const state = getLiveState(), pc = state.pendingConfirm, queue = state.queue ?? [], cursor = state.cursor ?? 0;
    if (!pc || cursor >= queue.length) { Object.assign(state, { pendingConfirm: null, running: false, phase: "idle", leaseUntilMs: undefined }); await persistAutopilotState(); return { acknowledged: false, summary: "当前无待确认的发件任务" }; }
    const settings = await loadSettings(), g = queue[cursor]!;
    Object.assign(state, { pendingConfirm: null, leaseUntilMs: Date.now() + 90_000 }); await persistAutopilotState();

    let needPace = false;
    if (decision === "skip") { state.waveSkippedWeavers++; await appendLog("info", "L3", `人工跳过：${g.doudianAddressAlias}`); }
    else if (settings.autopilotMode === "assist_fill") await recordSubmittedWeaver(settings, g, pc.targetOrderIds, `人工确认完成下单：${g.doudianAddressAlias}`);
    else {
      const afCheck = await checkPreDispatchAftersales(settings, pc.targetOrderIds, state.pinnedTabId, `提交前秒查目标单售后状态：${g.doudianAddressAlias}…`);
      if (!afCheck.ok) return { acknowledged: true, summary: afCheck.summary };
      if (afCheck.hitRefunds.length) await recordBlockedRefundForGroup(g, afCheck.hitRefunds, "⛔ 确认提交前按单秒查拦截退单不发件：", true);
      else {
        const tabId = state.pinnedTabId = (await ensureDoudianPage("online_post", 4200, state.pinnedTabId)).tabId;
        const excluded = [...new Set((g.packages ?? []).flatMap((p) => p.excludedCarriers ?? []))];
        const gatePayload = buildGatePayload(settings, pc.targetOrderIds, g.weaverNo, pc.maxFreightFen, { duplicateAddressDetected: pc.duplicateAddressDetected, verifiedUniqueAddressCount: pc.verifiedUniqueAddressCount, matchedAddressOptions: pc.matchedAddressOptions, blockedCarriers: g.blockedCarriers, excludedCarriers: excluded.length ? excluded : undefined, preferJdUrgentRelay: g.preferJdUrgentRelay });
        const execRes = await executeVerifiedSubmitForGroup({ tabId, group: g, settings, gatePayload });
        if (execRes.circuitTripped) return { acknowledged: true, summary: "连续失败触发熔断，已安全停机" };
        needPace = execRes.ok;
      }
    }
    state.cursor = cursor + 1; await persistAutopilotState();
    if (needPace && state.cursor < queue.length && !state.stopRequested) await sleepHumanPace(settings);
    return { acknowledged: true, summary: (await advanceWaveStep(settings)).summary };
  } catch (err) {
    const handledAuth = await handleAuthErrorIfDetected(err), state = getLiveState(), msg = errText(err);
    if (!handledAuth && !isPausedPhase(state.phase)) {
      Object.assign(state, { running: false, phase: "idle", pendingConfirm: null, leaseUntilMs: undefined, lastError: msg, currentTaskText: IDLE_TASK_TEXT });
      await upsertException({ id: "system:confirm_dispatch_error", kind: "system_error", severity: "critical", title: "确认发件执行出错，已安全停止本步", detail: `${msg.slice(0, 120)}（请核对左侧「在线寄件」页面状态后再恢复）`, targetPageKind: "online_post" });
      await appendLog("error", "L0", `确认发件异常中止：${msg}`);
    }
    throw err;
  } finally { releaseWorkflowLock("dispatch_wave"); }
}

export async function requestStopAutopilot(): Promise<void> {
  await ensureHydrated();
  Object.assign(getLiveState(), { stopRequested: true, pendingConfirm: null, queue: [], cursor: 0, running: false, phase: "idle", leaseUntilMs: undefined, currentTaskText: "已人工暂停 · 随时可重新启动" });
  await persistAutopilotState();
}
