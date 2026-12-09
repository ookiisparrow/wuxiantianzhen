import { verifyPageCompletenessForZeroRefund } from "../../core/autonomy.ts";
import {
  computeStateDiffOrderSets, deduplicateScrapedLogistics, diffStockWaterlines,
  evaluateShopSafetySwitches, extractPerLineScrapedBills, getCstDateKey,
} from "../../core/extractors.ts";
import type {
  CopilotSettings, CopilotStateDiffSnapshot, DoudianAddressTodoItem, OrderFulfillmentCard, PageCompletenessSignals,
  ScrapedAddressRow, ScrapedAftersaleDomRow, ScrapedBillDomRow, ScrapedGoodsStockRow, ScrapedOrderDomRow,
  ScrapedShippedRow, ShopSwitchSnapshot,
} from "../../core/types.ts";
import {
  appendLog, callCloud, ensureDoudianPage, ensureHydrated, getLiveState, handleAuthErrorIfDetected,
  hydrateBackgroundOnlinePostOnce, hydrateBackgroundPageOnce, loadDailyProgress, openCleanPage, pauseForBlockingAlert,
  persistAutopilotState, removeException, saveDailyProgress, sendTabCommandToId,
  syncTruncationException, upsertException, withWorkflow,
} from "../runtime.ts";

const ANOMALY_REPORT_BATCH_SIZE = 100;
const AFTERSALE_QUERY_BATCH_SIZE = 20;
const CLOSED_REFUND_COMMIT_BATCH_SIZE = 500;
const FLAG_SYNC_BATCH_SIZE = 20;

export type CopilotAftersaleRow = ScrapedAftersaleDomRow & { stage?: "pending_review" | "confirmed" };
type CopilotOrderRow = ScrapedOrderDomRow & { parentExternalOrderId?: string };

const CONFIRMED_STAGE_STATUS_RE =
  /(待平台处理|待平台介入|平台介入中|客服介入中|仲裁中|待买家退货|待买家寄回|等待买家退货|退货中|待退货|待收货|待商家收货|等待商家收货|换货中|补发中|退款中)/;

function resolveAftersaleStage(row: CopilotAftersaleRow): "pending_review" | "confirmed" {
  if (row.stage === "pending_review" || row.stage === "confirmed") return row.stage;
  if (row.refundStatus === "refunded") return "confirmed";
  if (CONFIRMED_STAGE_STATUS_RE.test(String(row.rawStatusText ?? ""))) return "confirmed";
  return "pending_review";
}

function chunkList<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function syncAddressTodoExceptions(todos: readonly DoudianAddressTodoItem[]): Promise<void> {
  await ensureHydrated();
  const state = getLiveState();
  const activeIds = new Set(todos.map((t) => `addr_todo:${t.userId}`));
  state.exceptions = state.exceptions.filter((e) => e.kind !== "addr_onboarding" || activeIds.has(e.id) || e.id.startsWith("addr_blocked:"));
  for (const t of todos) {
    const isDirty = t.doudianAddrSyncState === "dirty_addr_changed";
    await upsertException({
      id: `addr_todo:${t.userId}`, kind: "addr_onboarding", severity: isDirty ? "critical" : "warn",
      title: `${isDirty ? "织女改址须重录" : "新织女待录址"}：${t.doudianAddressAlias}`,
      detail: `${t.smartFillLine}（点一键填表后只需输织女短信码点保存，插件会自动识别并标可用）`,
      userId: t.userId, weaverNo: t.weaverNo, targetPageKind: "address_list", addressTodo: t,
    }, false);
  }
  await persistAutopilotState();
}

/**
 * Zero-click post-SMS address sync: when pending `addressTodos` exist, checks Doudian `address_list`
 * and automatically marks any newly saved unique non-remote weaver address as `synced` in the cloud.
 */
export async function autoConfirmSyncedAddressTodos(
  settings: CopilotSettings,
  todos: readonly DoudianAddressTodoItem[],
  opts?: { avoidTabId?: number },
): Promise<number> {
  const pending = todos.filter((t) => t.doudianAddrSyncState === "pending_sync" && Boolean(t.weaverNo));
  if (pending.length === 0) return 0;
  let confirmed = 0;
  try {
    const { tabId } = await ensureDoudianPage("address_list", 4200, undefined, { background: true, avoidTabId: opts?.avoidTabId });
    for (const todo of pending.slice(0, 8)) {
      const targetNo = todo.weaverNo.trim().toUpperCase();
      const res = await sendTabCommandToId<{ rows: ScrapedAddressRow[] }>(tabId, {
        type: "P1_SCRAPE_ADDRESS_BOOK",
        payload: { targetWeaverNo: targetNo, maxPages: 2 },
      }).catch(() => ({ rows: [] as ScrapedAddressRow[] }));
      const matches = (res.rows ?? []).filter((r) => (r.weaverNo ?? "").toUpperCase() === targetNo);
      if (matches.length === 1 && !matches[0]!.isRemoteNoRecord) {
        await callCloud(settings, "admin.syncWeaverDoudianAddress", {
          userId: todo.userId,
          state: "synced",
          doudianShopId: settings.doudianShopId,
        });
        await removeException(`addr_todo:${todo.userId}`);
        await removeException(`addr_blocked:${todo.userId}`);
        await appendLog("ok", "L0", `检测到新址已保存，自动标可用：${todo.doudianAddressAlias}`);
        confirmed++;
      }
    }
  } catch { }
  return confirmed;
}

async function pruneResolvedStaleExceptions(snap: CopilotStateDiffSnapshot): Promise<void> {
  await ensureHydrated();
  const state = getLiveState();
  const activeWeavers = new Set(snap.readyDispatchGroups.map((g) => g.weaverId));
  const activeOrders = new Set([
    ...snap.knownActiveExternalOrderIds,
    ...snap.readyDispatchGroups.flatMap((g) => g.packages.flatMap((p) => p.externalOrderIds)),
  ]);
  const prevLen = state.exceptions.length;
  state.exceptions = state.exceptions.filter((e) => {
    if (e.kind === "freight_over_limit" || (e.kind === "dispatch_blocked" && e.id.startsWith("dispatch_blocked:"))) {
      return !e.weaverId || activeWeavers.has(e.weaverId);
    }
    if (e.id.startsWith("order_risk:") || e.kind === "refund_blocked") {
      return !e.externalOrderId || activeOrders.has(e.externalOrderId);
    }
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
      if (card.found && card.isMakingOrPast) {
        const evidenceCopy = [
          `订单号：${card.externalOrderId}`, `包裹号：${card.packageId ?? "-"}`, `状态：${card.packageStatus ?? "-"}`, `织女短码：${card.weaverNo ?? "-"}`,
          card.startedMakingAt ? `开工时间：${new Date(card.startedMakingAt).toLocaleString("zh-CN")}` : "",
          card.bagQrCode ? `唯一袋码：${card.bagQrCode}` : "",
          card.trackingNo ? `运单号：${card.trackingNo}` : "",
        ].filter(Boolean).join(" | ");
        await upsertException({
          id: `making_refund:${card.externalOrderId}`, kind: "making_refund_alert", severity: "critical",
          title: `高危退单拦截：订单 ${card.externalOrderId} 已开工/已发出`,
          detail: `织女短码 ${card.weaverNo ?? "-"}（${card.skuSummary ?? "定制款"}）已进入 ${card.packageStatus ?? "制作/发货"} 阶段，切勿直接批准该笔退款！`,
          externalOrderId: card.externalOrderId, weaverNo: card.weaverNo, evidenceCopy, targetPageKind: "aftersale_list",
        });
      }
    } catch (err) {
      if (await handleAuthErrorIfDetected(err)) throw err;
    }
  }
}

