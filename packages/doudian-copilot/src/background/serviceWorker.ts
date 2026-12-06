import {
  computeHumanPaceDelayMs,
  decideDispatchRecovery,
  querySafeRecoveryModel,
  redactSensitiveText,
  shouldTripCircuitBreaker,
  verifyPageCompletenessForZeroRefund,
} from "../core/autonomy.ts";
import {
  aggregateScrapedBills,
  classifyPageUrl,
  deduplicateScrapedLogistics,
  diffStockWaterlines,
  evaluateShopSafetySwitches,
  formatCstHm,
  getCstDateKey,
} from "../core/extractors.ts";
import {
  DEFAULT_COPILOT_SETTINGS,
  DOUDIAN_PAGE_URLS,
  type ActivePageSnapshot,
  type AutopilotLogEntry,
  type AutopilotRunState,
  type BackgroundRequest,
  type ContentCommand,
  type CopilotSettings,
  type DailyProgressRecord,
  type DoudianAddressTodoItem,
  type DoudianDispatchGroupItem,
  type ExceptionInboxItem,
  type FourGateAssertionReport,
  type OrderFulfillmentCard,
  type PageCompletenessSignals,
  type ScrapedAftersaleDomRow,
  type ScrapedBillDomRow,
  type ScrapedGoodsStockRow,
  type ScrapedOrderDomRow,
  type ScrapedShippedRow,
  type ShopSwitchSnapshot,
  type SupportedDoudianPageKind,
} from "../core/types.ts";

const SETTINGS_KEY = "wxtz_copilot_settings_v1";
const DAILY_PROGRESS_KEY = "wxtz_copilot_daily_v1";
const AUTOPILOT_STATE_KEY = "wxtz_copilot_autopilot_v1";
const ALARM_ORDER_SYNC = "wxtz_auto_sync_orders";
const ALARM_DAILY_CLOCK = "wxtz_daily_clock";

let stopRequested = false;
let confirmResolver: ((decision: "submit" | "skip" | "abort") => void) | null = null;
const SW_BUILD_VERSION = "0.3.12";

let liveState: AutopilotRunState = {
  swVersion: SW_BUILD_VERSION,
  running: false,
  phase: "idle",
  currentTaskText: "待命中 · 后台定时自动守护已就绪",
  waveTotalWeavers: 0,
  waveCompletedWeavers: 0,
  waveSkippedWeavers: 0,
  consecutiveFailures: 0,
  pendingConfirm: null,
  exceptions: [],
  recentLogs: [],
  liveRefundedOrderIds: [],
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadSettings(): Promise<CopilotSettings> {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  const saved = (stored[SETTINGS_KEY] ?? {}) as Partial<CopilotSettings>;
  const mode =
    saved.autopilotMode === "assist_fill" ||
    saved.autopilotMode === "confirm_countdown" ||
    saved.autopilotMode === "full_auto"
      ? saved.autopilotMode
      : DEFAULT_COPILOT_SETTINGS.autopilotMode;

  return {
    endpointUrl:
      typeof saved.endpointUrl === "string" && saved.endpointUrl.trim()
        ? saved.endpointUrl.trim()
        : DEFAULT_COPILOT_SETTINGS.endpointUrl,
    adminToken: typeof saved.adminToken === "string" ? saved.adminToken.trim() : "",
    doudianShopId:
      typeof saved.doudianShopId === "string" && saved.doudianShopId.trim()
        ? saved.doudianShopId.trim()
        : DEFAULT_COPILOT_SETTINGS.doudianShopId,
    primaryCarrier:
      typeof saved.primaryCarrier === "string" && saved.primaryCarrier.trim()
        ? saved.primaryCarrier.trim()
        : DEFAULT_COPILOT_SETTINGS.primaryCarrier,
    fallbackCarrier:
      typeof saved.fallbackCarrier === "string"
        ? saved.fallbackCarrier.trim()
        : DEFAULT_COPILOT_SETTINGS.fallbackCarrier,
    maxFreightFen:
      typeof saved.maxFreightFen === "number" && Number.isSafeInteger(saved.maxFreightFen) && saved.maxFreightFen > 0
        ? saved.maxFreightFen
        : DEFAULT_COPILOT_SETTINGS.maxFreightFen,
    autopilotEnabled:
      typeof saved.autopilotEnabled === "boolean"
        ? saved.autopilotEnabled
        : DEFAULT_COPILOT_SETTINGS.autopilotEnabled,
    autopilotMode: mode,
    orderSyncIntervalMin:
      typeof saved.orderSyncIntervalMin === "number" && saved.orderSyncIntervalMin >= 5
        ? Math.round(saved.orderSyncIntervalMin)
        : DEFAULT_COPILOT_SETTINGS.orderSyncIntervalMin,
    dispatchTimeCst:
      typeof saved.dispatchTimeCst === "string" && /^\d{2}:\d{2}$/.test(saved.dispatchTimeCst.trim())
        ? saved.dispatchTimeCst.trim()
        : DEFAULT_COPILOT_SETTINGS.dispatchTimeCst,
    reconcileTimeCst:
      typeof saved.reconcileTimeCst === "string" && /^\d{2}:\d{2}$/.test(saved.reconcileTimeCst.trim())
        ? saved.reconcileTimeCst.trim()
        : DEFAULT_COPILOT_SETTINGS.reconcileTimeCst,
    minPaceDelayMs:
      typeof saved.minPaceDelayMs === "number" && saved.minPaceDelayMs >= 1500
        ? Math.round(saved.minPaceDelayMs)
        : DEFAULT_COPILOT_SETTINGS.minPaceDelayMs,
    maxPaceDelayMs:
      typeof saved.maxPaceDelayMs === "number" && saved.maxPaceDelayMs >= 2000
        ? Math.round(saved.maxPaceDelayMs)
        : DEFAULT_COPILOT_SETTINGS.maxPaceDelayMs,
    consecutiveFailLimit:
      typeof saved.consecutiveFailLimit === "number" && saved.consecutiveFailLimit >= 1
        ? Math.round(saved.consecutiveFailLimit)
        : DEFAULT_COPILOT_SETTINGS.consecutiveFailLimit,
    l1FastModelUrl: typeof saved.l1FastModelUrl === "string" ? saved.l1FastModelUrl.trim() : "",
    l1FastModelKey: typeof saved.l1FastModelKey === "string" ? saved.l1FastModelKey.trim() : "",
    l1MinConfidence:
      typeof saved.l1MinConfidence === "number" && saved.l1MinConfidence > 0 && saved.l1MinConfidence <= 1
        ? saved.l1MinConfidence
        : DEFAULT_COPILOT_SETTINGS.l1MinConfidence,
    l2SlowModelUrl: typeof saved.l2SlowModelUrl === "string" ? saved.l2SlowModelUrl.trim() : "",
    l2SlowModelKey: typeof saved.l2SlowModelKey === "string" ? saved.l2SlowModelKey.trim() : "",
    alertWebhookUrl: typeof saved.alertWebhookUrl === "string" ? saved.alertWebhookUrl.trim() : "",
  };
}

async function saveSettings(patch: Partial<CopilotSettings>): Promise<CopilotSettings> {
  const cur = await loadSettings();
  const next: CopilotSettings = { ...cur, ...patch };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  await syncAlarms(next);
  broadcastStateUpdate();
  return next;
}

async function loadDailyProgress(): Promise<DailyProgressRecord> {
  const today = getCstDateKey();
  const stored = await chrome.storage.local.get(DAILY_PROGRESS_KEY);
  const saved = stored[DAILY_PROGRESS_KEY] as Partial<DailyProgressRecord> | undefined;
  if (!saved || saved.dateKey !== today) {
    return {
      dateKey: today,
      ordersSyncedCount: 0,
      refundsBlockedCount: 0,
      shippedWaybillCount: 0,
      shippedWeaverIds: [],
    };
  }
  return {
    dateKey: today,
    ordersSyncedAt: saved.ordersSyncedAt,
    ordersSyncedCount: Number(saved.ordersSyncedCount ?? 0),
    ordersSummary: saved.ordersSummary,
    refundsBlockedCount: Number(saved.refundsBlockedCount ?? 0),
    shippedAt: saved.shippedAt,
    shippedWaybillCount: Number(saved.shippedWaybillCount ?? 0),
    shippedSummary: saved.shippedSummary,
    parcelsAt: saved.parcelsAt,
    parcelsSummary: saved.parcelsSummary,
    billsAt: saved.billsAt,
    billsSummary: saved.billsSummary,
    lastAuditAt: saved.lastAuditAt,
    shippedWeaverIds: Array.isArray(saved.shippedWeaverIds) ? saved.shippedWeaverIds.map(String) : [],
  };
}

async function saveDailyProgress(patch: Partial<DailyProgressRecord>): Promise<DailyProgressRecord> {
  const cur = await loadDailyProgress();
  const next: DailyProgressRecord = {
    ...cur,
    ...patch,
    dateKey: cur.dateKey,
    shippedWeaverIds: Array.isArray(patch.shippedWeaverIds) ? [...new Set(patch.shippedWeaverIds)] : cur.shippedWeaverIds,
  };
  await chrome.storage.local.set({ [DAILY_PROGRESS_KEY]: next });
  broadcastStateUpdate();
  return next;
}

async function hydrateAutopilotState(): Promise<AutopilotRunState> {
  if (liveState.running) return liveState;
  const stored = await chrome.storage.local.get(AUTOPILOT_STATE_KEY);
  const saved = stored[AUTOPILOT_STATE_KEY] as Partial<AutopilotRunState> | undefined;
  if (saved) {
    liveState = {
      ...liveState,
      exceptions: Array.isArray(saved.exceptions) ? saved.exceptions : [],
      recentLogs: Array.isArray(saved.recentLogs) ? saved.recentLogs.slice(0, 40) : [],
      liveRefundedOrderIds: Array.isArray(saved.liveRefundedOrderIds) ? saved.liveRefundedOrderIds : [],
      lastRefundCheckAt: saved.lastRefundCheckAt,
    };
  }
  return liveState;
}

async function persistAutopilotState(): Promise<void> {
  await chrome.storage.local.set({
    [AUTOPILOT_STATE_KEY]: {
      exceptions: liveState.exceptions,
      recentLogs: liveState.recentLogs.slice(0, 40),
      liveRefundedOrderIds: liveState.liveRefundedOrderIds,
      lastRefundCheckAt: liveState.lastRefundCheckAt,
    },
  });
  broadcastStateUpdate();
}

function broadcastStateUpdate(): void {
  chrome.runtime.sendMessage({ type: "SP_STATE_UPDATED" }).catch(() => {});
}

async function appendLog(level: AutopilotLogEntry["level"], layer: AutopilotLogEntry["layer"], text: string): Promise<void> {
  liveState.recentLogs = [{ ts: Date.now(), level, layer, text }, ...liveState.recentLogs].slice(0, 40);
  await persistAutopilotState();
}

async function upsertException(item: ExceptionInboxItem, alertOperator = true): Promise<void> {
  await hydrateAutopilotState();
  const idx = liveState.exceptions.findIndex((e) => e.id === item.id);
  const isNew = idx < 0;
  if (isNew) {
    liveState.exceptions = [item, ...liveState.exceptions];
  } else {
    liveState.exceptions[idx] = { ...liveState.exceptions[idx]!, ...item };
  }
  await persistAutopilotState();

  if (alertOperator && isNew) {
    void notifyOperatorAlert(item);
  }
}

async function removeException(id: string): Promise<void> {
  await hydrateAutopilotState();
  liveState.exceptions = liveState.exceptions.filter((e) => e.id !== id);
  await persistAutopilotState();
}

async function notifyOperatorAlert(item: ExceptionInboxItem): Promise<void> {
  const safeTitle = redactSensitiveText(item.title);
  const safeDetail = redactSensitiveText(item.detail);
  try {
    chrome.notifications?.create?.(`wxtz_${item.id}`, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: `无限天真 · ${safeTitle}`,
      message: safeDetail,
      priority: item.severity === "critical" ? 2 : 1,
    });
  } catch {
    // Desktop notifications may be disabled by OS
  }

  const settings = await loadSettings();
  if (!settings.alertWebhookUrl) return;
  try {
    await fetch(settings.alertWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        msgtype: "text",
        text: { content: `[无限天真无人发件提醒] ${safeTitle}\n${safeDetail}` },
        content: { text: `[无限天真无人发件提醒] ${safeTitle}\n${safeDetail}` },
      }),
    });
  } catch {
    // Non-blocking best-effort mobile push
  }
}

