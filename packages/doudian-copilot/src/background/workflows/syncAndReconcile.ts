import { verifyPageCompletenessForZeroRefund } from "../../core/autonomy.ts";
import { computeStateDiffOrderSets, diffStockWaterlines, evaluateShopSafetySwitches, extractPerLineScrapedBills, getCstDateKey } from "../../core/extractors.ts";
import type {
  CopilotSettings, CopilotStateDiffSnapshot, DoudianAddressTodoItem, OrderFulfillmentCard, PageCompletenessSignals,
  ScrapedAddressRow, ScrapedAftersaleDomRow, ScrapedBillDomRow, ScrapedGoodsStockRow, ScrapedOrderDomRow,
  ScrapedShippedRow, ShopSwitchSnapshot,
} from "../../core/types.ts";
import {
  appendLog, callCloud, ensureDoudianPage, ensureHydrated, errText, getLiveState, handleAuthErrorIfDetected,
  hydrateBackgroundPageOnce, loadDailyProgress, openCleanPage, pauseForBlockingAlert, persistAutopilotState,
  removeException, saveDailyProgress, scrapeWithHydrateRetry, sendTabCommandToId, switchPostTab,
  syncLogisticsRows, syncTruncationException, upsertException, withWorkflow,
} from "../runtime.ts";

const CONFIRMED_STAGE_STATUS_RE = /(待平台处理|待平台介入|平台介入中|客服介入中|仲裁中|待买家退货|待买家寄回|等待买家退货|退货中|待退货|待收货|待商家收货|等待商家收货|换货中|补发中|退款中)/;
export type CopilotAftersaleRow = ScrapedAftersaleDomRow & { stage?: "pending_review" | "confirmed" };
type CopilotOrderRow = ScrapedOrderDomRow & { parentExternalOrderId?: string };

const resolveStage = (r: CopilotAftersaleRow): "pending_review" | "confirmed" =>
  r.stage === "pending_review" || r.stage === "confirmed" ? r.stage : r.refundStatus === "refunded" || CONFIRMED_STAGE_STATUS_RE.test(String(r.rawStatusText ?? "")) ? "confirmed" : "pending_review";