export async function refreshLiveRefundsAndFlagMakingAlerts(
  settings: CopilotSettings,
  opts?: { avoidTabId?: number },
): Promise<{
  rows: CopilotAftersaleRow[];
  closedOrderIds: string[];
  completeness: PageCompletenessSignals;
  completeGuard: ReturnType<typeof verifyPageCompletenessForZeroRefund>;
}> {
  await ensureHydrated();
  const state = getLiveState();
  const tabId = await openCleanPage("aftersale_list", undefined, { background: true, avoidTabId: opts?.avoidTabId });
  const res = await sendTabCommandToId<{ rows: CopilotAftersaleRow[]; closedOrderIds?: string[]; completeness: PageCompletenessSignals }>(tabId, {
    type: "P0_SCRAPE_AFTERSALES_DOM", payload: { maxPages: 15, lookbackDays: 21 },
  });

  const rows: CopilotAftersaleRow[] = (res.rows ?? []).map((r) => ({ ...r, stage: resolveAftersaleStage(r) }));
  const activeSet = new Set(rows.map((r) => r.externalOrderId));
  const closedOrderIds = [...new Set((res.closedOrderIds ?? []).map((s) => s.trim()).filter((id) => id && !activeSet.has(id)))];

  const completeGuard = verifyPageCompletenessForZeroRefund(rows.length, res.completeness);
  if (completeGuard.canCommit) {
    state.liveRefundedOrderIds = [...activeSet];
    state.lastRefundCheckAt = Date.now();
    await persistAutopilotState();
  }

  await flagMakingRefundAlerts(settings, rows, 50);
  return { rows, closedOrderIds, completeness: res.completeness, completeGuard };
}