/**
 * Single owner of all `wxtz-api` HTTP RPC calls.
 * Runs exclusively inside the Extension Background SW so Admin JWT NEVER enters Doudian page scripts.
 */
async function invokeWxtzApi<T = unknown>(
  endpointUrl: string,
  adminToken: string,
  action: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  const cleanUrl = endpointUrl.trim();
  if (!cleanUrl) {
    throw new Error("请先在右上角「设置」填写后台地址并登录");
  }
  const res = await fetch(cleanUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
    },
    body: JSON.stringify({
      action,
      ...(adminToken ? { adminToken } : {}),
      payload,
    }),
  });
  const raw = await res.text();
  let body: { ok?: boolean; data?: T; code?: string; message?: string };
  try {
    body = raw ? (JSON.parse(raw) as { ok?: boolean; data?: T; code?: string; message?: string }) : {};
  } catch {
    throw new Error(`[HTTP_${res.status}] 后台返回异常：${raw.slice(0, 120)}`);
  }
  if (!res.ok && !body.code) {
    throw new Error(`[HTTP_${res.status}] ${body.message ?? "后台请求失败"}`);
  }
  if (!body.ok) {
    throw new Error(`[${body.code ?? "ERROR"}] ${body.message ?? "后台请求失败"}`);
  }
  return body.data as T;
}

async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs[0] ?? null;
}

async function sendTabCommandToId<T = unknown>(tabId: number, command: ContentCommand): Promise<T> {
  try {
    const resp = await chrome.tabs.sendMessage<{ ok: boolean; data?: T; error?: string }>(tabId, command);
    if (!resp) {
      throw new Error("页面脚本未响应，请刷新当前抖店页面后再试");
    }
    if (!resp.ok) {
      throw new Error(resp.error || "页面操作失败");
    }
    return resp.data as T;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Receiving end does not exist") || msg.includes("Could not establish connection")) {
      throw new Error("页面还在加载中，请稍等 1 秒或刷新抖店页面");
    }
    throw err;
  }
}

async function sendTabCommand<T = unknown>(command: ContentCommand): Promise<T> {
  const tab = await getActiveTab();
  if (!tab?.id) {
    throw new Error("未找到当前打开的浏览器页面");
  }
  const kind = classifyPageUrl(tab.url ?? "");
  if (kind === "unsupported") {
    throw new Error("当前不是抖店后台页面（fxg.jinritemai.com）");
  }
  return sendTabCommandToId<T>(tab.id, command);
}

function waitForTabComplete(tabId: number, timeoutMs = 12_000): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve();
    };
    const listener = (updatedId: number, info: { status?: string }) => {
      if (updatedId === tabId && info.status === "complete") {
        finish();
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs
      .get(tabId)
      .then((t) => {
        if (t?.status === "complete") finish();
      })
      .catch(() => {});
  });
}