const chunkList = <T>(items: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
const mapRefundRows = (rows: readonly CopilotAftersaleRow[]) => rows.map((r) => ({ externalOrderId: r.externalOrderId, refundStatus: r.refundStatus, stage: resolveStage(r), reason: r.reason || r.rawStatusText }));

async function commitExtraClosedChunks(settings: CopilotSettings, extraChunks: readonly string[][], warnPrefix?: string): Promise<void> {
  for (const chunk of extraChunks) {
    const p = callCloud(settings, "admin.commitDouyinCsv", { orderRows: [], refundRows: [], closedRefundExternalIds: chunk, confirmZeroRefundsToday: true, doudianShopId: settings.doudianShopId });
    if (warnPrefix) await p.catch((err) => appendLog("warn", "L0", `${warnPrefix}${errText(err)}`)); else await p;
  }
}

export async function syncAddressTodoExceptions(todos: readonly DoudianAddressTodoItem[]): Promise<void> {
  await ensureHydrated();
  const state = getLiveState(), activeIds = new Set(todos.map((t) => `addr_todo:${t.userId}`));
  state.exceptions = state.exceptions.filter((e) => e.kind !== "addr_onboarding" || activeIds.has(e.id) || e.id.startsWith("addr_blocked:"));
  for (const t of todos) {
    const dirty = t.doudianAddrSyncState === "dirty_addr_changed";
    await upsertException({
      id: `addr_todo:${t.userId}`, kind: "addr_onboarding", severity: dirty ? "critical" : "warn",
      title: `${dirty ? "织女改址须重录" : "新织女待录址"}：${t.doudianAddressAlias}`,
      detail: `${t.smartFillLine}（点一键填表后只需输织女短信码点保存，插件会自动识别并标可用）`,
      userId: t.userId, weaverNo: t.weaverNo, targetPageKind: "address_list", addressTodo: t,
    }, false);
  }
  await persistAutopilotState();
}

export async function autoConfirmSyncedAddressTodos(settings: CopilotSettings, todos: readonly DoudianAddressTodoItem[], opts?: { avoidTabId?: number }): Promise<number> {
  const pending = todos.filter((t) => t.doudianAddrSyncState === "pending_sync" && Boolean(t.weaverNo));
  if (!pending.length) return 0;
  let confirmed = 0;
  try {
    const { tabId } = await ensureDoudianPage("address_list", 4200, undefined, { background: true, avoidTabId: opts?.avoidTabId });
    for (const todo of pending.slice(0, 8)) {
      const targetNo = todo.weaverNo.trim().toUpperCase();
      const res = await sendTabCommandToId<{ rows: ScrapedAddressRow[] }>(tabId, { type: "P1_SCRAPE_ADDRESS_BOOK", payload: { targetWeaverNo: targetNo, maxPages: 2 } }).catch(() => ({ rows: [] as ScrapedAddressRow[] }));
      const matches = (res.rows ?? []).filter((r) => (r.weaverNo ?? "").toUpperCase() === targetNo);
      if (matches.length === 1 && !matches[0]!.isRemoteNoRecord) {
        await callCloud(settings, "admin.syncWeaverDoudianAddress", { userId: todo.userId, state: "synced", doudianShopId: settings.doudianShopId });
        await removeException(`addr_todo:${todo.userId}`); await removeException(`addr_blocked:${todo.userId}`);
        await appendLog("ok", "L0", `检测到新址已保存，自动标可用：${todo.doudianAddressAlias}`);
        confirmed++;
      }
    }
  } catch {}
  return confirmed;
}

async function pruneResolvedStaleExceptions(snap: CopilotStateDiffSnapshot): Promise<void> {
  await ensureHydrated();
  const state = getLiveState(), activeWeavers = new Set(snap.readyDispatchGroups.map((g) => g.weaverId));
  const activeOrders = new Set([...snap.knownActiveExternalOrderIds, ...snap.readyDispatchGroups.flatMap((g) => g.packages.flatMap((p) => p.externalOrderIds))]);
  const prevLen = state.exceptions.length;
  state.exceptions = state.exceptions.filter((e) => {
    if (e.kind === "freight_over_limit" || (e.kind === "dispatch_blocked" && e.id.startsWith("dispatch_blocked:"))) return !e.weaverId || activeWeavers.has(e.weaverId);
    if (e.id.startsWith("order_risk:") || e.kind === "refund_blocked") return !e.externalOrderId || activeOrders.has(e.externalOrderId);
    return true;
  });
  if (state.exceptions.length !== prevLen) await persistAutopilotState();
}

async function flagMakingRefundAlerts(settings: CopilotSettings, rows: readonly ScrapedAftersaleDomRow[], limit = 50): Promise<void> {
  const state = getLiveState();
  for (const row of rows.slice(0, limit)) {
    if (state.stopRequested) break;
    try {
      const card = await callCloud<OrderFulfillmentCard>(settings, "admin.lookupOrderFulfillmentCard", { externalOrderId: row.externalOrderId });
      if (!card.found || !card.isMakingOrPast) continue;
      const evidenceCopy = [
        `订单号：${card.externalOrderId}`, `包裹号：${card.packageId ?? "-"}`, `状态：${card.packageStatus ?? "-"}`, `织女短码：${card.weaverNo ?? "-"}`,
        card.startedMakingAt ? `开工时间：${new Date(card.startedMakingAt).toLocaleString("zh-CN")}` : "",
        card.bagQrCode ? `唯一袋码：${card.bagQrCode}` : "", card.trackingNo ? `运单号：${card.trackingNo}` : "",
      ].filter(Boolean).join(" | ");
      await upsertException({
        id: `making_refund:${card.externalOrderId}`, kind: "making_refund_alert", severity: "critical",
        title: `高危退单拦截：订单 ${card.externalOrderId} 已开工/已发出`,
        detail: `织女短码 ${card.weaverNo ?? "-"}（${card.skuSummary ?? "定制款"}）已进入 ${card.packageStatus ?? "制作/发货"} 阶段，切勿直接批准该笔退款！`,
        externalOrderId: card.externalOrderId, weaverNo: card.weaverNo, evidenceCopy, targetPageKind: "aftersale_list",
      });
    } catch (err) { if (await handleAuthErrorIfDetected(err)) throw err; }
  }
}

export async function refreshLiveRefundsAndFlagMakingAlerts(settings: CopilotSettings, opts?: { avoidTabId?: number }) {
  await ensureHydrated();
  const state = getLiveState(), tabId = await openCleanPage("aftersale_list", undefined, { background: true, avoidTabId: opts?.avoidTabId });
  const res = await sendTabCommandToId<{ rows: CopilotAftersaleRow[]; closedOrderIds?: string[]; completeness: PageCompletenessSignals }>(tabId, { type: "P0_SCRAPE_AFTERSALES_DOM", payload: { maxPages: 15, lookbackDays: 21 } });
  const rows: CopilotAftersaleRow[] = (res.rows ?? []).map((r) => ({ ...r, stage: resolveStage(r) })), activeSet = new Set(rows.map((r) => r.externalOrderId));
  const closedOrderIds = [...new Set((res.closedOrderIds ?? []).map((s) => s.trim()).filter((id) => id && !activeSet.has(id)))];
  const completeGuard = verifyPageCompletenessForZeroRefund(rows.length, res.completeness);
  if (completeGuard.canCommit) { state.liveRefundedOrderIds = [...activeSet]; state.lastRefundCheckAt = Date.now(); await persistAutopilotState(); }
  await flagMakingRefundAlerts(settings, rows, 50);
  return { rows, closedOrderIds, completeness: res.completeness, completeGuard };
}

export async function queryAftersalesForOrdersAndFlagMakingAlerts(settings: CopilotSettings, orderIds: readonly string[], opts?: { avoidTabId?: number; syncToBackend?: boolean }) {
  await ensureHydrated();
  const cleanIds = [...new Set(orderIds.map((s) => s.trim()).filter(Boolean))];
  if (!cleanIds.length) return { rows: [] as CopilotAftersaleRow[], closedOrderIds: [] as string[], completeness: { tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 0 } as PageCompletenessSignals, completeGuard: { canCommit: true, confirmZeroRefundsToday: true } as ReturnType<typeof verifyPageCompletenessForZeroRefund> };
  const state = getLiveState(), tabId = await openCleanPage("aftersale_list", undefined, { background: true, avoidTabId: opts?.avoidTabId });
  const runBatch = async (batchIds: string[]) => {
    const idSet = new Set(batchIds);
    const norm = (rawRows: readonly CopilotAftersaleRow[] | undefined, rawClosed: readonly string[] | undefined, completeness: PageCompletenessSignals) => {
      const matched = (rawRows ?? []).filter((r) => idSet.has(r.externalOrderId)).map((r) => ({ ...r, stage: resolveStage(r) })), active = new Set(matched.map((r) => r.externalOrderId));
      return { rows: matched, closedOrderIds: [...new Set((rawClosed ?? []).map((s) => s.trim()).filter((id) => idSet.has(id) && !active.has(id)))], completeness };
    };
    const fb = async () => { const r = await sendTabCommandToId<{ rows: CopilotAftersaleRow[]; closedOrderIds?: string[]; completeness: PageCompletenessSignals }>(tabId, { type: "P0_SCRAPE_AFTERSALES_DOM", payload: { maxPages: 2, lookbackDays: 21 } }); return norm(r.rows, r.closedOrderIds, r.completeness); };
    try {
      const q = await sendTabCommandToId<{ rows?: CopilotAftersaleRow[]; closedOrderIds?: string[]; queried?: boolean; completeness?: PageCompletenessSignals }>(tabId, { type: "P0_QUERY_AFTERSALES_BY_ORDERS", payload: { orderIds: batchIds } });
      return q?.queried && q.completeness ? norm(q.rows, q.closedOrderIds, q.completeness) : fb();
    } catch (err) { if (await handleAuthErrorIfDetected(err)) throw err; return fb(); }
  };

  const rowMap = new Map<string, CopilotAftersaleRow>(), closedSet = new Set<string>();
  let hydratedOnce = false, failedGuard: ReturnType<typeof verifyPageCompletenessForZeroRefund> | null = null;
  let merged: PageCompletenessSignals = { tableHeaderPresent: false, explicitEmptyStateVisible: false, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 0, truncatedByMaxPages: false };
  for (const batchIds of chunkList(cleanIds, 20)) {
    if (state.stopRequested) break;
    let res = await runBatch(batchIds), guard = verifyPageCompletenessForZeroRefund(res.rows.length, res.completeness);
    if (!guard.canCommit && !hydratedOnce && !res.completeness.blockingAlerts.length && !res.completeness.tableHeaderPresent && !res.completeness.explicitEmptyStateVisible) {
      hydratedOnce = true;
      if (await hydrateBackgroundPageOnce(tabId, "aftersale_list")) { res = await runBatch(batchIds); guard = verifyPageCompletenessForZeroRefund(res.rows.length, res.completeness); }
    }
    const skipSum = (merged.skippedClosedCount ?? 0) + (res.completeness.skippedClosedCount ?? 0), unrecSum = (merged.unrecognizedStatusCount ?? 0) + (res.completeness.unrecognizedStatusCount ?? 0);
    merged = {
      tableHeaderPresent: merged.tableHeaderPresent || res.completeness.tableHeaderPresent, explicitEmptyStateVisible: merged.explicitEmptyStateVisible || res.completeness.explicitEmptyStateVisible,
      blockingAlerts: [...new Set([...merged.blockingAlerts, ...res.completeness.blockingAlerts])], hasNextPageButton: merged.hasNextPageButton || res.completeness.hasNextPageButton,
      pagesScraped: (merged.pagesScraped ?? 0) + (res.completeness.pagesScraped ?? 1), truncatedByMaxPages: Boolean(merged.truncatedByMaxPages || res.completeness.truncatedByMaxPages),
      ...(skipSum > 0 ? { skippedClosedCount: skipSum } : {}), ...(unrecSum > 0 ? { unrecognizedStatusCount: unrecSum } : {}),
    };
    for (const r of res.rows) {
      const prev = rowMap.get(r.externalOrderId);
      if (!prev || (prev.refundStatus !== "refunded" && r.refundStatus === "refunded") || (resolveStage(prev) !== "confirmed" && resolveStage(r) === "confirmed")) rowMap.set(r.externalOrderId, r);
    }
    res.closedOrderIds.forEach((cid) => closedSet.add(cid));
    if (!guard.canCommit) { failedGuard = guard; break; }
  }

  const rows = [...rowMap.values()], closedOrderIds = [...closedSet].filter((id) => !rowMap.has(id)), completeGuard = failedGuard ?? verifyPageCompletenessForZeroRefund(rows.length, merged);
  if (completeGuard.canCommit && (rows.length > 0 || closedOrderIds.length > 0)) {
    const closedLookup = new Set(closedOrderIds);
    state.liveRefundedOrderIds = [...new Set([...state.liveRefundedOrderIds.filter((id) => !closedLookup.has(id)), ...rows.map((r) => r.externalOrderId)])];
    state.lastRefundCheckAt = Date.now(); await persistAutopilotState();
    if (rows.length) await flagMakingRefundAlerts(settings, rows, rows.length);
    if (opts?.syncToBackend) {
      const chunks = chunkList(closedOrderIds, 500);
      await callCloud(settings, "admin.commitDouyinCsv", { orderRows: [], refundRows: mapRefundRows(rows), ...(chunks[0]?.length ? { closedRefundExternalIds: chunks[0] } : {}), confirmZeroRefundsToday: rows.length === 0, doudianShopId: settings.doudianShopId }).catch((err) => appendLog("warn", "L0", `按需回写退单到后台失败：${errText(err)}`));
      await commitExtraClosedChunks(settings, chunks.slice(1), "按需回写撤单解冻失败：");
    }
  }
  return { rows, closedOrderIds, completeness: merged, completeGuard };
}

export function runAutoOrderSync(): Promise<{ ok: boolean; summary: string; shouldTriggerDispatch?: boolean }> {
  return withWorkflow("auto_order_sync", { phase: "sync_orders", taskText: "正在「在线寄件」单页执行差值对账与实时自愈…" }, async ({ settings, state }) => {
    const snap = await callCloud<CopilotStateDiffSnapshot>(settings, "admin.getCopilotStateSnapshot", { doudianShopId: settings.doudianShopId });
    await pruneResolvedStaleExceptions(snap);
    if (snap.addressTodos?.length) await syncAddressTodoExceptions(snap.addressTodos);
    if (state.stopRequested) return { ok: false, summary: "已由人工急停" };

    const tabId = await openCleanPage("online_post", undefined, { background: true });
    const isUnhydrated = (r: { rows: CopilotOrderRow[]; completeness: PageCompletenessSignals }) => r.rows.length === 0 && !r.completeness.tableHeaderPresent && !r.completeness.explicitEmptyStateVisible && r.completeness.blockingAlerts.length === 0;
    const pendingRes = await scrapeWithHydrateRetry(tabId, "online_post", () => sendTabCommandToId<{ rows: CopilotOrderRow[]; warnings: string[]; completeness: PageCompletenessSignals }>(tabId, { type: "P0_SCRAPE_ONLINE_POST_PENDING", payload: { maxPages: 3 } }), isUnhydrated);
    if (state.stopRequested) return { ok: false, summary: "已由人工急停" };
    if (pendingRes.completeness.blockingAlerts.length) {
      const alert = pendingRes.completeness.blockingAlerts[0]!;
      return pauseForBlockingAlert(alert, "online_post", { captchaId: "captcha:online_post", authTitle: "抖店登录已失效，单页对账已暂停", captchaTitle: "在线寄件单页对账遇安全校验", detail: `页面提示「${alert}」，请处理后再同步。`, authSummary: "抖店登录已失效", captchaSummary: "在线寄件遇安全校验已暂停" });
    }
    if (isUnhydrated(pendingRes)) { const msg = "在线寄件订单表尚未挂载，已跳过本轮差值对账（避免误判消失单）"; await appendLog("warn", "L0", msg); return { ok: false, summary: msg }; }
    await syncTruncationException("system:online_post_truncated", pendingRes.completeness.truncatedByMaxPages, "待寄件超过单页自动翻页上限，已跳过消失单推断", `待寄件已读 ${pendingRes.completeness.pagesScraped ?? 3} 页仍有后续页，已安全跳过消失单反查以防误判退单。`, "online_post");

    const rawDiff = computeStateDiffOrderSets(pendingRes.rows.map((r) => r.externalOrderId), snap.knownActiveExternalOrderIds);
    const vanishedIds = pendingRes.completeness.truncatedByMaxPages ? [] : rawDiff.vanishedOrderIds.filter((id) => /^\d{15,22}$/.test(id));
    const newSet = new Set(rawDiff.newOrderIds), newOrderRows = pendingRes.rows.filter((r) => newSet.has(r.externalOrderId));
    const refundRows: CopilotAftersaleRow[] = [], closedSet = new Set<string>();
    let shippedRecovered = 0, workerLeft = false;

    if (vanishedIds.length && !state.stopRequested) {
      await switchPostTab(tabId, "shipped");
      let shippedRes = await sendTabCommandToId<{ rows: ScrapedShippedRow[] }>(tabId, { type: "P0_SCRAPE_SHIPPED_WAYBILLS", payload: { maxPages: 1, orderIds: vanishedIds } }).catch(() => ({ rows: [] as ScrapedShippedRow[] }));
      if (!shippedRes.rows?.length && !state.stopRequested) shippedRes = await sendTabCommandToId<{ rows: ScrapedShippedRow[] }>(tabId, { type: "P0_SCRAPE_SHIPPED_WAYBILLS", payload: { maxPages: 2 } }).catch(() => ({ rows: [] as ScrapedShippedRow[] }));
      const synced = await syncLogisticsRows<{ pickupScheduledUpdated?: number }>(settings, shippedRes.rows), shippedSet = new Set(synced.rows.map((r) => r.externalOrderId));
      if (synced.rows.length) shippedRecovered = Number(synced.result?.pickupScheduledUpdated ?? 0) || shippedSet.size;
      await switchPostTab(tabId, "pending");

      const stillVanished = vanishedIds.filter((id) => !shippedSet.has(id));
      if (stillVanished.length && !state.stopRequested) {
        const afRes = await queryAftersalesForOrdersAndFlagMakingAlerts(settings, stillVanished, { syncToBackend: false });
        workerLeft = true;
        if (!afRes.completeGuard.canCommit) {
          await upsertException({ id: "system:aftersale_incomplete", kind: "system_error", severity: "critical", title: "消失单号退单核查未完整加载，已中止本轮退单写回", detail: afRes.completeGuard.blockReason ?? "请检查抖店售后页状态后再试。", targetPageKind: "aftersale_list" });
          return { ok: false, summary: afRes.completeGuard.blockReason ?? "售后页未就绪" };
        }
        refundRows.push(...afRes.rows); afRes.closedOrderIds.forEach((cid) => closedSet.add(cid));
      }
    }

    const activeRefIds = new Set(refundRows.map((r) => r.externalOrderId)), closedIds = [...closedSet].filter((id) => !activeRefIds.has(id));
    let createdCount = 0, autoDispatchedCount = 0, blockedRefundCount = 0;
    if ((newOrderRows.length || refundRows.length || closedIds.length) && !state.stopRequested) {
      const chunks = chunkList(closedIds, 500);
      const payload = {
        orderRows: newOrderRows.map((r) => ({
          externalOrderId: r.externalOrderId, ...(r.parentExternalOrderId ? { parentExternalOrderId: r.parentExternalOrderId } : {}),
          skuCode: r.skuCode, qty: r.qty, paidFen: r.paidFen, province: r.province, city: r.city, maskedName: r.maskedName, maskedPhone: r.maskedPhone,
          ...(r.promisedShipDeadlineAt ? { promisedShipDeadlineAt: r.promisedShipDeadlineAt } : {}),
          ...(r.doudianRiskTags?.length ? { doudianRiskTags: r.doudianRiskTags } : {}), ...(r.buyerNote ? { buyerNote: r.buyerNote } : {}), doudianShopId: settings.doudianShopId,
        })),
        ...(refundRows.length ? { refundRows: mapRefundRows(refundRows) } : {}), ...(chunks[0]?.length ? { closedRefundExternalIds: chunks[0] } : {}),
        confirmZeroRefundsToday: refundRows.length === 0, enableEarlyMakeRefundChoice: true, autoDispatchNow: true, doudianShopId: settings.doudianShopId,
      };
      const preview = await callCloud<any>(settings, "admin.previewDouyinCsv", payload);
      if (!preview.valid) await upsertException({ id: "system:order_preview_blocked", kind: "system_error", severity: "warn", title: "单页自动进单预检未通过（已拦截防错派）", detail: (preview.blockingErrors || []).slice(0, 3).join("；") || "订单缺少商家编码（建议在待寄件「表格配置」勾选商家编码）。", targetPageKind: "online_post" });
      else {
        const commit = await callCloud<any>(settings, "admin.commitDouyinCsv", payload);
        await commitExtraClosedChunks(settings, chunks.slice(1));
        await removeException("system:order_preview_blocked"); await removeException("system:aftersale_incomplete");
        createdCount = Number(commit.createdPackages ?? 0); autoDispatchedCount = Number(commit.autoDispatchedCount ?? 0); blockedRefundCount = Number(commit.cancelledPreMake ?? 0) + Number(commit.earlyRefundChoiceQueued ?? 0);
      }
    }

    let pickupSynced = 0, reshippedCount = 0, postTabId = tabId;
    const ensureBack = async () => (workerLeft ? ((postTabId = await openCleanPage("online_post", undefined, { background: true })), (workerLeft = false), postTabId) : postTabId);
    const needShipped = snap.pickupTrackingOrderIds.length > 0 || snap.urgentCancelShipments.length > 0 || (settings.enableZeroHumanAutoReship && settings.autopilotMode === "full_auto" && snap.autoReshipTasks.length > 0);
    if (needShipped && !state.stopRequested) {
      const opTab = await ensureBack();
      await switchPostTab(opTab, "shipped");
      if (snap.pickupTrackingOrderIds.length && !state.stopRequested) {
        const trackRes = await sendTabCommandToId<{ rows: ScrapedShippedRow[] }>(opTab, { type: "P0_SCRAPE_SHIPPED_WAYBILLS", payload: { maxPages: 2, orderIds: snap.pickupTrackingOrderIds.slice(0, 50) } }).catch(() => ({ rows: [] as ScrapedShippedRow[] }));
        pickupSynced = Number((await syncLogisticsRows<{ shippedUpdated: number }>(settings, trackRes.rows)).result?.shippedUpdated ?? 0);
      }
      for (const item of snap.urgentCancelShipments) {
        if (state.stopRequested || !item.externalOrderIds[0]) continue;
        const extId = item.externalOrderIds[0];
        const cRes = await sendTabCommandToId<{ cancelled: boolean; reason: string }>(opTab, { type: "P0_CANCEL_UNPICKED_WAYBILL", payload: { externalOrderId: extId, trackingNo: item.trackingNo } }).catch((err) => ({ cancelled: false, reason: errText(err) }));
        await appendLog(cRes.cancelled ? "ok" : "warn", "L0", `未揽退单自动取消 ${extId}：${cRes.reason}`);
        const outcome = cRes.cancelled ? "cancelled" : /已扫描揽收|已揽收|运输中|派送中|已签收/.test(cRes.reason) ? "already_picked_up" : null;
        if (outcome) {
          try { await callCloud(settings, "admin.confirmDouyinPickupCancelled", { packageId: item.packageId, trackingNo: item.trackingNo, outcome, reason: cRes.reason }); }
          catch (err) { if (await handleAuthErrorIfDetected(err)) throw err; await appendLog("warn", "L0", `回写未揽撤件结果失败 ${item.packageId}：${errText(err)}`); }
        }
      }
      if (settings.enableZeroHumanAutoReship && settings.autopilotMode === "full_auto") {
        for (const task of snap.autoReshipTasks) {
          if (state.stopRequested || !task.externalOrderIds[0]) continue;
          const extId = task.externalOrderIds[0];
          let afRes: Awaited<ReturnType<typeof queryAftersalesForOrdersAndFlagMakingAlerts>>;
          try { afRes = await queryAftersalesForOrdersAndFlagMakingAlerts(settings, [extId], { avoidTabId: opTab, syncToBackend: true }); }
          catch (err) { if (await handleAuthErrorIfDetected(err)) throw err; await appendLog("warn", "L0", `爽约换发前售后核验失败 ${task.doudianAddressAlias}（${extId}），Fail-Closed 跳过换发：${errText(err)}`); continue; }
          if (!afRes.completeGuard.canCommit) { await appendLog("warn", "L0", `爽约换发前售后扫描不完整 ${task.doudianAddressAlias}（${extId}），Fail-Closed 跳过换发：${afRes.completeGuard.blockReason ?? "页面未完整加载"}`); continue; }
          if (new Set([...state.liveRefundedOrderIds, ...afRes.rows.map((r) => r.externalOrderId)]).has(extId)) { await appendLog("warn", "L0", `⛔ 拦截爽约自动换发 ${task.doudianAddressAlias}：订单 ${extId} 已存在售后/退款记录`); continue; }
          type ReshipRes = { reshipped: boolean; waybillPending?: boolean; reason: string; newTrackingNo?: string; newCarrierCode?: string; courierName?: string; courierPhone?: string; stationPhone?: string };
          const rRes: ReshipRes = await sendTabCommandToId<ReshipRes>(opTab, {
            type: "P0_CANCEL_AND_RESHIP_ORDER",
            payload: { targetOrderIds: [extId], externalOrderId: extId, trackingNo: task.trackingNo, weaverNo: task.weaverNo, doudianAddressAlias: task.doudianAddressAlias, primaryCarrier: settings.primaryCarrier, fallbackCarrier: settings.fallbackCarrier, blockedCarriers: task.blockedCarriers, excludedCarriers: task.excludedCarriers, preferJdUrgentRelay: task.preferJdUrgentRelay, maxFreightFen: settings.maxFreightFen, knownRefundedOrderIds: state.liveRefundedOrderIds, armedByMode: "full_auto" },
          }).catch((err): ReshipRes => ({ reshipped: false, reason: errText(err) }));
          if (rRes.reshipped) {
            reshippedCount++;
            const hasReal = Boolean(rRes.newTrackingNo?.trim()), effective = hasReal ? rRes.newTrackingNo!.trim() : `PENDING_RESHIP_${extId.slice(-10)}`;
            const rec = await callCloud<{ carrierAutoBlocked?: string }>(settings, "admin.recordAutoReship", { packageId: task.packageId, failedCarrierCode: task.failedCarrierCode, newTrackingNo: effective, newCarrierCode: rRes.newCarrierCode, courierName: rRes.courierName, courierPhone: rRes.courierPhone, stationPhone: rRes.stationPhone });
            const blk = rec.carrierAutoBlocked ? `（已自动拉黑 ${rec.carrierAutoBlocked}）` : "";
            await appendLog("ok", "L0", hasReal ? `爽约自动换发成功 ${task.doudianAddressAlias}：${rRes.newCarrierCode ?? ""} ${effective}${blk}` : `爽约自动换发已提交（运单号延迟分配中，已登记占位 ${effective} 防下周期重复取消）${task.doudianAddressAlias}${blk}`);
          } else await appendLog("warn", "L0", `爽约自动换发未完成 ${task.doudianAddressAlias}：${rRes.reason}`);
        }
      }
      await switchPostTab(opTab, "pending");
    }

    if (settings.enableInternalFlagSync && snap.flagSyncTasks.length && !state.stopRequested) {
      const opTab = await ensureBack(), byColor = new Map<"yellow" | "red" | "green", Array<{ packageId: string; externalOrderIds: string[] }>>();
      for (const ft of snap.flagSyncTasks) if (ft.flagColor !== "none") (byColor.get(ft.flagColor) ?? byColor.set(ft.flagColor, []).get(ft.flagColor)!).push(ft);
      for (const [color, items] of byColor.entries()) {
        const batches: Array<typeof items> = []; let cur: typeof items = [], cnt = 0;
        for (const it of items) { if (cur.length && cnt + it.externalOrderIds.length > 20) { batches.push(cur); cur = []; cnt = 0; } cur.push(it); cnt += it.externalOrderIds.length; }
        if (cur.length) batches.push(cur);
        for (const batchItems of batches) {
          if (state.stopRequested) break;
          const batchIds = [...new Set(batchItems.flatMap((i) => i.externalOrderIds))];
          const fRes = await sendTabCommandToId<{ applied: boolean; count: number; matchedOrderIds?: string[] }>(opTab, { type: "P1_APPLY_INTERNAL_FLAGS", payload: { orderIds: batchIds, flagColor: color } }).catch(() => ({ applied: false, count: 0, matchedOrderIds: undefined }));
          if (!fRes.applied || fRes.count <= 0) continue;
          const matchedSet = Array.isArray(fRes.matchedOrderIds) ? new Set(fRes.matchedOrderIds) : null;
          const matched = matchedSet ? batchItems.filter((i) => i.externalOrderIds.length && i.externalOrderIds.every((id) => matchedSet.has(id))) : (fRes.count >= batchIds.length ? batchItems : []);
          if (matched.length) await callCloud(settings, "admin.recordSyncedDoudianFlags", { items: matched.map((i) => ({ packageId: i.packageId, flagColor: color })) }).catch(() => {});
        }
      }
    }

    const autoSyncedAddrs = snap.addressTodos?.some((t) => t.doudianAddrSyncState === "pending_sync") && !state.stopRequested ? await autoConfirmSyncedAddressTodos(settings, snap.addressTodos ?? []) : 0;
    const curDaily = await loadDailyProgress();
    const summary = [
      `单页待寄 ${pendingRes.rows.length} 单`, createdCount ? `新增 ${createdCount}（即派 ${autoDispatchedCount}）` : "",
      blockedRefundCount ? `退单拦截 ${blockedRefundCount}` : "", shippedRecovered ? `补运单 ${shippedRecovered}` : "",
      pickupSynced ? `实揽入毛线 ${pickupSynced}` : "", reshippedCount ? `爽约换发 ${reshippedCount}` : "",
      autoSyncedAddrs ? `新址自动标可用 ${autoSyncedAddrs}` : "", snap.readyDispatchGroups.length ? `就绪待发 ${snap.readyDispatchGroups.length} 组` : "",
      snap.deferredDispatchCount ? `顺延明早 ${snap.deferredDispatchCount} 包` : "",
    ].filter(Boolean).join(" · ");
    await saveDailyProgress({ ordersSyncedAt: Date.now(), ordersSyncedCount: curDaily.ordersSyncedCount + createdCount, refundsBlockedCount: curDaily.refundsBlockedCount + blockedRefundCount, ...(shippedRecovered ? { shippedAt: Date.now(), shippedWaybillCount: curDaily.shippedWaybillCount + shippedRecovered } : {}), ordersSummary: summary });
    await appendLog("ok", "L0", `单页差值对账完成：${summary}`);
    return { ok: true, summary, shouldTriggerDispatch: snap.readyDispatchGroups.length > 0 && settings.autopilotMode === "full_auto" };
  });
}

export function runAutoReconcile(includeBills = true): Promise<{ ok: boolean; summary: string }> {
  return withWorkflow("auto_reconcile", { phase: "reconciling", taskText: "正在静默同步包裹真实揽收、异常工单与两笔运费…", leaseMs: 120_000 }, async ({ settings, state }) => {
    const tabId = await openCleanPage("parcel_center", undefined, { background: true });
    const scraped = await sendTabCommandToId<{ rows: ScrapedShippedRow[]; completeness?: PageCompletenessSignals }>(tabId, { type: "P0_SCRAPE_PARCEL_CENTER_DOM", payload: { maxPages: 10, lookbackDays: 21 } });
    if (scraped.completeness?.blockingAlerts.length) {
      const alert = scraped.completeness.blockingAlerts[0]!;
      return pauseForBlockingAlert(alert, "parcel_center", { captchaId: "captcha:parcel_center", authTitle: "抖店登录已失效，包裹对账已暂停", captchaTitle: "包裹中心遇安全验证，早盘收尾已暂停", detail: `包裹中心提示「${alert}」，处理后再手动触发收尾。`, authSummary: `包裹中心遇异常已暂停：${alert}`, captchaSummary: `包裹中心遇异常已暂停：${alert}` });
    }
    await syncTruncationException("system:parcel_truncated", scraped.completeness?.truncatedByMaxPages, "包裹中心超过自动翻页上限（或翻页卡顿）", `已读取 ${scraped.completeness?.pagesScraped ?? 10} 页包裹，若单量过大请用底部包裹 .xlsx 补齐。`, "parcel_center");

    let parcelText = "包裹中心暂无记录";
    if (!state.stopRequested) {
      const synced = await syncLogisticsRows<{ shippedUpdated: number; signedUpdated: number }>(settings, scraped.rows);
      if (synced.rows.length && synced.result) {
        const anomalies = synced.rows.filter((r) => (r.anomalyTypes?.length ?? 0) > 0).map((r) => ({ externalOrderId: r.externalOrderId, trackingNo: r.trackingNo, carrierCode: r.carrierCode, anomalyTypes: r.anomalyTypes!, anomalyDesc: r.anomalyDesc }));
        let totalTickets = 0;
        for (const batch of chunkList(anomalies, 100)) { if (state.stopRequested) break; totalTickets += Number((await callCloud<{ ticketsCreated: number }>(settings, "admin.reportDoudianAnomalies", { items: batch })).ticketsCreated ?? 0); }
        parcelText = `同步 ${synced.rows.length} 包（实揽 ${synced.result.shippedUpdated}、签收 ${synced.result.signedUpdated}，${anomalies.length ? `异常 ${anomalies.length} 单（新建工单 ${totalTickets}）` : "0 异常"}）`;
        await saveDailyProgress({ parcelsAt: Date.now(), parcelsSummary: parcelText }); await appendLog("ok", "L0", `自动包裹收尾：${parcelText}`);
      }
    }

    let billText = "";
    if (includeBills && !state.stopRequested) {
      const billTabId = await openCleanPage("shipping_bill", undefined, { background: true });
      const billScraped = await sendTabCommandToId<{ rows: ScrapedBillDomRow[]; completeness?: PageCompletenessSignals }>(billTabId, { type: "P0_SCRAPE_SHIPPING_BILLS_DOM", payload: { maxPages: 10, lookbackDays: 21 } });
      if (billScraped.completeness?.blockingAlerts.length) {
        const alert = billScraped.completeness.blockingAlerts[0]!;
        await pauseForBlockingAlert(alert, "shipping_bill", { captchaId: "system:bill_blocked", authTitle: "运费账单页登录失效，已中止账单回填", captchaTitle: "运费账单页遇安全校验，已中止账单回填", detail: `账单页提示「${alert}」，请处理后再同步账单。` });
        return { ok: false, summary: `${parcelText}；账单页遇校验已中止` };
      }
      await syncTruncationException("system:bill_truncated", billScraped.completeness?.truncatedByMaxPages, "运费账单超过翻页上限或翻页未生效", `已读 ${billScraped.completeness?.pagesScraped ?? 10} 页，为防止两笔运费漏拼，请改用底部账单 .xlsx 上传。`, "shipping_bill");
      const perLine = extractPerLineScrapedBills(billScraped.rows);
      if (perLine.errors.length) {
        await upsertException({ id: "system:bill_aggregate_error", kind: "system_error", severity: "warn", title: "运费账单存在异常行（已拦停回填）", detail: perLine.errors.slice(0, 3).join("；"), targetPageKind: "shipping_bill" });
        await appendLog("warn", "L0", `账单回填拦停：${perLine.errors[0]}`);
      } else if (perLine.bills.length) {
        await removeException("system:bill_aggregate_error");
        const bRes = await callCloud<{ updatedCount: number }>(settings, "admin.reconcileDouyinShippingBills", { bills: perLine.bills.map((b) => ({ trackingNo: b.trackingNo, totalCostFen: b.totalCostFen, billKey: b.billKey })) });
        const yuan = (perLine.bills.reduce((s, b) => s + b.totalCostFen, 0) / 100).toFixed(2);
        billText = `；运费对账 ${perLine.bills.length} 笔（¥${yuan}，命中 ${bRes.updatedCount}）`;
        await saveDailyProgress({ billsAt: Date.now(), billsSummary: `对账 ${perLine.bills.length} 笔（¥${yuan}）` });
        await appendLog("ok", "L0", `自动账单对账完成：${perLine.bills.length} 笔 ¥${yuan}`);
      }
    }
    if (!state.stopRequested) await saveDailyProgress({ reconcileDateKey: getCstDateKey() });
    return { ok: true, summary: parcelText + billText };
  });
}

export function runAutoAudit(): Promise<{ ok: boolean; violations: number }> {
  return withWorkflow("auto_audit", { phase: "auditing", taskText: "正在静默巡检在架库存防超卖与店铺防呆开关…" }, async ({ settings, state }) => {
    let violations = 0;
    const { tabId: goodsTabId } = await ensureDoudianPage("goods_list", 4200, undefined, { background: true });
    const [plan, shelf] = await Promise.all([
      callCloud<Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number }>>(settings, "admin.liveSafeStockPlan", { horizonDays: 7, doudianShopId: settings.doudianShopId }),
      sendTabCommandToId<{ rows: ScrapedGoodsStockRow[] }>(goodsTabId, { type: "P1_SCRAPE_GOODS_STOCK", payload: { maxPages: 10 } }).catch(() => ({ rows: [] as ScrapedGoodsStockRow[] })),
    ]);
    for (const d of diffStockWaterlines(plan, shelf.rows)) {
      const id = `oversell:${d.skuCode}`;
      if (d.oversellRisk) {
        let capped = false;
        if (settings.enableAutoStockCap && settings.autopilotMode === "full_auto" && !state.stopRequested) {
          const capRes = await sendTabCommandToId<{ capped: boolean; reason: string }>(goodsTabId, { type: "P1_CAP_GOODS_STOCK_DOWNWARD", payload: { skuCode: d.skuCode, targetSafeStock: d.safeStock } }).catch((err) => ({ capped: false, reason: errText(err) }));
          capped = capRes.capped; await appendLog(capped ? "ok" : "warn", "L0", `单向库存削顶刹车 ${d.skuCode}：${capRes.reason}`);
        }
        if (capped) await removeException(id);
        else { violations++; await upsertException({ id, kind: "oversell_risk", severity: "critical", title: `超卖风险：${d.skuCode} 在架 ${d.shelfStock} 件 > 安全上限 ${d.safeStock} 件`, detail: `现货 ${d.readyStock} + 7日产能 ${d.craftCapacity} = ${d.safeStock} 件，请及时调低抖店在架库存。`, targetPageKind: "goods_list" }); }
      } else if (d.shelfStock !== null) await removeException(id);
    }
    if (!state.stopRequested) {
      const { tabId: addrTabId } = await ensureDoudianPage("address_list", 4200, undefined, { background: true });
      const addrSnap = await sendTabCommandToId<ShopSwitchSnapshot>(addrTabId, { type: "P1_AUDIT_SHOP_SWITCHES" });
      let postSnap: Partial<ShopSwitchSnapshot> = {};
      if (!state.stopRequested) {
        const { tabId: postTabId } = await ensureDoudianPage("online_post", 4200, undefined, { background: true });
        postSnap = await sendTabCommandToId<ShopSwitchSnapshot>(postTabId, { type: "P1_AUDIT_SHOP_SWITCHES" }).catch(() => ({}));
        if (settings.enableAutoGuardFix && settings.autopilotMode === "full_auto" && (postSnap.autoMergeEnabled === true || postSnap.autoShipEnabled === false)) {
          const fix = await sendTabCommandToId<{ fixed: string[] }>(postTabId, { type: "P1_AUTO_FIX_SHOP_SWITCHES" }).catch(() => ({ fixed: [] as string[] }));
          if (fix.fixed.length) { await appendLog("ok", "L0", `已自动校准防呆开关：${fix.fixed.join("、")}`); postSnap = await sendTabCommandToId<ShopSwitchSnapshot>(postTabId, { type: "P1_AUDIT_SHOP_SWITCHES" }).catch(() => postSnap); }
        }
      }
      const merged: ShopSwitchSnapshot = {
        autoMergeVisible: Boolean(postSnap.autoMergeVisible ?? addrSnap.autoMergeVisible), autoMergeEnabled: postSnap.autoMergeVisible ? (postSnap.autoMergeEnabled ?? null) : addrSnap.autoMergeEnabled,
        shipOriginText: addrSnap.shipOriginText || postSnap.shipOriginText || "",
        autoShipVisible: Boolean(postSnap.autoShipVisible ?? addrSnap.autoShipVisible), autoShipEnabled: postSnap.autoShipVisible ? (postSnap.autoShipEnabled ?? null) : addrSnap.autoShipEnabled,
        defaultReturnAddressText: addrSnap.defaultReturnAddressText || postSnap.defaultReturnAddressText || "",
      };
      for (const it of evaluateShopSafetySwitches(merged).items) {
        const id = `switch:${it.id}`;
        if (it.status === "violation") { violations++; await upsertException({ id, kind: "switch_violation", severity: "critical", title: `店铺防呆开关违规：${it.label}`, detail: it.detail, targetPageKind: it.id === "default_return" || it.id === "ship_origin" ? "address_list" : "online_post" }); }
        else if (it.status === "ok") await removeException(id);
      }
    }
    await saveDailyProgress({ lastAuditAt: Date.now() });
    await appendLog(violations > 0 ? "warn" : "ok", "L0", `自动防呆体检完成：发现 ${violations} 项风险`);
    return { ok: true, violations };
  });
}

export async function runFullSyncAndAudit(): Promise<{ ok: boolean; summary: string; violations: number }> {
  const [o, r, a] = [await runAutoOrderSync(), await runAutoReconcile(true), await runAutoAudit()];
  return { ok: o.ok && r.ok && a.ok, summary: [o.summary, r.summary, a.violations === 0 ? "开关与库存全安全" : `检出 ${a.violations} 项风险`].filter(Boolean).join(" ｜ "), violations: a.violations };
}