/** Fast targeted aftersale lookup for specific order IDs (chunked <= 20 per Doudian search box cap). */
export async function queryAftersalesForOrdersAndFlagMakingAlerts(
  settings: CopilotSettings,
  orderIds: readonly string[],
  opts?: { avoidTabId?: number; syncToBackend?: boolean },
): Promise<{
  rows: CopilotAftersaleRow[];
  closedOrderIds: string[];
  completeness: PageCompletenessSignals;
  completeGuard: ReturnType<typeof verifyPageCompletenessForZeroRefund>;
}> {
  await ensureHydrated();
  const cleanIds = [...new Set(orderIds.map((s) => s.trim()).filter(Boolean))];
  if (cleanIds.length === 0) {
    const emptySignals: PageCompletenessSignals = {
      tableHeaderPresent: true, explicitEmptyStateVisible: true, blockingAlerts: [], hasNextPageButton: false, pagesScraped: 0,
    };
    return { rows: [], closedOrderIds: [], completeness: emptySignals, completeGuard: { canCommit: true, confirmZeroRefundsToday: true } };
  }

  const state = getLiveState();
  const tabId = await openCleanPage("aftersale_list", undefined, { background: true, avoidTabId: opts?.avoidTabId });

  const runBatchQuery = async (batchIds: string[]): Promise<{
    rows: CopilotAftersaleRow[];
    closedOrderIds: string[];
    completeness: PageCompletenessSignals;
  }> => {
    const batchIdSet = new Set(batchIds);
    const filterRows = (rawRows: readonly CopilotAftersaleRow[] | undefined) =>
      (rawRows ?? [])
        .filter((r) => batchIdSet.has(r.externalOrderId))
        .map((r) => ({ ...r, stage: resolveAftersaleStage(r) }));
    const filterClosed = (rawClosed: readonly string[] | undefined, activeRows: readonly CopilotAftersaleRow[]) => {
      const activeSet = new Set(activeRows.map((r) => r.externalOrderId));
      return [...new Set((rawClosed ?? []).map((s) => s.trim()).filter((id) => batchIdSet.has(id) && !activeSet.has(id)))];
    };
    try {
      const qRes = await sendTabCommandToId<{
        rows?: CopilotAftersaleRow[];
        closedOrderIds?: string[];
        queried?: boolean;
        completeness?: PageCompletenessSignals;
      }>(tabId, {
        type: "P0_QUERY_AFTERSALES_BY_ORDERS",
        payload: { orderIds: batchIds },
      });
      if (qRes && qRes.queried && qRes.completeness) {
        const matched = filterRows(qRes.rows);
        return { rows: matched, closedOrderIds: filterClosed(qRes.closedOrderIds, matched), completeness: qRes.completeness };
      }
      const fb = await sendTabCommandToId<{ rows: CopilotAftersaleRow[]; closedOrderIds?: string[]; completeness: PageCompletenessSignals }>(tabId, {
        type: "P0_SCRAPE_AFTERSALES_DOM", payload: { maxPages: 2, lookbackDays: 21 },
      });
      const matched = filterRows(fb.rows);
      return { rows: matched, closedOrderIds: filterClosed(fb.closedOrderIds, matched), completeness: fb.completeness };
    } catch (err) {
      if (await handleAuthErrorIfDetected(err)) throw err;
      const fb = await sendTabCommandToId<{ rows: CopilotAftersaleRow[]; closedOrderIds?: string[]; completeness: PageCompletenessSignals }>(tabId, {
        type: "P0_SCRAPE_AFTERSALES_DOM", payload: { maxPages: 2, lookbackDays: 21 },
      });
      const matched = filterRows(fb.rows);
      return { rows: matched, closedOrderIds: filterClosed(fb.closedOrderIds, matched), completeness: fb.completeness };
    }
  };

  const batches = chunkList(cleanIds, AFTERSALE_QUERY_BATCH_SIZE);
  const rowByOrderId = new Map<string, CopilotAftersaleRow>();
  const closedSet = new Set<string>();
  let hydratedOnce = false;
  let mergedCompleteness: PageCompletenessSignals = {
    tableHeaderPresent: false,
    explicitEmptyStateVisible: false,
    blockingAlerts: [],
    hasNextPageButton: false,
    pagesScraped: 0,
    truncatedByMaxPages: false,
  };
  let failedGuard: ReturnType<typeof verifyPageCompletenessForZeroRefund> | null = null;

  for (const batchIds of batches) {
    if (state.stopRequested) break;
    let batchRes = await runBatchQuery(batchIds);
    let batchGuard = verifyPageCompletenessForZeroRefund(batchRes.rows.length, batchRes.completeness);
    if (
      !batchGuard.canCommit &&
      !hydratedOnce &&
      batchRes.completeness.blockingAlerts.length === 0 &&
      !batchRes.completeness.tableHeaderPresent &&
      !batchRes.completeness.explicitEmptyStateVisible
    ) {
      hydratedOnce = true;
      if (await hydrateBackgroundPageOnce(tabId, "aftersale_list")) {
        batchRes = await runBatchQuery(batchIds);
        batchGuard = verifyPageCompletenessForZeroRefund(batchRes.rows.length, batchRes.completeness);
      }
    }

    mergedCompleteness = {
      tableHeaderPresent: mergedCompleteness.tableHeaderPresent || batchRes.completeness.tableHeaderPresent,
      explicitEmptyStateVisible: mergedCompleteness.explicitEmptyStateVisible || batchRes.completeness.explicitEmptyStateVisible,
      blockingAlerts: [...new Set([...mergedCompleteness.blockingAlerts, ...batchRes.completeness.blockingAlerts])],
      hasNextPageButton: mergedCompleteness.hasNextPageButton || batchRes.completeness.hasNextPageButton,
      pagesScraped: (mergedCompleteness.pagesScraped ?? 0) + (batchRes.completeness.pagesScraped ?? 1),
      truncatedByMaxPages: Boolean(mergedCompleteness.truncatedByMaxPages || batchRes.completeness.truncatedByMaxPages),
      ...((mergedCompleteness.skippedClosedCount ?? 0) + (batchRes.completeness.skippedClosedCount ?? 0) > 0
        ? { skippedClosedCount: (mergedCompleteness.skippedClosedCount ?? 0) + (batchRes.completeness.skippedClosedCount ?? 0) }
        : {}),
      ...((mergedCompleteness.unrecognizedStatusCount ?? 0) + (batchRes.completeness.unrecognizedStatusCount ?? 0) > 0
        ? { unrecognizedStatusCount: (mergedCompleteness.unrecognizedStatusCount ?? 0) + (batchRes.completeness.unrecognizedStatusCount ?? 0) }
        : {}),
    };

    for (const r of batchRes.rows) {
      const prev = rowByOrderId.get(r.externalOrderId);
      if (
        !prev ||
        (prev.refundStatus !== "refunded" && r.refundStatus === "refunded") ||
        (resolveAftersaleStage(prev) !== "confirmed" && resolveAftersaleStage(r) === "confirmed")
      ) {
        rowByOrderId.set(r.externalOrderId, r);
      }
    }
    for (const cid of batchRes.closedOrderIds) closedSet.add(cid);

    if (!batchGuard.canCommit) {
      failedGuard = batchGuard;
      break;
    }
  }

  const rows = [...rowByOrderId.values()];
  const closedOrderIds = [...closedSet].filter((id) => !rowByOrderId.has(id));
  const completeGuard = failedGuard ?? verifyPageCompletenessForZeroRefund(rows.length, mergedCompleteness);

  if (completeGuard.canCommit && (rows.length > 0 || closedOrderIds.length > 0)) {
    const closedLookup = new Set(closedOrderIds);
    state.liveRefundedOrderIds = [
      ...new Set([
        ...state.liveRefundedOrderIds.filter((id) => !closedLookup.has(id)),
        ...rows.map((r) => r.externalOrderId),
      ]),
    ];
    state.lastRefundCheckAt = Date.now();
    await persistAutopilotState();
    if (rows.length > 0) await flagMakingRefundAlerts(settings, rows, rows.length);
    if (opts?.syncToBackend) {
      const closedChunks = chunkList(closedOrderIds, CLOSED_REFUND_COMMIT_BATCH_SIZE);
      const firstClosedChunk = closedChunks[0] ?? [];
      await callCloud(settings, "admin.commitDouyinCsv", {
        orderRows: [],
        refundRows: rows.map((r) => ({
          externalOrderId: r.externalOrderId,
          refundStatus: r.refundStatus,
          stage: resolveAftersaleStage(r),
          reason: r.reason || r.rawStatusText,
        })),
        ...(firstClosedChunk.length > 0 ? { closedRefundExternalIds: firstClosedChunk } : {}),
        confirmZeroRefundsToday: rows.length === 0,
        doudianShopId: settings.doudianShopId,
      }).catch((err) => appendLog("warn", "L0", `按需回写退单到后台失败：${err instanceof Error ? err.message : String(err)}`));
      for (const extraChunk of closedChunks.slice(1)) {
        await callCloud(settings, "admin.commitDouyinCsv", {
          orderRows: [],
          refundRows: [],
          closedRefundExternalIds: extraChunk,
          confirmZeroRefundsToday: true,
          doudianShopId: settings.doudianShopId,
        }).catch((err) => appendLog("warn", "L0", `按需回写撤单解冻失败：${err instanceof Error ? err.message : String(err)}`));
      }
    }
  }
  return { rows, closedOrderIds, completeness: mergedCompleteness, completeGuard };
}

/**
 * Single-page `online-post` 3-minute state-diff reconciler (v0.4.0):
 * Parks on `online-post` to ingest new orders immediately (triggering 2h region-protected dispatch),
 * detect vanished orders without 15-page aftersale scraping, sync courier phones & real pickups,
 * cancel unpicked refunded waybills, auto-reship no-shows, and sync pure internal 4-color flags.
 */