async function ensureDoudianPage(
  pageKind: SupportedDoudianPageKind,
  waitReadyMs = 4200,
): Promise<{ tabId: number; navigated: boolean; pageKind: SupportedDoudianPageKind; ready: boolean }> {
  const targetUrl = DOUDIAN_PAGE_URLS[pageKind];
  if (!targetUrl || !targetUrl.startsWith("https://fxg.jinritemai.com/")) {
    throw new Error("不允许跳转到非抖店页面");
  }

  let tab = await getActiveTab();
  let navigated = false;

  const isExactPageReady = (url: string | undefined): boolean => {
    if (!url || classifyPageUrl(url) !== pageKind) return false;
    if (pageKind === "order_list" && !url.includes("tab=stock_up")) return false;
    return true;
  };

  if (tab?.id && isExactPageReady(tab.url)) {
    // Already on right Doudian page (with required filter param)
  } else if (tab?.id && (tab.url ?? "").startsWith("https://fxg.jinritemai.com/")) {
    await chrome.tabs.update(tab.id, { url: targetUrl, active: true });
    navigated = true;
  } else {
    const existingDoudian = await chrome.tabs.query({
      lastFocusedWindow: true,
      url: ["https://fxg.jinritemai.com/*"],
    });
    const reusable = existingDoudian[0];
    if (reusable?.id) {
      if (isExactPageReady(reusable.url)) {
        await chrome.tabs.update(reusable.id, { active: true });
        tab = reusable;
      } else {
        await chrome.tabs.update(reusable.id, { url: targetUrl, active: true });
        tab = reusable;
        navigated = true;
      }
    } else {
      tab = await chrome.tabs.create({ url: targetUrl, active: true });
      navigated = true;
    }
  }

  if (!tab?.id) {
    throw new Error("无法打开抖店目标页面");
  }

  if (navigated) {
    await waitForTabComplete(tab.id, 12_000);
  }

  const waitForPing = async (attempts: number): Promise<boolean> => {
    for (let i = 0; i < attempts; i++) {
      try {
        await sendTabCommandToId(tab!.id!, { type: "COPILOT_PING" });
        return true;
      } catch {
        await sleep(300);
      }
    }
    return false;
  };

  let pingOk = await waitForPing(navigated ? 12 : 4);
  if (!pingOk && !navigated) {
    // Tab was open before extension install/reload so content.js wasn't injected yet: refresh once to self-heal!
    await chrome.tabs.update(tab.id, { url: targetUrl, active: true });
    await waitForTabComplete(tab.id, 12_000);
    navigated = true;
    pingOk = await waitForPing(12);
  }
  if (!pingOk) {
    throw new Error("抖店页面加载超时，请确认已登录抖店后台");
  }

  let ready = true;
  try {
    const res = await sendTabCommandToId<{ ready?: boolean }>(tab.id, {
      type: "COPILOT_WAIT_READY",
      payload: { expectedKind: pageKind, timeoutMs: waitReadyMs },
    });
    ready = Boolean(res?.ready);
  } catch {
    ready = false;
  }

  return { tabId: tab.id, navigated, pageKind, ready };
}

async function getActiveTabSnapshot(): Promise<ActivePageSnapshot> {
  const tab = await getActiveTab();
  const url = tab?.url ?? "";
  const title = tab?.title ?? "";
  const pageKind = classifyPageUrl(url);
  if (pageKind === "unsupported" || !tab?.id) {
    return { url, title, pageKind, detectedOrderIds: [], visibleBlockingModals: [] };
  }
  try {
    const res = await sendTabCommandToId<{ detectedOrderIds?: string[]; visibleBlockingModals?: string[] }>(tab.id, {
      type: "P1_SCAN_CONTEXT_ORDER_IDS",
    });
    return {
      url,
      title,
      pageKind,
      detectedOrderIds: Array.isArray(res?.detectedOrderIds) ? res.detectedOrderIds : [],
      visibleBlockingModals: Array.isArray(res?.visibleBlockingModals) ? res.visibleBlockingModals : [],
    };
  } catch {
    return { url, title, pageKind, detectedOrderIds: [], visibleBlockingModals: [] };
  }
}

// ---------- Autonomous Workflows ----------

/**
 * Syncs `addr_onboarding` Exception Inbox cards strictly from backend `addressTodos`
 * so operators never have to hunt an Address tab to know when a new weaver needs SMS verification.
 */
async function syncAddressTodoExceptions(todos: readonly DoudianAddressTodoItem[]): Promise<void> {
  await hydrateAutopilotState();
  const activeIds = new Set(todos.map((t) => `addr_todo:${t.userId}`));
  // Clear already-synced onboarding cards
  liveState.exceptions = liveState.exceptions.filter(
    (e) => e.kind !== "addr_onboarding" || activeIds.has(e.id),
  );
  for (const t of todos) {
    const isDirty = t.doudianAddrSyncState === "dirty_addr_changed";
    await upsertException(
      {
        id: `addr_todo:${t.userId}`,
        kind: "addr_onboarding",
        severity: isDirty ? "critical" : "warn",
        title: `${isDirty ? "织女改址须重录" : "新织女待录址"}：${t.doudianAddressAlias}`,
        detail: `${t.smartFillLine}（插件可一键填表，你只需填织女短信验证码保存）`,
        createdAt: Date.now(),
        userId: t.userId,
        weaverNo: t.weaverNo,
        targetPageKind: "address_list",
        addressTodo: t,
      },
      false,
    );
  }
  await persistAutopilotState();
}

/**
 * Live Pre-Dispatch & Scheduled Refund Scan:
 *  1) Reads Doudian `aftersale/list` + completeness signals;
 *  2) Updates `liveState.liveRefundedOrderIds` so Gate 5 (`no_refunded_orders`) mathematically blocks shipping ANY refunded order;
 *  3) Automatically checks each refunding order against `admin.lookupOrderFulfillmentCard` — if already making/shipped,
 *     raises a red `making_refund_alert` card with privacy-safe evidence in the Exception Inbox!
 */
async function refreshLiveRefundsAndFlagMakingAlerts(
  settings: CopilotSettings,
): Promise<{ rows: ScrapedAftersaleDomRow[]; completeness: PageCompletenessSignals }> {
  const { tabId } = await ensureDoudianPage("aftersale_list");
  await sendTabCommandToId(tabId, { type: "P0_CLOSE_BENIGN_POPUPS" }).catch(() => {});
  const res = await sendTabCommandToId<{ rows: ScrapedAftersaleDomRow[]; completeness: PageCompletenessSignals }>(
    tabId,
    { type: "P0_SCRAPE_AFTERSALES_DOM", payload: { maxPages: 15, lookbackDays: 21 } },
  );

  liveState.liveRefundedOrderIds = [...new Set(res.rows.map((r) => r.externalOrderId))];
  liveState.lastRefundCheckAt = Date.now();
  await persistAutopilotState();

  // Automated P1-2 protection: flag any refunding order that is ALREADY making or shipped into Exception Inbox!
  for (const row of res.rows.slice(0, 50)) {
    try {
      const card = await invokeWxtzApi<OrderFulfillmentCard>(
        settings.endpointUrl,
        settings.adminToken,
        "admin.lookupOrderFulfillmentCard",
        { externalOrderId: row.externalOrderId },
      );
      if (card.found && card.isMakingOrPast) {
        const evidenceCopy = [
          `订单号：${card.externalOrderId}`,
          `包裹号：${card.packageId ?? "-"}`,
          `状态：${card.packageStatus ?? "-"}`,
          `织女短码：${card.weaverNo ?? "-"}`,
          card.startedMakingAt ? `开工时间：${new Date(card.startedMakingAt).toLocaleString("zh-CN")}` : "",
          card.bagQrCode ? `唯一袋码：${card.bagQrCode}` : "",
          card.trackingNo ? `运单号：${card.trackingNo}` : "",
        ]
          .filter(Boolean)
          .join(" | ");
        await upsertException({
          id: `making_refund:${card.externalOrderId}`,
          kind: "making_refund_alert",
          severity: "critical",
          title: `高危退单拦截：订单 ${card.externalOrderId} 已开工/已发出`,
          detail: `织女短码 ${card.weaverNo ?? "-"}（${card.skuSummary ?? "定制款"}）已进入 ${card.packageStatus ?? "制作/发货"} 阶段，切勿直接点同意退款！`,
          createdAt: Date.now(),
          externalOrderId: card.externalOrderId,
          weaverNo: card.weaverNo,
          evidenceCopy,
          targetPageKind: "aftersale_list",
        });
      }
    } catch {
      // Best-effort lookup per order
    }
  }

  return res;
}

/** Silent Autonomous Order + Refund Sync (never commits if refund page completeness fails!). */
async function runAutoOrderSync(): Promise<{ ok: boolean; summary: string }> {
  const settings = await loadSettings();
  if (!settings.adminToken) throw new Error("请先登录后台");
  if (liveState.running) throw new Error("已有自动任务正在运行，请稍候");

  liveState.running = true;
  liveState.phase = "sync_orders";
  liveState.currentTaskText = "正在后台静默同步有效新单并过滤退单…";
  broadcastStateUpdate();

  try {
    const { tabId: ordTabId } = await ensureDoudianPage("order_list");
    await sendTabCommandToId(ordTabId, { type: "P0_CLOSE_BENIGN_POPUPS" }).catch(() => {});
    const ordRes = await sendTabCommandToId<{
      rows: ScrapedOrderDomRow[];
      warnings: string[];
      completeness: PageCompletenessSignals;
    }>(ordTabId, {
      type: "P0_SCRAPE_ORDERS_DOM",
      payload: { filterTab: "pending_ship", maxPages: 15 },
    });

    if (ordRes.completeness.blockingAlerts.length > 0) {
      await upsertException({
        id: "captcha:order_list",
        kind: "captcha",
        severity: "critical",
        title: "拉取新单遇到抖店安全校验",
        detail: `订单页提示「${ordRes.completeness.blockingAlerts[0]}」，请处理后再同步。`,
        createdAt: Date.now(),
        targetPageKind: "order_list",
      });
      return { ok: false, summary: "订单页遇安全校验已暂停" };
    }

    if (ordRes.completeness.truncatedByMaxPages) {
      await upsertException({
        id: "system:orders_truncated",
        kind: "system_error",
        severity: "warn",
        title: `待发货订单超 ${ordRes.completeness.pagesScraped ?? 15} 页自动翻页上限`,
        detail: "本次已先处理前 15 页待发货订单，若当日爆单量极大建议用底部订单 CSV 兜底补齐。",
        createdAt: Date.now(),
        targetPageKind: "order_list",
      });
    } else {
      await removeException("system:orders_truncated");
    }

    const afRes = await refreshLiveRefundsAndFlagMakingAlerts(settings);
    const completeGuard = verifyPageCompletenessForZeroRefund(afRes.rows.length, afRes.completeness);
    if (!completeGuard.canCommit) {
      await upsertException({
        id: "system:aftersale_incomplete",
        kind: "system_error",
        severity: "critical",
        title: "退单列表未加载完整，已中止自动导单",
        detail: completeGuard.blockReason ?? "为防止漏拦已退单，请确认抖店售后页正常后再试。",
        createdAt: Date.now(),
        targetPageKind: "aftersale_list",
      });
      await appendLog("warn", "L0", completeGuard.blockReason ?? "退单页完整性校验拦截");
      return { ok: false, summary: completeGuard.blockReason ?? "退单页未就绪" };
    }

    const filterLabel = ordRes.completeness.activeFilterLabel ?? "待发货";
    const ordPages = ordRes.completeness.pagesScraped ?? 1;
    const afPages = afRes.completeness.pagesScraped ?? 1;
    await appendLog(
      "info",
      "L0",
      `抓单扫描完成：「${filterLabel}」${ordPages} 页 ${ordRes.rows.length} 单，售后 ${afPages} 页 ${afRes.rows.length} 退单`,
    );

    if (ordRes.rows.length === 0 && afRes.rows.length === 0) {
      const msg = `「${filterLabel}」${ordPages} 页暂无新单，售后 ${afPages} 页暂无退单`;
      return { ok: true, summary: msg };
    }

    const orderRows = ordRes.rows.map((r) => ({
      externalOrderId: r.externalOrderId,
      skuCode: r.skuCode,
      qty: r.qty,
      paidFen: r.paidFen,
      province: r.province,
      city: r.city,
      maskedName: r.maskedName,
      maskedPhone: r.maskedPhone,
      doudianShopId: settings.doudianShopId,
    }));
    const refundRows = afRes.rows.map((r) => ({
      externalOrderId: r.externalOrderId,
      refundStatus: r.refundStatus,
      reason: r.reason || r.rawStatusText,
    }));

    const preview = await invokeWxtzApi<any>(settings.endpointUrl, settings.adminToken, "admin.previewDouyinCsv", {
      orderRows,
      ...(refundRows.length > 0 ? { refundRows } : {}),
      confirmZeroRefundsToday: completeGuard.confirmZeroRefundsToday,
      doudianShopId: settings.doudianShopId,
    });

    if (!preview.valid) {
      const errMsg = (preview.blockingErrors || []).slice(0, 3).join("；");
      await upsertException({
        id: "system:order_preview_blocked",
        kind: "system_error",
        severity: "warn",
        title: "自动导单预检未通过（已拦截防错派）",
        detail: errMsg || "订单缺少商家编码或格式异常，请核对抖店商品商家编码或展开底部表格兜底。",
        createdAt: Date.now(),
        targetPageKind: "order_list",
      });
      await appendLog("warn", "L0", `自动导单预检拦截：${errMsg}`);
      return { ok: false, summary: `预检拦截：${errMsg}` };
    }

    const commit = await invokeWxtzApi<any>(settings.endpointUrl, settings.adminToken, "admin.commitDouyinCsv", {
      orderRows,
      ...(refundRows.length > 0 ? { refundRows } : {}),
      confirmZeroRefundsToday: completeGuard.confirmZeroRefundsToday,
      doudianShopId: settings.doudianShopId,
    });

    await removeException("system:order_preview_blocked");
    await removeException("system:aftersale_incomplete");
    const curDaily = await loadDailyProgress();
    const summary = `「${filterLabel}」扫 ${ordPages} 页新增 ${commit.createdPackages} 单，售后 ${afPages} 页秒拦 ${commit.cancelledPreMake} 单`;
    await saveDailyProgress({
      ordersSyncedAt: Date.now(),
      ordersSyncedCount: curDaily.ordersSyncedCount + Number(commit.createdPackages ?? 0),
      refundsBlockedCount: curDaily.refundsBlockedCount + Number(commit.cancelledPreMake ?? 0),
      ordersSummary: summary,
    });
    await appendLog("ok", "L0", `自动进单完成：${summary}`);
    return { ok: true, summary };
  } finally {
    liveState.running = false;
    liveState.phase = "idle";
    liveState.currentTaskText = "待命中 · 后台定时自动守护已就绪";
    broadcastStateUpdate();
  }
}

/** Silent Autonomous Morning Reconcile (`parcelCenter` real pickup + anomalies + optional `shipping_bill` dual-row sum). */
async function runAutoReconcile(includeBills = true): Promise<{ ok: boolean; summary: string }> {
  const settings = await loadSettings();
  if (!settings.adminToken) throw new Error("请先登录后台");
  if (liveState.running) throw new Error("已有自动任务正在运行，请稍候");

  liveState.running = true;
  liveState.phase = "reconciling";
  liveState.currentTaskText = "正在静默同步包裹真实揽收、异常工单与两笔运费…";
  broadcastStateUpdate();

  try {
    const { tabId } = await ensureDoudianPage("parcel_center");
    await sendTabCommandToId(tabId, { type: "P0_CLOSE_BENIGN_POPUPS" }).catch(() => {});
    const scraped = await sendTabCommandToId<{ rows: ScrapedShippedRow[]; completeness?: PageCompletenessSignals }>(
      tabId,
      { type: "P0_SCRAPE_PARCEL_CENTER_DOM", payload: { maxPages: 10, lookbackDays: 21 } },
    );
    const deduped = deduplicateScrapedLogistics(scraped.rows);
    let parcelText = "包裹中心暂无记录";

    if (deduped.rows.length > 0) {
      const logRes = await invokeWxtzApi<any>(settings.endpointUrl, settings.adminToken, "admin.importDouyinLogistics", {
        rows: deduped.rows,
      });
      const anomalies = deduped.rows
        .filter((r) => (r.anomalyTypes?.length ?? 0) > 0)
        .map((r) => ({
          externalOrderId: r.externalOrderId,
          trackingNo: r.trackingNo,
          carrierCode: r.carrierCode,
          anomalyTypes: r.anomalyTypes!,
          anomalyDesc: r.anomalyDesc,
        }));
      let anomText = "0 异常";
      if (anomalies.length > 0) {
        const anomRes = await invokeWxtzApi<{ ticketsCreated: number; ticketsSkippedExisting: number }>(
          settings.endpointUrl,
          settings.adminToken,
          "admin.reportDoudianAnomalies",
          { items: anomalies },
        );
        anomText = `异常 ${anomalies.length} 单（新建工单 ${anomRes.ticketsCreated}）`;
      }
      parcelText = `同步 ${deduped.rows.length} 包（实揽 ${logRes.shippedUpdated}、签收 ${logRes.signedUpdated}，${anomText}）`;
      await saveDailyProgress({ parcelsAt: Date.now(), parcelsSummary: parcelText });
      await appendLog("ok", "L0", `自动包裹收尾：${parcelText}`);
    }

    let billText = "";
    if (includeBills) {
      const { tabId: billTabId } = await ensureDoudianPage("shipping_bill");
      await sendTabCommandToId(billTabId, { type: "P0_CLOSE_BENIGN_POPUPS" }).catch(() => {});
      const billScraped = await sendTabCommandToId<{ rows: ScrapedBillDomRow[]; completeness?: PageCompletenessSignals }>(
        billTabId,
        { type: "P0_SCRAPE_SHIPPING_BILLS_DOM", payload: { maxPages: 10, lookbackDays: 21 } },
      );
      const agg = aggregateScrapedBills(billScraped.rows);
      if (agg.errors.length === 0 && agg.bills.length > 0) {
        const bRes = await invokeWxtzApi<{ updatedCount: number }>(
          settings.endpointUrl,
          settings.adminToken,
          "admin.reconcileDouyinShippingBills",
          { bills: agg.bills.map((b) => ({ trackingNo: b.trackingNo, totalCostFen: b.totalCostFen })) },
        );
        const yuan = (agg.bills.reduce((s, b) => s + b.totalCostFen, 0) / 100).toFixed(2);
        billText = `；运费对账 ${agg.bills.length} 笔（¥${yuan}，命中 ${bRes.updatedCount}）`;
        await saveDailyProgress({ billsAt: Date.now(), billsSummary: `对账 ${agg.bills.length} 笔（¥${yuan}）` });
        await appendLog("ok", "L0", `自动账单对账完成：${agg.bills.length} 笔 ¥${yuan}`);
      }
    }

    return { ok: true, summary: parcelText + billText };
  } finally {
    liveState.running = false;
    liveState.phase = "idle";
    liveState.currentTaskText = "待命中 · 后台定时自动守护已就绪";
    broadcastStateUpdate();
  }
}