export function runAutoOrderSync(): Promise<{ ok: boolean; summary: string; shouldTriggerDispatch?: boolean }> {
  return withWorkflow("auto_order_sync", { phase: "sync_orders", taskText: "正在「在线寄件」单页执行差值对账与实时自愈…" }, async ({ settings, state }) => {
    // 1. Fetch desired-state snapshot from cloud (tiny JSON) & prune already-resolved stale inbox cards
    const snap = await callCloud<CopilotStateDiffSnapshot>(settings, "admin.getCopilotStateSnapshot", { doudianShopId: settings.doudianShopId });
    await pruneResolvedStaleExceptions(snap);
    if (snap.addressTodos?.length) await syncAddressTodoExceptions(snap.addressTodos);
    if (state.stopRequested) return { ok: false, summary: "已由人工急停" };

    // 2. Stay parked on `online_post` -> scrape `待寄件` (无售后或售后关闭) in one pass
    const tabId = await openCleanPage("online_post", undefined, { background: true });
    let pendingRes = await sendTabCommandToId<{ rows: CopilotOrderRow[]; warnings: string[]; completeness: PageCompletenessSignals }>(tabId, {
      type: "P0_SCRAPE_ONLINE_POST_PENDING", payload: { maxPages: 3 },
    });
    // Doudian's Garfish micro-frontend defers mounting the `online-post` table when created in a hidden tab.
    // If the table header didn't mount AND no explicit empty state is shown, hydrate once and re-scrape; fail closed if still unmounted.
    const isUnhydratedOnlinePost = (r: typeof pendingRes) =>
      r.rows.length === 0 && !r.completeness.tableHeaderPresent && !r.completeness.explicitEmptyStateVisible && r.completeness.blockingAlerts.length === 0;
    if (isUnhydratedOnlinePost(pendingRes) && !state.stopRequested) {
      const hydrated = await hydrateBackgroundOnlinePostOnce(tabId);
      if (hydrated && !state.stopRequested) {
        pendingRes = await sendTabCommandToId<{ rows: CopilotOrderRow[]; warnings: string[]; completeness: PageCompletenessSignals }>(tabId, {
          type: "P0_SCRAPE_ONLINE_POST_PENDING", payload: { maxPages: 3 },
        });
      }
    }
    if (state.stopRequested) return { ok: false, summary: "已由人工急停" };
    if (pendingRes.completeness.blockingAlerts.length > 0) {
      const alert = pendingRes.completeness.blockingAlerts[0]!;
      return pauseForBlockingAlert(alert, "online_post", {
        captchaId: "captcha:online_post", authTitle: "抖店登录已失效，单页对账已暂停", captchaTitle: "在线寄件单页对账遇安全校验",
        detail: `页面提示「${alert}」，请处理后再同步。`, authSummary: "抖店登录已失效", captchaSummary: "在线寄件遇安全校验已暂停",
      });
    }
    if (isUnhydratedOnlinePost(pendingRes)) {
      const msg = "在线寄件订单表尚未挂载，已跳过本轮差值对账（避免误判消失单）";
      await appendLog("warn", "L0", msg);
      return { ok: false, summary: msg };
    }

    await syncTruncationException(
      "system:online_post_truncated",
      pendingRes.completeness.truncatedByMaxPages,
      "待寄件超过单页自动翻页上限，已跳过消失单推断",
      `待寄件已读 ${pendingRes.completeness.pagesScraped ?? 3} 页仍有后续页，已安全跳过消失单反查以防误判退单。`,
      "online_post",
    );

    const rawDiff = computeStateDiffOrderSets(
      pendingRes.rows.map((r) => r.externalOrderId),
      snap.knownActiveExternalOrderIds,
    );
    const newOrderIds = rawDiff.newOrderIds;
    const isDoudianNumericOrderId = (id: string): boolean => /^\d{15,22}$/.test(id);
    const vanishedOrderIds = pendingRes.completeness.truncatedByMaxPages
      ? []
      : rawDiff.vanishedOrderIds.filter(isDoudianNumericOrderId);
    const newOrderSet = new Set(newOrderIds);
    const newOrderRows = pendingRes.rows.filter((r) => newOrderSet.has(r.externalOrderId));

    const refundRows: CopilotAftersaleRow[] = [];
    const closedRefundExternalIdSet = new Set<string>();
    let shippedRecovered = 0;
    let workerLeftOnlinePost = false;
    if (vanishedOrderIds.length > 0 && !state.stopRequested) {
      await sendTabCommandToId(tabId, { type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "shipped" } }).catch(() => {});
      let shippedRes = await sendTabCommandToId<{ rows: ScrapedShippedRow[] }>(tabId, {
        type: "P0_SCRAPE_SHIPPED_WAYBILLS", payload: { maxPages: 1, orderIds: vanishedOrderIds },
      }).catch(() => ({ rows: [] as ScrapedShippedRow[] }));
      if ((shippedRes.rows?.length ?? 0) === 0 && !state.stopRequested) {
        shippedRes = await sendTabCommandToId<{ rows: ScrapedShippedRow[] }>(tabId, {
          type: "P0_SCRAPE_SHIPPED_WAYBILLS", payload: { maxPages: 2 },
        }).catch(() => ({ rows: [] as ScrapedShippedRow[] }));
      }
      const deduped = deduplicateScrapedLogistics(shippedRes.rows ?? []);
      const shippedIdSet = new Set<string>();
      if (deduped.rows.length > 0) {
        const importRes = await callCloud<{ pickupScheduledUpdated?: number }>(settings, "admin.importDouyinLogistics", { rows: deduped.rows });
        for (const r of deduped.rows) shippedIdSet.add(r.externalOrderId);
        shippedRecovered = Number(importRes?.pickupScheduledUpdated ?? 0) || shippedIdSet.size;
      }
      await sendTabCommandToId(tabId, { type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "pending" } }).catch(() => {});

      const stillVanished = vanishedOrderIds.filter((id) => !shippedIdSet.has(id));
      if (stillVanished.length > 0 && !state.stopRequested) {
        // Reuse the single background worker tab instead of passing avoidTabId (prevents leaking extra tabs!)
        const afRes = await queryAftersalesForOrdersAndFlagMakingAlerts(settings, stillVanished, { syncToBackend: false });
        workerLeftOnlinePost = true;
        if (!afRes.completeGuard.canCommit) {
          await upsertException({
            id: "system:aftersale_incomplete", kind: "system_error", severity: "critical",
            title: "消失单号退单核查未完整加载，已中止本轮退单写回",
            detail: afRes.completeGuard.blockReason ?? "请检查抖店售后页状态后再试。", targetPageKind: "aftersale_list",
          });
          return { ok: false, summary: afRes.completeGuard.blockReason ?? "售后页未就绪" };
        }
        refundRows.push(...afRes.rows);
        for (const cid of afRes.closedOrderIds) closedRefundExternalIdSet.add(cid);
      }
    }

    const activeRefundIdSet = new Set(refundRows.map((r) => r.externalOrderId));
    const closedRefundExternalIds = [...closedRefundExternalIdSet].filter((id) => !activeRefundIdSet.has(id));

    // 4. Commit new orders, detected refunds (with stage), and withdrawn/closed aftersales (chunked <= 500)
    let createdCount = 0;
    let autoDispatchedCount = 0;
    let blockedRefundCount = 0;
    if ((newOrderRows.length > 0 || refundRows.length > 0 || closedRefundExternalIds.length > 0) && !state.stopRequested) {
      const closedChunks = chunkList(closedRefundExternalIds, CLOSED_REFUND_COMMIT_BATCH_SIZE);
      const firstClosedChunk = closedChunks[0] ?? [];
      const payload = {
        orderRows: newOrderRows.map((r) => ({
          externalOrderId: r.externalOrderId,
          ...(r.parentExternalOrderId ? { parentExternalOrderId: r.parentExternalOrderId } : {}),
          skuCode: r.skuCode, qty: r.qty, paidFen: r.paidFen,
          province: r.province, city: r.city, maskedName: r.maskedName, maskedPhone: r.maskedPhone,
          ...(r.promisedShipDeadlineAt ? { promisedShipDeadlineAt: r.promisedShipDeadlineAt } : {}),
          ...(r.doudianRiskTags?.length ? { doudianRiskTags: r.doudianRiskTags } : {}),
          ...(r.buyerNote ? { buyerNote: r.buyerNote } : {}),
          doudianShopId: settings.doudianShopId,
        })),
        ...(refundRows.length > 0
          ? {
              refundRows: refundRows.map((r) => ({
                externalOrderId: r.externalOrderId,
                refundStatus: r.refundStatus,
                stage: resolveAftersaleStage(r),
                reason: r.reason || r.rawStatusText,
              })),
            }
          : {}),
        ...(firstClosedChunk.length > 0 ? { closedRefundExternalIds: firstClosedChunk } : {}),
        confirmZeroRefundsToday: refundRows.length === 0,
        enableEarlyMakeRefundChoice: true,
        autoDispatchNow: true,
        doudianShopId: settings.doudianShopId,
      };
      const preview = await callCloud<any>(settings, "admin.previewDouyinCsv", payload);
      if (!preview.valid) {
        const errMsg = (preview.blockingErrors || []).slice(0, 3).join("；");
        await upsertException({
          id: "system:order_preview_blocked", kind: "system_error", severity: "warn", title: "单页自动进单预检未通过（已拦截防错派）",
          detail: errMsg || "订单缺少商家编码（建议在待寄件「表格配置」勾选商家编码）。", targetPageKind: "online_post",
        });
      } else {
        const commit = await callCloud<any>(settings, "admin.commitDouyinCsv", payload);
        for (const extraChunk of closedChunks.slice(1)) {
          await callCloud(settings, "admin.commitDouyinCsv", {
            orderRows: [],
            refundRows: [],
            closedRefundExternalIds: extraChunk,
            confirmZeroRefundsToday: true,
            doudianShopId: settings.doudianShopId,
          });
        }
        await removeException("system:order_preview_blocked");
        await removeException("system:aftersale_incomplete");
        createdCount = Number(commit.createdPackages ?? 0);
        autoDispatchedCount = Number(commit.autoDispatchedCount ?? 0);
        blockedRefundCount = Number(commit.cancelledPreMake ?? 0) + Number(commit.earlyRefundChoiceQueued ?? 0);
      }
    }

    // 5. Same-page `已寄件`: sync courier phones + real pickups (instant yarn accrual!), urgent refund cancels, and zero-human auto-reship
    let pickupSynced = 0;
    let reshippedCount = 0;
    const needShippedTab =
      snap.pickupTrackingOrderIds.length > 0 ||
      snap.urgentCancelShipments.length > 0 ||
      (settings.enableZeroHumanAutoReship && settings.autopilotMode === "full_auto" && snap.autoReshipTasks.length > 0);

    let postTabId = tabId;
    const ensureWorkerBackOnOnlinePost = async (): Promise<number> => {
      if (workerLeftOnlinePost) {
        postTabId = await openCleanPage("online_post", undefined, { background: true });
        workerLeftOnlinePost = false;
      }
      return postTabId;
    };

    if (needShippedTab && !state.stopRequested) {
      const opTab = await ensureWorkerBackOnOnlinePost();
      await sendTabCommandToId(opTab, { type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "shipped" } }).catch(() => {});

      if (snap.pickupTrackingOrderIds.length > 0 && !state.stopRequested) {
        const trackRes = await sendTabCommandToId<{ rows: ScrapedShippedRow[] }>(opTab, {
          type: "P0_SCRAPE_SHIPPED_WAYBILLS", payload: { maxPages: 2, orderIds: snap.pickupTrackingOrderIds.slice(0, 50) },
        }).catch(() => ({ rows: [] as ScrapedShippedRow[] }));
        const deduped = deduplicateScrapedLogistics(trackRes.rows ?? []);
        if (deduped.rows.length > 0) {
          const lRes = await callCloud<{ shippedUpdated: number }>(settings, "admin.importDouyinLogistics", { rows: deduped.rows });
          pickupSynced = Number(lRes.shippedUpdated ?? 0);
        }
      }

      for (const cancelItem of snap.urgentCancelShipments) {
        if (state.stopRequested) break;
        const extId = cancelItem.externalOrderIds[0];
        if (!extId) continue;
        const cRes = await sendTabCommandToId<{ cancelled: boolean; reason: string }>(opTab, {
          type: "P0_CANCEL_UNPICKED_WAYBILL", payload: { externalOrderId: extId, trackingNo: cancelItem.trackingNo },
        }).catch((err) => ({ cancelled: false, reason: err instanceof Error ? err.message : String(err) }));
        await appendLog(cRes.cancelled ? "ok" : "warn", "L0", `未揽退单自动取消 ${extId}：${cRes.reason}`);
        const cancelOutcome: "cancelled" | "already_picked_up" | null = cRes.cancelled
          ? "cancelled"
          : /已扫描揽收|已揽收|运输中|派送中|已签收/.test(cRes.reason)
            ? "already_picked_up"
            : null;
        if (cancelOutcome) {
          try {
            await callCloud(settings, "admin.confirmDouyinPickupCancelled", {
              packageId: cancelItem.packageId,
              trackingNo: cancelItem.trackingNo,
              outcome: cancelOutcome,
              reason: cRes.reason,
            });
          } catch (err) {
            if (await handleAuthErrorIfDetected(err)) throw err;
            await appendLog("warn", "L0", `回写未揽撤件结果失败 ${cancelItem.packageId}：${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      if (settings.enableZeroHumanAutoReship && settings.autopilotMode === "full_auto") {
        for (const task of snap.autoReshipTasks) {
          if (state.stopRequested) break;
          const extId = task.externalOrderIds[0];
          if (!extId) continue;

          let afRes: Awaited<ReturnType<typeof queryAftersalesForOrdersAndFlagMakingAlerts>>;
          try {
            afRes = await queryAftersalesForOrdersAndFlagMakingAlerts(settings, [extId], { avoidTabId: opTab, syncToBackend: true });
          } catch (err) {
            if (await handleAuthErrorIfDetected(err)) throw err;
            await appendLog("warn", "L0", `爽约换发前售后核验失败 ${task.doudianAddressAlias}（${extId}），Fail-Closed 跳过换发：${err instanceof Error ? err.message : String(err)}`);
            continue;
          }
          if (!afRes.completeGuard.canCommit) {
            await appendLog("warn", "L0", `爽约换发前售后扫描不完整 ${task.doudianAddressAlias}（${extId}），Fail-Closed 跳过换发：${afRes.completeGuard.blockReason ?? "页面未完整加载"}`);
            continue;
          }
          const activeAfSet = new Set([...state.liveRefundedOrderIds, ...afRes.rows.map((r) => r.externalOrderId)]);
          if (activeAfSet.has(extId)) {
            await appendLog("warn", "L0", `⛔ 拦截爽约自动换发 ${task.doudianAddressAlias}：订单 ${extId} 已存在售后/退款记录`);
            continue;
          }

          type ReshipCmdResult = {
            reshipped: boolean; waybillPending?: boolean; reason: string; newTrackingNo?: string; newCarrierCode?: string;
            courierName?: string; courierPhone?: string; stationPhone?: string;
          };
          const rRes: ReshipCmdResult = await sendTabCommandToId<ReshipCmdResult>(opTab, {
            type: "P0_CANCEL_AND_RESHIP_ORDER",
            payload: {
              targetOrderIds: [extId],
              externalOrderId: extId,
              trackingNo: task.trackingNo,
              weaverNo: task.weaverNo,
              doudianAddressAlias: task.doudianAddressAlias,
              primaryCarrier: settings.primaryCarrier,
              fallbackCarrier: settings.fallbackCarrier,
              blockedCarriers: task.blockedCarriers,
              excludedCarriers: task.excludedCarriers,
              preferJdUrgentRelay: task.preferJdUrgentRelay,
              maxFreightFen: settings.maxFreightFen,
              knownRefundedOrderIds: state.liveRefundedOrderIds,
              armedByMode: "full_auto",
            },
          }).catch((err): ReshipCmdResult => ({ reshipped: false, reason: err instanceof Error ? err.message : String(err) }));

          if (rRes.reshipped) {
            reshippedCount++;
            const hasRealTracking = Boolean(rRes.newTrackingNo?.trim());
            const effectiveTrackingNo = hasRealTracking
              ? rRes.newTrackingNo!.trim()
              : `PENDING_RESHIP_${extId.slice(-10)}`;
            const rec = await callCloud<{ carrierAutoBlocked?: string }>(settings, "admin.recordAutoReship", {
              packageId: task.packageId,
              failedCarrierCode: task.failedCarrierCode,
              newTrackingNo: effectiveTrackingNo,
              newCarrierCode: rRes.newCarrierCode,
              courierName: rRes.courierName,
              courierPhone: rRes.courierPhone,
              stationPhone: rRes.stationPhone,
            });
            await appendLog(
              "ok", "L0",
              hasRealTracking
                ? `爽约自动换发成功 ${task.doudianAddressAlias}：${rRes.newCarrierCode ?? ""} ${effectiveTrackingNo}${rec.carrierAutoBlocked ? `（已自动拉黑 ${rec.carrierAutoBlocked}）` : ""}`
                : `爽约自动换发已提交（运单号延迟分配中，已登记占位 ${effectiveTrackingNo} 防下周期重复取消）${task.doudianAddressAlias}${rec.carrierAutoBlocked ? `（已自动拉黑 ${rec.carrierAutoBlocked}）` : ""}`,
            );
          } else {
            await appendLog("warn", "L0", `爽约自动换发未完成 ${task.doudianAddressAlias}：${rRes.reason}`);
          }
        }
      }

      await sendTabCommandToId(opTab, { type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "pending" } }).catch(() => {});
    }

    // 6. Pure internal 4-color flag sync (never touches buyer-visible text remark box!)
    if (settings.enableInternalFlagSync && snap.flagSyncTasks.length > 0 && !state.stopRequested) {
      const opTab = await ensureWorkerBackOnOnlinePost();
      const byColor = new Map<"yellow" | "red" | "green", Array<{ packageId: string; externalOrderIds: string[] }>>();
      for (const ft of snap.flagSyncTasks) {
        if (ft.flagColor === "none") continue;
        (byColor.get(ft.flagColor) ?? byColor.set(ft.flagColor, []).get(ft.flagColor)!).push(ft);
      }
      for (const [color, items] of byColor.entries()) {
        if (state.stopRequested) break;
        // Group items into batches whose flattened orderIds fit Doudian's 20-order query cap
        const itemBatches: Array<Array<{ packageId: string; externalOrderIds: string[] }>> = [];
        let curBatch: Array<{ packageId: string; externalOrderIds: string[] }> = [];
        let curOrderCount = 0;
        for (const item of items) {
          const itemLen = item.externalOrderIds.length;
          if (curBatch.length > 0 && curOrderCount + itemLen > FLAG_SYNC_BATCH_SIZE) {
            itemBatches.push(curBatch);
            curBatch = [];
            curOrderCount = 0;
          }
          curBatch.push(item);
          curOrderCount += itemLen;
        }
        if (curBatch.length > 0) itemBatches.push(curBatch);

        for (const batchItems of itemBatches) {
          if (state.stopRequested) break;
          const batchOrderIds = [...new Set(batchItems.flatMap((i) => i.externalOrderIds))];
          const fRes = await sendTabCommandToId<{ applied: boolean; count: number; matchedOrderIds?: string[] }>(opTab, {
            type: "P1_APPLY_INTERNAL_FLAGS", payload: { orderIds: batchOrderIds, flagColor: color },
          }).catch(() => ({ applied: false, count: 0, matchedOrderIds: undefined }));
          if (!fRes.applied || fRes.count <= 0) continue;

          const matchedItems = Array.isArray(fRes.matchedOrderIds)
            ? (() => {
                const matchedSet = new Set(fRes.matchedOrderIds);
                return batchItems.filter((item) => item.externalOrderIds.length > 0 && item.externalOrderIds.every((id) => matchedSet.has(id)));
              })()
            : (fRes.count >= batchOrderIds.length ? batchItems : []);
          if (matchedItems.length > 0) {
            await callCloud(settings, "admin.recordSyncedDoudianFlags", {
              items: matchedItems.map((i) => ({ packageId: i.packageId, flagColor: color })),
            }).catch(() => {});
          }
        }
      }
    }

    // 6.5 Zero-click post-SMS address sync check (reuses the same single background worker tab!)
    let autoSyncedAddrs = 0;
    if ((snap.addressTodos?.some((t) => t.doudianAddrSyncState === "pending_sync")) && !state.stopRequested) {
      autoSyncedAddrs = await autoConfirmSyncedAddressTodos(settings, snap.addressTodos ?? []);
    }

    const curDaily = await loadDailyProgress();
    const parts = [
      `单页待寄 ${pendingRes.rows.length} 单`,
      createdCount > 0 ? `新增 ${createdCount}（即派 ${autoDispatchedCount}）` : "",
      blockedRefundCount > 0 ? `退单拦截 ${blockedRefundCount}` : "",
      shippedRecovered > 0 ? `补运单 ${shippedRecovered}` : "",
      pickupSynced > 0 ? `实揽入毛线 ${pickupSynced}` : "",
      reshippedCount > 0 ? `爽约换发 ${reshippedCount}` : "",
      autoSyncedAddrs > 0 ? `新址自动标可用 ${autoSyncedAddrs}` : "",
      snap.readyDispatchGroups.length > 0 ? `就绪待发 ${snap.readyDispatchGroups.length} 组` : "",
      snap.deferredDispatchCount > 0 ? `顺延明早 ${snap.deferredDispatchCount} 包` : "",
    ].filter(Boolean);
    const summary = parts.join(" · ");
    await saveDailyProgress({
      ordersSyncedAt: Date.now(),
      ordersSyncedCount: curDaily.ordersSyncedCount + createdCount,
      refundsBlockedCount: curDaily.refundsBlockedCount + blockedRefundCount,
      ...(shippedRecovered > 0 ? { shippedAt: Date.now(), shippedWaybillCount: curDaily.shippedWaybillCount + shippedRecovered } : {}),
      ordersSummary: summary,
    });
    await appendLog("ok", "L0", `单页差值对账完成：${summary}`);
    return {
      ok: true,
      summary,
      shouldTriggerDispatch: snap.readyDispatchGroups.length > 0 && settings.autopilotMode === "full_auto",
    };
  });
}

export function runAutoReconcile(includeBills = true): Promise<{ ok: boolean; summary: string }> {
  return withWorkflow("auto_reconcile", { phase: "reconciling", taskText: "正在静默同步包裹真实揽收、异常工单与两笔运费…", leaseMs: 120_000 }, async ({ settings, state }) => {
    const tabId = await openCleanPage("parcel_center", undefined, { background: true });
    const scraped = await sendTabCommandToId<{ rows: ScrapedShippedRow[]; completeness?: PageCompletenessSignals }>(tabId, {
      type: "P0_SCRAPE_PARCEL_CENTER_DOM", payload: { maxPages: 10, lookbackDays: 21 },
    });
    if (scraped.completeness?.blockingAlerts.length) {
      const alert = scraped.completeness.blockingAlerts[0]!;
      return pauseForBlockingAlert(alert, "parcel_center", {
        captchaId: "captcha:parcel_center", authTitle: "抖店登录已失效，包裹对账已暂停", captchaTitle: "包裹中心遇安全验证，早盘收尾已暂停",
        detail: `包裹中心提示「${alert}」，处理后再手动触发收尾。`, authSummary: `包裹中心遇异常已暂停：${alert}`, captchaSummary: `包裹中心遇异常已暂停：${alert}`,
      });
    }
    await syncTruncationException(
      "system:parcel_truncated", scraped.completeness?.truncatedByMaxPages, "包裹中心超过自动翻页上限（或翻页卡顿）",
      `已读取 ${scraped.completeness?.pagesScraped ?? 10} 页包裹，若单量过大请用底部包裹 .xlsx 补齐。`, "parcel_center",
    );

    const deduped = deduplicateScrapedLogistics(scraped.rows);
    let parcelText = "包裹中心暂无记录";
    if (deduped.rows.length > 0 && !state.stopRequested) {
      const logRes = await callCloud<any>(settings, "admin.importDouyinLogistics", { rows: deduped.rows });
      const anomalies = deduped.rows
        .filter((r) => (r.anomalyTypes?.length ?? 0) > 0)
        .map((r) => ({ externalOrderId: r.externalOrderId, trackingNo: r.trackingNo, carrierCode: r.carrierCode, anomalyTypes: r.anomalyTypes!, anomalyDesc: r.anomalyDesc }));
      let anomText = "0 异常";
      if (anomalies.length > 0) {
        let totalTickets = 0;
        for (let i = 0; i < anomalies.length && !state.stopRequested; i += ANOMALY_REPORT_BATCH_SIZE) {
          const res = await callCloud<{ ticketsCreated: number }>(settings, "admin.reportDoudianAnomalies", { items: anomalies.slice(i, i + ANOMALY_REPORT_BATCH_SIZE) });
          totalTickets += Number(res.ticketsCreated ?? 0);
        }
        anomText = `异常 ${anomalies.length} 单（新建工单 ${totalTickets}）`;
      }
      parcelText = `同步 ${deduped.rows.length} 包（实揽 ${logRes.shippedUpdated}、签收 ${logRes.signedUpdated}，${anomText}）`;
      await saveDailyProgress({ parcelsAt: Date.now(), parcelsSummary: parcelText });
      await appendLog("ok", "L0", `自动包裹收尾：${parcelText}`);
    }

    let billText = "";
    if (includeBills && !state.stopRequested) {
      const billTabId = await openCleanPage("shipping_bill", undefined, { background: true });
      const billScraped = await sendTabCommandToId<{ rows: ScrapedBillDomRow[]; completeness?: PageCompletenessSignals }>(billTabId, {
        type: "P0_SCRAPE_SHIPPING_BILLS_DOM", payload: { maxPages: 10, lookbackDays: 21 },
      });
      if (billScraped.completeness?.blockingAlerts.length) {
        const alert = billScraped.completeness.blockingAlerts[0]!;
        await pauseForBlockingAlert(alert, "shipping_bill", {
          captchaId: "system:bill_blocked", authTitle: "运费账单页登录失效，已中止账单回填",
          captchaTitle: "运费账单页遇安全校验，已中止账单回填", detail: `账单页提示「${alert}」，请处理后再同步账单。`,
        });
        return { ok: false, summary: `${parcelText}；账单页遇校验已中止` };
      }
      await syncTruncationException(
        "system:bill_truncated", billScraped.completeness?.truncatedByMaxPages, "运费账单超过翻页上限或翻页未生效",
        `已读 ${billScraped.completeness?.pagesScraped ?? 10} 页，为防止两笔运费漏拼，请改用底部账单 .xlsx 上传。`, "shipping_bill",
      );

      const perLine = extractPerLineScrapedBills(billScraped.rows);
      const billErrors = [...perLine.errors];
      if (billErrors.length > 0) {
        await upsertException({
          id: "system:bill_aggregate_error", kind: "system_error", severity: "warn",
          title: "运费账单存在异常行（已拦停回填）", detail: billErrors.slice(0, 3).join("；"), targetPageKind: "shipping_bill",
        });
        await appendLog("warn", "L0", `账单回填拦停：${billErrors[0]}`);
      } else if (perLine.bills.length > 0) {
        await removeException("system:bill_aggregate_error");
        const bRes = await callCloud<{ updatedCount: number }>(settings, "admin.reconcileDouyinShippingBills", {
          bills: perLine.bills.map((b) => ({ trackingNo: b.trackingNo, totalCostFen: b.totalCostFen, billKey: b.billKey })),
        });
        const yuan = (perLine.bills.reduce((s, b) => s + b.totalCostFen, 0) / 100).toFixed(2);
        billText = `；运费对账 ${perLine.bills.length} 笔（¥${yuan}，命中 ${bRes.updatedCount}）`;
        await saveDailyProgress({ billsAt: Date.now(), billsSummary: `对账 ${perLine.bills.length} 笔（¥${yuan}）` });
        await appendLog("ok", "L0", `自动账单对账完成：${perLine.bills.length} 笔 ¥${yuan}`);
      }
    }
    if (!state.stopRequested) {
      await saveDailyProgress({ reconcileDateKey: getCstDateKey() });
    }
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
        let autoCapped = false;
        if (settings.enableAutoStockCap && settings.autopilotMode === "full_auto" && !state.stopRequested) {
          const capRes = await sendTabCommandToId<{ capped: boolean; reason: string }>(goodsTabId, {
            type: "P1_CAP_GOODS_STOCK_DOWNWARD", payload: { skuCode: d.skuCode, targetSafeStock: d.safeStock },
          }).catch((err) => ({ capped: false, reason: err instanceof Error ? err.message : String(err) }));
          autoCapped = capRes.capped;
          await appendLog(capRes.capped ? "ok" : "warn", "L0", `单向库存削顶刹车 ${d.skuCode}：${capRes.reason}`);
        }
        if (autoCapped) {
          await removeException(id);
        } else {
          violations++;
          await upsertException({
            id, kind: "oversell_risk", severity: "critical",
            title: `超卖风险：${d.skuCode} 在架 ${d.shelfStock} 件 > 安全上限 ${d.safeStock} 件`,
            detail: `现货 ${d.readyStock} + 7日产能 ${d.craftCapacity} = ${d.safeStock} 件，请及时调低抖店在架库存。`, targetPageKind: "goods_list",
          });
        }
      } else if (d.shelfStock !== null) {
        await removeException(id);
      }
    }

    if (!state.stopRequested) {
      const { tabId: addrTabId } = await ensureDoudianPage("address_list", 4200, undefined, { background: true });
      const addrSnap = await sendTabCommandToId<ShopSwitchSnapshot>(addrTabId, { type: "P1_AUDIT_SHOP_SWITCHES" });
      let postSnap: Partial<ShopSwitchSnapshot> = {};
      if (!state.stopRequested) {
        const { tabId: postTabId } = await ensureDoudianPage("online_post", 4200, undefined, { background: true });
        postSnap = await sendTabCommandToId<ShopSwitchSnapshot>(postTabId, { type: "P1_AUDIT_SHOP_SWITCHES" }).catch(() => ({}));
        if (
          settings.enableAutoGuardFix &&
          settings.autopilotMode === "full_auto" &&
          (postSnap.autoMergeEnabled === true || postSnap.autoShipEnabled === false)
        ) {
          const fixRes = await sendTabCommandToId<{ fixed: string[] }>(postTabId, { type: "P1_AUTO_FIX_SHOP_SWITCHES" }).catch(() => ({ fixed: [] as string[] }));
          if (fixRes.fixed.length > 0) {
            await appendLog("ok", "L0", `已自动校准防呆开关：${fixRes.fixed.join("、")}`);
            postSnap = await sendTabCommandToId<ShopSwitchSnapshot>(postTabId, { type: "P1_AUDIT_SHOP_SWITCHES" }).catch(() => postSnap);
          }
        }
      }
      const mergedSnap: ShopSwitchSnapshot = {
        autoMergeVisible: Boolean(postSnap.autoMergeVisible ?? addrSnap.autoMergeVisible),
        autoMergeEnabled: postSnap.autoMergeVisible ? (postSnap.autoMergeEnabled ?? null) : addrSnap.autoMergeEnabled,
        shipOriginText: addrSnap.shipOriginText || postSnap.shipOriginText || "",
        autoShipVisible: Boolean(postSnap.autoShipVisible ?? addrSnap.autoShipVisible),
        autoShipEnabled: postSnap.autoShipVisible ? (postSnap.autoShipEnabled ?? null) : addrSnap.autoShipEnabled,
        defaultReturnAddressText: addrSnap.defaultReturnAddressText || postSnap.defaultReturnAddressText || "",
      };
      for (const it of evaluateShopSafetySwitches(mergedSnap).items) {
        const id = `switch:${it.id}`;
        if (it.status === "violation") {
          violations++;
          await upsertException({
            id, kind: "switch_violation", severity: "critical", title: `店铺防呆开关违规：${it.label}`, detail: it.detail,
            targetPageKind: it.id === "default_return" || it.id === "ship_origin" ? "address_list" : "online_post",
          });
        } else if (it.status === "ok") {
          await removeException(id);
        }
      }
    }

    await saveDailyProgress({ lastAuditAt: Date.now() });
    await appendLog(violations > 0 ? "warn" : "ok", "L0", `自动防呆体检完成：发现 ${violations} 项风险`);
    return { ok: true, violations };
  });
}

/** One-click combined sync & audit (replaces 4 separate manual buttons in the emergency drawer). */
export async function runFullSyncAndAudit(): Promise<{ ok: boolean; summary: string; violations: number }> {
  const orderRes = await runAutoOrderSync();
  const reconcileRes = await runAutoReconcile(true);
  const auditRes = await runAutoAudit();
  const summary = [
    orderRes.summary,
    reconcileRes.summary,
    auditRes.violations === 0 ? "开关与库存全安全" : `检出 ${auditRes.violations} 项风险`,
  ].filter(Boolean).join(" ｜ ");
  return { ok: orderRes.ok && reconcileRes.ok && auditRes.ok, summary, violations: auditRes.violations };
}