/** Silent Pre-Live Audit (safe stock vs shelf stock + 4 switches; ONLY alerts Exception Inbox on real violations!). */
async function runAutoAudit(): Promise<{ ok: boolean; violations: number }> {
  const settings = await loadSettings();
  if (!settings.adminToken) throw new Error("请先登录后台");
  if (liveState.running) throw new Error("已有自动任务正在运行，请稍候");

  liveState.running = true;
  liveState.phase = "auditing";
  liveState.currentTaskText = "正在静默巡检在架库存防超卖与店铺防呆开关…";
  broadcastStateUpdate();

  let violations = 0;
  try {
    const { tabId: goodsTabId } = await ensureDoudianPage("goods_list");
    const [plan, shelf] = await Promise.all([
      invokeWxtzApi<Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number }>>(
        settings.endpointUrl,
        settings.adminToken,
        "admin.liveSafeStockPlan",
        { horizonDays: 7 },
      ),
      sendTabCommandToId<{ rows: ScrapedGoodsStockRow[] }>(goodsTabId, { type: "P1_SCRAPE_GOODS_STOCK" }).catch(() => ({
        rows: [],
      })),
    ]);
    const diffs = diffStockWaterlines(plan, shelf.rows);
    for (const d of diffs) {
      const id = `oversell:${d.skuCode}`;
      if (d.oversellRisk) {
        violations++;
        await upsertException({
          id,
          kind: "oversell_risk",
          severity: "critical",
          title: `超卖风险：${d.skuCode} 在架 ${d.shelfStock} 件 > 安全上限 ${d.safeStock} 件`,
          detail: `现货 ${d.readyStock} + 7日产能 ${d.craftCapacity} = ${d.safeStock} 件，请及时调低抖店在架库存。`,
          createdAt: Date.now(),
          targetPageKind: "goods_list",
        });
      } else {
        await removeException(id);
      }
    }

    const { tabId: addrTabId } = await ensureDoudianPage("address_list");
    const snap = await sendTabCommandToId<ShopSwitchSnapshot>(addrTabId, { type: "P1_AUDIT_SHOP_SWITCHES" });
    const audit = evaluateShopSafetySwitches(snap);
    for (const it of audit.items) {
      const id = `switch:${it.id}`;
      if (it.status === "violation") {
        violations++;
        await upsertException({
          id,
          kind: "switch_violation",
          severity: "critical",
          title: `店铺防呆开关违规：${it.label}`,
          detail: it.detail,
          createdAt: Date.now(),
          targetPageKind: it.id === "default_return" || it.id === "ship_origin" ? "address_list" : "online_post",
        });
      } else if (it.status === "ok") {
        await removeException(id);
      }
    }

    await saveDailyProgress({ lastAuditAt: Date.now() });
    await appendLog(violations > 0 ? "warn" : "ok", "L0", `自动防呆体检完成：发现 ${violations} 项风险`);
    return { ok: true, violations };
  } finally {
    liveState.running = false;
    liveState.phase = "idle";
    liveState.currentTaskText = "待命中 · 后台定时自动守护已就绪";
    broadcastStateUpdate();
  }
}

function waitForOperatorConfirmation(): Promise<"submit" | "skip" | "abort"> {
  return new Promise((resolve) => {
    confirmResolver = resolve;
  });
}

/**
 * Core Autonomous Dispatch Wave Engine (`L0 -> L1 Jev -> L2 Slow -> L3 Exception Inbox`):
 *  - Step 0: Live pre-ship refund scan (`aftersale/list`) so refunded/returned orders are GUARANTEED never shipped!
 *  - Step 1: Loads backend dispatch groups & syncs any new-weaver onboarding cards to Exception Inbox;
 *  - Step 2: Loops weaver-by-weaver at 4–9s human pace with 5-gate mathematical locks + L1/L2 recovery + double-snapshot submit;
 *  - Step 3: Automatically switches to `已寄件` and backfills `pickup_scheduled` waybills to backend!
 */
async function runDispatchWave(opts?: {
  singleWeaverId?: string;
  overrideMaxFreightFen?: number;
}): Promise<{ ok: boolean; summary: string }> {
  const settings = await loadSettings();
  if (!settings.adminToken) throw new Error("请先登录后台");
  if (liveState.running) throw new Error("已有自动发件任务正在运行");

  stopRequested = false;
  liveState.running = true;
  liveState.consecutiveFailures = 0;
  liveState.waveCompletedWeavers = 0;
  liveState.waveSkippedWeavers = 0;
  liveState.pendingConfirm = null;
  liveState.phase = "pre_dispatch_refund_check";
  liveState.currentTaskText = "发件前安全闸门：正在拉取抖店实时退单防误发…";
  broadcastStateUpdate();

  try {
    // STEP 0: Pre-Dispatch Live Refund Guard (GUARANTEES refunded/returned orders are NEVER shipped!)
    const afRes = await refreshLiveRefundsAndFlagMakingAlerts(settings);
    if (afRes.completeness.blockingAlerts.length > 0) {
      liveState.phase = "paused_captcha";
      await upsertException({
        id: "captcha:pre_dispatch_refund",
        kind: "captcha",
        severity: "critical",
        title: "发件前核验退单时遇抖店安全验证，已暂停发件",
        detail: `页面提示「${afRes.completeness.blockingAlerts[0]}」，处理后点「继续自动跑」确保绝不误发退单。`,
        createdAt: Date.now(),
        targetPageKind: "aftersale_list",
      });
      return { ok: false, summary: "退单核验遇安全验证已暂停" };
    }
    if (afRes.completeness.truncatedByMaxPages) {
      liveState.phase = "paused_circuit_breaker";
      await upsertException({
        id: "system:pre_dispatch_refund_truncated",
        kind: "system_error",
        severity: "critical",
        title: "发件前近期退单超过自动翻页上限，已暂停发件防误发",
        detail: `售后页已翻 ${afRes.completeness.pagesScraped ?? 15} 页仍有近期退单未读完，为保证已退货绝不发货，请先核验售后表后再发件。`,
        createdAt: Date.now(),
        targetPageKind: "aftersale_list",
      });
      return { ok: false, summary: "近期退单超翻页上限已暂停发件" };
    }
    await removeException("system:pre_dispatch_refund_truncated");
    await appendLog(
      "info",
      "L0",
      `发件前实时退单核验完成（扫 ${afRes.completeness.pagesScraped ?? 1} 页）：锁定 ${liveState.liveRefundedOrderIds.length} 笔退单严禁发件`,
    );

    if (stopRequested) return { ok: false, summary: "已由人工急停" };

    // STEP 1: Fetch live dispatch queue from backend
    const queue = await invokeWxtzApi<{
      groups: DoudianDispatchGroupItem[];
      addressTodos: DoudianAddressTodoItem[];
    }>(settings.endpointUrl, settings.adminToken, "admin.listDoudianDispatchQueue", {
      doudianShopId: settings.doudianShopId,
    });
    await syncAddressTodoExceptions(queue.addressTodos ?? []);

    const targetGroups = opts?.singleWeaverId
      ? (queue.groups ?? []).filter((g) => g.weaverId === opts.singleWeaverId)
      : (queue.groups ?? []);

    liveState.waveTotalWeavers = targetGroups.length;
    if (targetGroups.length === 0) {
      await appendLog("ok", "L0", "当前无待发抖店包裹");
      return { ok: true, summary: "当前暂无待发抖店包裹" };
    }

    // STEP 2: Navigate to `online_post` -> `待寄件` and iterate weaver-by-weaver
    liveState.phase = "dispatching";
    liveState.currentTaskText = `准备发件：共 ${targetGroups.length} 位织女…`;
    broadcastStateUpdate();

    const { tabId } = await ensureDoudianPage("online_post");
    await sendTabCommandToId(tabId, { type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "pending" } }).catch(() => {});

    let submittedAny = false;
    const refundedSet = new Set(liveState.liveRefundedOrderIds);

    for (let i = 0; i < targetGroups.length; i++) {
      if (stopRequested) {
        await appendLog("warn", "L3", "收到人工急停信号，终止剩余发件队列");
        break;
      }

      const g = targetGroups[i]!;
      const maxFreightFen = opts?.overrideMaxFreightFen ?? settings.maxFreightFen;
      const targetOrderIds = g.commaOrderIds
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      liveState.currentTaskText = `(${i + 1}/${targetGroups.length}) 正在处理 ${g.doudianAddressAlias}…`;
      broadcastStateUpdate();

      // Immediate mathematical zero-refund pre-check BEFORE even touching DOM
      const hitRefunds = targetOrderIds.filter((id) => refundedSet.has(id));
      if (hitRefunds.length > 0) {
        liveState.waveSkippedWeavers++;
        const curDaily = await loadDailyProgress();
        await saveDailyProgress({ refundsBlockedCount: curDaily.refundsBlockedCount + hitRefunds.length });
        await upsertException({
          id: `refund_block:${g.weaverId}`,
          kind: "refund_blocked",
          severity: "critical",
          title: `已拦停退货/退款单发件：${g.doudianAddressAlias}`,
          detail: `订单 ${hitRefunds.join("、")} 在抖店已有退货/退款记录，已强制拦截不发件，其余织女继续正常发。`,
          createdAt: Date.now(),
          weaverId: g.weaverId,
          weaverNo: g.weaverNo,
          externalOrderId: hitRefunds[0],
          targetPageKind: "aftersale_list",
        });
        await appendLog("warn", "L0", `⛔ 拦截退单不发件：${g.doudianAddressAlias}（${hitRefunds.join("、")}）`);
        continue;
      }

      // L0 Prepare + 5-Gate Mathematical Check
      let prep = await sendTabCommandToId<{ report: FourGateAssertionReport; steps: string[] }>(tabId, {
        type: "P0_PREPARE_DISPATCH_GROUP",
        payload: {
          targetOrderIds,
          commaOrderIds: g.commaOrderIds,
          weaverNo: g.weaverNo,
          doudianAddressAlias: g.doudianAddressAlias,
          primaryCarrier: settings.primaryCarrier,
          fallbackCarrier: settings.fallbackCarrier,
          maxFreightFen,
          knownRefundedOrderIds: liveState.liveRefundedOrderIds,
        },
      });
      let report = prep.report;

      // L1 (Jev fast model) -> L2 (Slow model) recovery loop (max 2 safe passes, ALWAYS loops back into L0 5-gates!)
      for (let attempt = 0; attempt < 2 && !report.allGreen; attempt++) {
        // Fast pre-check: if captcha or refund already triggered, NEVER invoke AI!
        const quickCheck = decideDispatchRecovery({
          report,
          weaverAlias: g.doudianAddressAlias,
          primaryCarrier: settings.primaryCarrier,
          fallbackCarrier: settings.fallbackCarrier,
          maxFreightFen,
          l1MinConfidence: settings.l1MinConfidence,
        });
        if (quickCheck.route === "escalate_l3" && (quickCheck.kind === "captcha" || quickCheck.kind === "refund_blocked")) {
          break;
        }

        // L0.5 deterministic fallback carrier retry if primary carrier failed/over-priced and fallback exists
        const failedGates = report.gates.filter((gt) => !gt.passed);
        if (
          attempt === 0 &&
          settings.fallbackCarrier &&
          report.selectedCarrierText &&
          !report.selectedCarrierText.includes(settings.fallbackCarrier) &&
          failedGates.some((gt) => gt.id === "carrier_rule" || gt.id === "freight_and_clean")
        ) {
          await appendLog("info", "L0", `${g.doudianAddressAlias} 尝试切乡镇兜底快递「${settings.fallbackCarrier}」重验 5 锁`);
          await sendTabCommandToId(tabId, {
            type: "P0_SELECT_CARRIER",
            payload: { carrierName: settings.fallbackCarrier },
          });
          report = await sendTabCommandToId<FourGateAssertionReport>(tabId, {
            type: "P0_RUN_FOUR_GATES",
            payload: {
              targetOrderIds,
              weaverNo: g.weaverNo,
              primaryCarrier: settings.primaryCarrier,
              fallbackCarrier: settings.fallbackCarrier,
              maxFreightFen,
              knownRefundedOrderIds: liveState.liveRefundedOrderIds,
            },
          });
          if (report.allGreen) break;
        }

        // Pluggable L1 (Jev fast model) -> L2 (Slow model)
        const layer: "L1" | "L2" = attempt === 0 ? "L1" : "L2";
        const modelUrl = layer === "L1" ? settings.l1FastModelUrl : settings.l2SlowModelUrl;
        const modelKey = layer === "L1" ? settings.l1FastModelKey : settings.l2SlowModelKey;
        if (!modelUrl) break;

        await appendLog("info", layer, `调用 ${layer} 模型尝试排除页面异常（仅脱敏结构）…`);
        const proposal = await querySafeRecoveryModel({
          url: modelUrl,
          apiKey: modelKey,
          layer,
          pageKind: "online_post",
          failedGates: failedGates.map((gt) => ({ id: gt.id, detail: gt.detail })),
          visibleAlerts: report.blockingAlerts,
          allowedCarriers: [settings.primaryCarrier, settings.fallbackCarrier].filter(Boolean),
        });
        const recovery = decideDispatchRecovery({
          report,
          weaverAlias: g.doudianAddressAlias,
          primaryCarrier: settings.primaryCarrier,
          fallbackCarrier: settings.fallbackCarrier,
          maxFreightFen,
          l1MinConfidence: settings.l1MinConfidence,
          modelProposal: proposal,
        });
        if (recovery.route === "retry_after_l0_action") {
          if (recovery.action === "close_benign_popup") {
            await sendTabCommandToId(tabId, { type: "P0_CLOSE_BENIGN_POPUPS" });
          } else if (recovery.action === "switch_carrier") {
            await sendTabCommandToId(tabId, { type: "P0_SELECT_CARRIER", payload: { carrierName: recovery.value } });
          }
          await appendLog("info", layer, `${layer} 执行「${recovery.action}」后强制回 L0 重验 5 重硬锁`);
          report = await sendTabCommandToId<FourGateAssertionReport>(tabId, {
            type: "P0_RUN_FOUR_GATES",
            payload: {
              targetOrderIds,
              weaverNo: g.weaverNo,
              primaryCarrier: settings.primaryCarrier,
              fallbackCarrier: settings.fallbackCarrier,
              maxFreightFen,
              knownRefundedOrderIds: liveState.liveRefundedOrderIds,
            },
          });
        } else {
          break;
        }
      }

      // Final L0 -> L3 decision
      const finalDecision = decideDispatchRecovery({
        report,
        weaverAlias: g.doudianAddressAlias,
        primaryCarrier: settings.primaryCarrier,
        fallbackCarrier: settings.fallbackCarrier,
        maxFreightFen,
        l1MinConfidence: settings.l1MinConfidence,
      });

      if (finalDecision.route === "escalate_l3") {
        liveState.waveSkippedWeavers++;
        liveState.consecutiveFailures++;
        await upsertException({
          id: `${finalDecision.kind}:${g.weaverId}`,
          kind: finalDecision.kind,
          severity: finalDecision.severity,
          title: finalDecision.title,
          detail: finalDecision.detail,
          createdAt: Date.now(),
          weaverId: g.weaverId,
          weaverNo: g.weaverNo,
          externalOrderId: targetOrderIds[0],
          suggestedFreightFen: finalDecision.suggestedFreightFen,
          targetPageKind: "online_post",
        });
        await appendLog("warn", "L3", `转入异常箱：${finalDecision.title}`);

        if (finalDecision.pauseWave) {
          liveState.phase = "paused_captcha";
          return { ok: false, summary: finalDecision.title };
        }
        if (shouldTripCircuitBreaker(liveState.consecutiveFailures, settings.consecutiveFailLimit)) {
          liveState.phase = "paused_circuit_breaker";
          await upsertException({
            id: "system:circuit_breaker",
            kind: "system_error",
            severity: "critical",
            title: `连续 ${liveState.consecutiveFailures} 位织女未通过安全锁，已触发熔断暂停`,
            detail: "防止抖店页面改版导致批量误判，请先看左侧「在线寄件」页面状态，确认正常后点恢复。",
            createdAt: Date.now(),
            targetPageKind: "online_post",
          });
          await appendLog("error", "L0", "触发连续失败熔断，已自动停机");
          return { ok: false, summary: "连续失败触发熔断，已安全停机" };
        }
        continue;
      }

      // All 5 mathematical locks PASSED! Execute according to active Autonomy Mode!
      if (settings.autopilotMode === "assist_fill") {
        liveState.phase = "awaiting_confirm";
        liveState.pendingConfirm = {
          weaverId: g.weaverId,
          weaverNo: g.weaverNo,
          alias: g.doudianAddressAlias,
          packageCount: g.packageCount,
          commaOrderIds: g.commaOrderIds,
          targetOrderIds,
          carrierText: report.selectedCarrierText,
          estimatedFreightFen: report.estimatedFreightFen,
          maxFreightFen,
          createdAt: Date.now(),
        };
        liveState.currentTaskText = `5 盏锁全绿（仅填单模式）：请在左侧点下单后回来点继续`;
        broadcastStateUpdate();
        const choice = await waitForOperatorConfirmation();
        liveState.pendingConfirm = null;
        if (choice === "abort") break;
        if (choice === "submit") {
          liveState.waveCompletedWeavers++;
          liveState.consecutiveFailures = 0;
          submittedAny = true;
          const curDaily = await loadDailyProgress();
          await saveDailyProgress({ shippedWeaverIds: [...curDaily.shippedWeaverIds, g.weaverId] });
        } else {
          liveState.waveSkippedWeavers++;
        }
        continue;
      }

      if (settings.autopilotMode === "confirm_countdown") {
        liveState.phase = "awaiting_confirm";
        liveState.pendingConfirm = {
          weaverId: g.weaverId,
          weaverNo: g.weaverNo,
          alias: g.doudianAddressAlias,
          packageCount: g.packageCount,
          commaOrderIds: g.commaOrderIds,
          targetOrderIds,
          carrierText: report.selectedCarrierText,
          estimatedFreightFen: report.estimatedFreightFen,
          maxFreightFen,
          createdAt: Date.now(),
        };
        liveState.currentTaskText = `5 盏锁全绿：等你点一下「立即发出」`;
        broadcastStateUpdate();
        const choice = await waitForOperatorConfirmation();
        liveState.pendingConfirm = null;
        if (choice === "abort") break;
        if (choice === "skip") {
          liveState.waveSkippedWeavers++;
          continue;
        }
      }

      // Execute double-snapshot guarded submit (`confirm_countdown` after click, or `full_auto` unattended)
      liveState.phase = "dispatching";
      liveState.currentTaskText = `双快照终检通过，正在提交 ${g.doudianAddressAlias}…`;
      broadcastStateUpdate();

      const submitRes = await sendTabCommandToId<{
        submitted: boolean;
        reason: string;
        report: FourGateAssertionReport;
      }>(tabId, {
        type: "P0_VERIFY_AND_SUBMIT_DISPATCH",
        payload: {
          armedByMode: settings.autopilotMode === "full_auto" ? "full_auto" : "confirm_countdown",
          targetOrderIds,
          weaverNo: g.weaverNo,
          primaryCarrier: settings.primaryCarrier,
          fallbackCarrier: settings.fallbackCarrier,
          maxFreightFen,
          knownRefundedOrderIds: liveState.liveRefundedOrderIds,
        },
      });

      if (submitRes.submitted) {
        submittedAny = true;
        liveState.waveCompletedWeavers++;
        liveState.consecutiveFailures = 0;
        const curDaily = await loadDailyProgress();
        await saveDailyProgress({ shippedWeaverIds: [...curDaily.shippedWeaverIds, g.weaverId] });
        await removeException(`freight_over_limit:${g.weaverId}`);
        await removeException(`dispatch_blocked:${g.weaverId}`);
        await appendLog(
          "ok",
          "L0",
          `✅ 自动发件成功：${g.doudianAddressAlias}（${submitRes.report.selectedCarrierText} ¥${((submitRes.report.estimatedFreightFen ?? 0) / 100).toFixed(2)}）`,
        );

        // Randomized human-like inter-dispatch pacing (4–9s) before next weaver
        if (i < targetGroups.length - 1 && !stopRequested) {
          const paceMs = computeHumanPaceDelayMs(settings.minPaceDelayMs, settings.maxPaceDelayMs);
          liveState.currentTaskText = `拟人节拍等待 ${(paceMs / 1000).toFixed(1)} 秒后处理下一位…`;
          broadcastStateUpdate();
          await sleep(paceMs);
        }
      } else {
        liveState.waveSkippedWeavers++;
        liveState.consecutiveFailures++;
        await upsertException({
          id: `dispatch_blocked:${g.weaverId}`,
          kind: "dispatch_blocked",
          severity: "warn",
          title: `${g.doudianAddressAlias} 提交前二次复核拦截`,
          detail: submitRes.reason,
          createdAt: Date.now(),
          weaverId: g.weaverId,
          weaverNo: g.weaverNo,
          targetPageKind: "online_post",
        });
        await appendLog("warn", "L0", `二次复核拦截 ${g.doudianAddressAlias}：${submitRes.reason}`);
      }
    }

    // STEP 3: Auto-capture waybills from `已寄件` right after wave completes
    let waybillMsg = "";
    if (submittedAny && !stopRequested) {
      liveState.phase = "capturing_waybills";
      liveState.currentTaskText = "发件完毕，正在自动切「已寄件」回传运单号给织女…";
      broadcastStateUpdate();
      await sendTabCommandToId(tabId, { type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "shipped" } }).catch(() => {});
      const scraped = await sendTabCommandToId<{ rows: ScrapedShippedRow[] }>(tabId, {
        type: "P0_SCRAPE_SHIPPED_WAYBILLS",
      });
      const deduped = deduplicateScrapedLogistics(scraped.rows);
      if (deduped.rows.length > 0) {
        const res = await invokeWxtzApi<{ pickupScheduledUpdated: number; shippedUpdated: number }>(
          settings.endpointUrl,
          settings.adminToken,
          "admin.importDouyinLogistics",
          { rows: deduped.rows },
        );
        const curDaily = await loadDailyProgress();
        waybillMsg = `，自动回传运单 ${deduped.rows.length} 个（待揽 ${res.pickupScheduledUpdated}）`;
        await saveDailyProgress({
          shippedAt: Date.now(),
          shippedWaybillCount: curDaily.shippedWaybillCount + deduped.rows.length,
          shippedSummary: `已完成 ${liveState.waveCompletedWeavers} 位织女${waybillMsg}`,
        });
        await appendLog("ok", "L0", `自动回传运单完成：${deduped.rows.length} 个`);
      }
    }

    const summary = `本轮发件结束：成功 ${liveState.waveCompletedWeavers} 位，跳过入异常箱 ${liveState.waveSkippedWeavers} 位${waybillMsg}`;
    return { ok: true, summary };
  } finally {
    confirmResolver = null;
    liveState.pendingConfirm = null;
    liveState.running = false;
    if (liveState.phase !== "paused_captcha" && liveState.phase !== "paused_circuit_breaker") {
      liveState.phase = "idle";
      liveState.currentTaskText = "待命中 · 后台定时自动守护已就绪";
    }
    broadcastStateUpdate();
  }
}

// ---------- Chrome Alarms Scheduler ----------

async function syncAlarms(settings: CopilotSettings): Promise<void> {
  if (!chrome.alarms?.create) return;
  await chrome.alarms.clear(ALARM_ORDER_SYNC);
  await chrome.alarms.clear(ALARM_DAILY_CLOCK);
  if (!settings.autopilotEnabled) return;
  chrome.alarms.create(ALARM_ORDER_SYNC, {
    delayInMinutes: Math.max(5, settings.orderSyncIntervalMin),
    periodInMinutes: Math.max(5, settings.orderSyncIntervalMin),
  });
  chrome.alarms.create(ALARM_DAILY_CLOCK, {
    delayInMinutes: 1,
    periodInMinutes: 1,
  });
}

chrome.alarms?.onAlarm?.addListener((alarm) => {
  void (async () => {
    const settings = await loadSettings();
    if (!settings.autopilotEnabled || !settings.adminToken || liveState.running) return;
    if (alarm.name === ALARM_ORDER_SYNC) {
      await runAutoOrderSync().catch((err) =>
        appendLog("warn", "L0", `定时同步新单跳过：${err instanceof Error ? err.message : String(err)}`),
      );
      return;
    }
    if (alarm.name === ALARM_DAILY_CLOCK) {
      const hm = formatCstHm(Date.now());
      const daily = await loadDailyProgress();
      if (hm === settings.reconcileTimeCst && !daily.parcelsAt) {
        await runAutoReconcile(true).catch((err) =>
          appendLog("warn", "L0", `早盘自动收尾异常：${err instanceof Error ? err.message : String(err)}`),
        );
      } else if (hm === settings.dispatchTimeCst && !daily.shippedAt) {
        await runDispatchWave().catch((err) =>
          appendLog("warn", "L0", `定时自动发件异常：${err instanceof Error ? err.message : String(err)}`),
        );
      }
    }
  })();
});

function notifySidePanelTabChanged(): void {
  chrome.runtime.sendMessage({ type: "SP_TAB_UPDATED" }).catch(() => {});
}

chrome.tabs.onActivated?.addListener(() => notifySidePanelTabChanged());
chrome.tabs.onUpdated?.addListener((_tabId, changeInfo, tab) => {
  if (tab.active && (changeInfo.status === "complete" || changeInfo.url)) {
    notifySidePanelTabChanged();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
  void loadSettings().then(syncAlarms);
});

chrome.action?.onClicked?.addListener((tab) => {
  if (chrome.sidePanel?.open && tab.windowId !== undefined) {
    chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  }
});

// Boot hydration
void (async () => {
  await hydrateAutopilotState();
  const s = await loadSettings();
  await syncAlarms(s);
})();

chrome.runtime.onMessage.addListener((message: BackgroundRequest, _sender, sendResponse) => {
  if (!message || typeof message.type !== "string" || !message.type.startsWith("BG_")) {
    return false;
  }

  (async () => {
    try {
      await hydrateAutopilotState();
      switch (message.type) {
        case "BG_GET_SETTINGS": {
          sendResponse({ ok: true, data: await loadSettings() });
          return;
        }
        case "BG_SAVE_SETTINGS": {
          sendResponse({ ok: true, data: await saveSettings(message.payload ?? {}) });
          return;
        }
        case "BG_GET_DAILY_PROGRESS": {
          sendResponse({ ok: true, data: await loadDailyProgress() });
          return;
        }
        case "BG_SAVE_DAILY_PROGRESS": {
          sendResponse({ ok: true, data: await saveDailyProgress(message.payload ?? {}) });
          return;
        }
        case "BG_GET_AUTOPILOT_STATE": {
          sendResponse({ ok: true, data: liveState });
          return;
        }
        case "BG_RUN_DISPATCH_WAVE": {
          const data = await runDispatchWave(message.payload);
          sendResponse({ ok: true, data });
          return;
        }
        case "BG_STOP_AUTOPILOT": {
          stopRequested = true;
          if (confirmResolver) {
            confirmResolver("abort");
            confirmResolver = null;
          }
          liveState.phase = "idle";
          liveState.currentTaskText = "已人工暂停 · 随时可重新启动";
          broadcastStateUpdate();
          sendResponse({ ok: true, data: liveState });
          return;
        }
        case "BG_CONFIRM_PENDING_DISPATCH": {
          if (confirmResolver) {
            confirmResolver(message.payload.decision);
            confirmResolver = null;
          }
          sendResponse({ ok: true, data: { acknowledged: true } });
          return;
        }
        case "BG_RUN_AUTO_SYNC_ORDERS": {
          sendResponse({ ok: true, data: await runAutoOrderSync() });
          return;
        }
        case "BG_RUN_AUTO_RECONCILE": {
          sendResponse({ ok: true, data: await runAutoReconcile(message.payload?.includeBills ?? true) });
          return;
        }
        case "BG_RUN_AUTO_AUDIT": {
          sendResponse({ ok: true, data: await runAutoAudit() });
          return;
        }
        case "BG_RESOLVE_EXCEPTION": {
          await removeException(message.payload.exceptionId);
          if (liveState.phase === "paused_captcha" || liveState.phase === "paused_circuit_breaker") {
            liveState.phase = "idle";
            liveState.consecutiveFailures = 0;
            liveState.currentTaskText = "异常已清除，待命中";
            broadcastStateUpdate();
          }
          if (message.payload.resumeWave && !liveState.running) {
            void runDispatchWave();
          }
          sendResponse({ ok: true, data: liveState });
          return;
        }
        case "BG_ADMIN_LOGIN": {
          const endpointUrl = message.payload.endpointUrl.trim();
          const data = await invokeWxtzApi<{ token: string; expiresAt: number; sub: string }>(
            endpointUrl,
            "",
            "admin.login",
            {
              passcode: message.payload.passcode,
              ...(message.payload.operatorId ? { operatorId: message.payload.operatorId } : {}),
            },
          );
          await saveSettings({ endpointUrl, adminToken: data.token });
          sendResponse({ ok: true, data });
          return;
        }
        case "BG_ADMIN_CALL": {
          const settings = await loadSettings();
          const data = await invokeWxtzApi(
            settings.endpointUrl,
            settings.adminToken,
            message.payload.action,
            message.payload.params ?? {},
          );
          if (message.payload.action === "admin.listDoudianDispatchQueue" && data && typeof data === "object") {
            const todos = (data as { addressTodos?: DoudianAddressTodoItem[] }).addressTodos ?? [];
            await syncAddressTodoExceptions(todos);
          }
          sendResponse({ ok: true, data });
          return;
        }
        case "BG_GET_ACTIVE_TAB_SNAPSHOT": {
          sendResponse({ ok: true, data: await getActiveTabSnapshot() });
          return;
        }
        case "BG_ENSURE_DOUDIAN_PAGE": {
          sendResponse({ ok: true, data: await ensureDoudianPage(message.payload.pageKind, message.payload.waitReadyMs) });
          return;
        }
        case "BG_SEND_TAB_COMMAND": {
          sendResponse({ ok: true, data: await sendTabCommand(message.payload) });
          return;
        }
        default: {
          sendResponse({ ok: false, error: `未知后台指令` });
        }
      }
    } catch (err) {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  })();

  return true;
});
