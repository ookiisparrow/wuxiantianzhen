import {
  deduplicateScrapedLogistics,
  evaluateAddressDeleteLocks,
  evaluateAftersaleGuard,
  formatCstHm,
  getCstDateKey,
  validateNewAddressForm,
} from "../core/extractors.ts";
import {
  DEFAULT_COPILOT_SETTINGS,
  type ActivePageSnapshot,
  type AutopilotMode,
  type AutopilotRunState,
  type BackgroundRequest,
  type ContentCommand,
  type CopilotSettings,
  type DailyProgressRecord,
  type DoudianAddressTodoItem,
  type DoudianDispatchGroupItem,
  type ExceptionInboxItem,
  type OrderFulfillmentCard,
  type ScrapedAddressRow,
  type ScrapedShippedRow,
  type SupportedDoudianPageKind,
} from "../core/types.ts";
import {
  decodeCsvBytes,
  mapDouyinOrderRows,
  mapDouyinParcelCenterRows,
  mapDouyinRefundRows,
  mapDouyinShippingBillRows,
  parseCsvText,
  parseSpreadsheetBytes,
} from "../../../admin/src/douyinCsvParse.js";

const EXPECTED_SW_VERSION = "0.3.12";

const MODE_DESCRIPTIONS: Record<AutopilotMode, string> = {
  assist_fill: "仅填单档：自动跳页填单并过 5 重硬锁（含零退单防发锁），全绿后由你在左侧点下单。",
  confirm_countdown: "确认后发档：自动过 5 重硬锁，全绿时你只需点 1 下「立即发出」，点完自动继续并回传运单。",
  full_auto: "全自动无人档：4–9 秒拟人节拍 + 双快照 5 重硬锁全绿自动发件并回传运单，异常自动进上方收件箱。",
};

interface UiState {
  showingSettings: boolean;
  connected: boolean;
  settings: CopilotSettings;
  daily: DailyProgressRecord;
  autopilot: AutopilotRunState;
  activePage: ActivePageSnapshot | null;
  dispatchGroups: DoudianDispatchGroupItem[];
  addressTodos: DoudianAddressTodoItem[];
  fallbackOrders: unknown[];
  fallbackAftersales: unknown[];
  fallbackLogistics: unknown[];
  fallbackBills: Array<{ trackingNo: string; totalCostFen: number; lineCount: number }>;
}

const ui: UiState = {
  showingSettings: false,
  connected: false,
  settings: { ...DEFAULT_COPILOT_SETTINGS },
  daily: {
    dateKey: getCstDateKey(),
    ordersSyncedCount: 0,
    refundsBlockedCount: 0,
    shippedWaybillCount: 0,
    shippedWeaverIds: [],
  },
  autopilot: {
    running: false,
    phase: "idle",
    currentTaskText: "待命中",
    waveTotalWeavers: 0,
    waveCompletedWeavers: 0,
    waveSkippedWeavers: 0,
    consecutiveFailures: 0,
    pendingConfirm: null,
    exceptions: [],
    recentLogs: [],
    liveRefundedOrderIds: [],
  },
  activePage: null,
  dispatchGroups: [],
  addressTodos: [],
  fallbackOrders: [],
  fallbackAftersales: [],
  fallbackLogistics: [],
  fallbackBills: [],
};

function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;
function showToast(msg: string): void {
  const el = byId<HTMLDivElement>("globalToast");
  el.textContent = msg;
  el.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3000);
}

async function copyText(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`已复制${label}`);
  } catch {
    showToast(`请手动复制：${text.slice(0, 32)}`);
  }
}

async function sendBg<T = any>(req: BackgroundRequest): Promise<T> {
  const resp = await chrome.runtime.sendMessage<{ ok: boolean; data?: T; error?: string }>(req);
  if (!resp) throw new Error("后台引擎未响应，请重试");
  if (!resp.ok) throw new Error(resp.error || "操作失败");
  return resp.data as T;
}

async function callAdmin<T = any>(action: string, params: Record<string, unknown> = {}): Promise<T> {
  return sendBg<T>({ type: "BG_ADMIN_CALL", payload: { action, params } });
}

async function sendTab<T = any>(command: ContentCommand): Promise<T> {
  return sendBg<T>({ type: "BG_SEND_TAB_COMMAND", payload: command });
}

async function ensurePage(pageKind: SupportedDoudianPageKind): Promise<void> {
  await sendBg({ type: "BG_ENSURE_DOUDIAN_PAGE", payload: { pageKind } });
}

async function withBusy(btn: HTMLButtonElement | null, fn: () => Promise<void>, busyText?: string): Promise<void> {
  if (!btn) return fn();
  const prevDisabled = btn.disabled;
  const prevText = btn.textContent;
  btn.disabled = true;
  if (busyText) btn.textContent = busyText;
  try {
    await fn();
  } finally {
    btn.disabled = prevDisabled;
    if (busyText && prevText !== null) btn.textContent = prevText;
  }
}

function setSettingsVisible(show: boolean): void {
  ui.showingSettings = show;
  byId<HTMLElement>("view-cockpit").classList.toggle("active", !show);
  byId<HTMLElement>("view-settings").classList.toggle("active", show);
  byId<HTMLButtonElement>("btnOpenSettings").classList.toggle("is-active", show);
}

// ---------- Renderers ----------

function renderExceptionCard(item: ExceptionInboxItem): string {
  const cardCls = item.severity === "critical" ? "is-critical" : "is-warn";
  let actionsHtml = "";

  if (item.kind === "captcha") {
    actionsHtml = `<button class="btn-primary btn-block" type="button" data-exc-resume="${esc(item.id)}">我已划完验证，继续自动跑</button>`;
  } else if (item.kind === "refund_blocked") {
    actionsHtml = `<button class="btn-ghost btn-sm btn-block" type="button" data-exc-dismiss="${esc(item.id)}">已知晓，移出提醒</button>`;
  } else if (item.kind === "making_refund_alert") {
    actionsHtml = `
      <div class="btn-row">
        ${item.evidenceCopy ? `<button class="btn-primary btn-sm flex-1" type="button" data-copy="${esc(item.evidenceCopy)}" data-copy-label="无敏举证">一键复制无敏举证</button>` : ""}
        <button class="btn-ghost btn-sm flex-1" type="button" data-exc-dismiss="${esc(item.id)}">已处理，清除</button>
      </div>`;
  } else if (item.kind === "freight_over_limit" && item.weaverId && item.suggestedFreightFen) {
    const yuan = (item.suggestedFreightFen / 100).toFixed(2);
    actionsHtml = `
      <div class="btn-row">
        <button class="btn-ok btn-sm flex-1" type="button" data-exc-override-freight="${esc(item.id)}" data-weaver-id="${esc(item.weaverId)}" data-freight-fen="${item.suggestedFreightFen}">放行这单 ¥${yuan} 发出</button>
        <button class="btn-ghost btn-sm flex-1" type="button" data-exc-dismiss="${esc(item.id)}">先跳过</button>
      </div>`;
  } else if (item.kind === "addr_onboarding" && item.addressTodo) {
    actionsHtml = `
      <div class="stack">
        <button class="btn-primary btn-block" type="button" data-exc-fill-addr="${esc(item.id)}">1. 一键去地址库填好新址</button>
        <button class="btn-ok btn-block" type="button" data-exc-mark-synced="${esc(item.id)}" data-user-id="${esc(item.addressTodo.userId)}">2. 填完短信码保存后，标可用</button>
        <div class="btn-row">
          <button class="btn-ghost btn-sm flex-1" type="button" data-exc-price="${esc(item.id)}">查乡镇快递价</button>
          <button class="btn-ghost btn-sm flex-1" type="button" data-copy="${esc(item.addressTodo.smartFillLine)}" data-copy-label="地址整行">复制整行</button>
        </div>
      </div>`;
  } else if (item.kind === "switch_violation" || item.kind === "oversell_risk") {
    actionsHtml = `
      <div class="btn-row">
        ${item.targetPageKind ? `<button class="btn-primary btn-sm flex-1" type="button" data-exc-jump="${esc(item.targetPageKind)}">去抖店页面处理</button>` : ""}
        <button class="btn-ghost btn-sm flex-1" type="button" data-exc-dismiss="${esc(item.id)}">已处理</button>
      </div>`;
  } else {
    actionsHtml = `
      <div class="btn-row">
        ${item.weaverId ? `<button class="btn-primary btn-sm flex-1" type="button" data-exc-retry-weaver="${esc(item.id)}" data-weaver-id="${esc(item.weaverId)}">重试这位</button>` : `<button class="btn-primary btn-sm flex-1" type="button" data-exc-resume="${esc(item.id)}">恢复自动跑</button>`}
        <button class="btn-ghost btn-sm flex-1" type="button" data-exc-dismiss="${esc(item.id)}">先跳过</button>
      </div>`;
  }

  return `
    <div class="row-card ${cardCls}">
      <div class="row-head">
        <span class="row-title">${esc(item.title)}</span>
        <span class="pill ${item.severity === "critical" ? "pill-danger" : "pill-warn"}">${item.severity === "critical" ? "必处理" : "待拍板"}</span>
      </div>
      <div class="row-meta">${esc(item.detail)}</div>
      ${actionsHtml}
    </div>`;
}

function renderAll(): void {
  const pill = byId<HTMLSpanElement>("engineStatusPill");
  const sub = byId<HTMLDivElement>("engineSubLabel");
  const excCount = ui.autopilot.exceptions.length;

  if (!ui.connected) {
    pill.textContent = "未登录";
    pill.className = "pill pill-warn";
    sub.textContent = "请点右上角「设置」输入运营口令连接后台";
  } else if (ui.autopilot.phase === "paused_captcha" || ui.autopilot.phase === "paused_circuit_breaker") {
    pill.textContent = "已暂停";
    pill.className = "pill pill-danger";
    sub.textContent = "遇异常已安全停机，请处理下方红色提醒";
  } else if (ui.autopilot.running) {
    pill.textContent = "执行中";
    pill.className = "pill pill-ok";
    sub.textContent = ui.autopilot.currentTaskText;
  } else if (excCount > 0) {
    pill.textContent = `${excCount} 项待处理`;
    pill.className = "pill pill-warn";
    sub.textContent = `自动守护中 · 下次定时发件 ${ui.settings.dispatchTimeCst}`;
  } else {
    pill.textContent = ui.settings.autopilotEnabled ? "自动运行中" : "已暂停定时";
    pill.className = ui.settings.autopilotEnabled ? "pill pill-ok" : "pill pill-muted";
    sub.textContent = `下次自动发件 ${ui.settings.dispatchTimeCst} · 每 ${ui.settings.orderSyncIntervalMin} 分钟静默滤废单`;
  }

  // 1. Exception Inbox vs Serene 0-exception bar
  const emptyBar = byId<HTMLDivElement>("exceptionEmptyBar");
  const excCard = byId<HTMLDivElement>("exceptionInboxCard");
  if (excCount === 0) {
    emptyBar.classList.remove("hidden");
    excCard.classList.add("hidden");
  } else {
    emptyBar.classList.add("hidden");
    excCard.classList.remove("hidden");
    byId<HTMLHeadingElement>("exceptionInboxTitle").textContent = `需要你处理（${excCount} 件）`;
    byId<HTMLDivElement>("exceptionList").innerHTML = ui.autopilot.exceptions.map(renderExceptionCard).join("");
  }

  // 2. Pending Confirm card (`assist_fill` or `confirm_countdown`)
  const confirmCard = byId<HTMLDivElement>("pendingConfirmCard");
  const pc = ui.autopilot.pendingConfirm;
  if (pc) {
    confirmCard.classList.remove("hidden");
    const freightTxt = pc.estimatedFreightFen !== null ? `¥${(pc.estimatedFreightFen / 100).toFixed(2)}` : "未出价";
    byId<HTMLDivElement>("pendingConfirmMeta").innerHTML =
      `<div><strong>${esc(pc.alias)}</strong>（${pc.packageCount} 包 · 短码 <code>${esc(pc.weaverNo)}</code>）</div>` +
      `<div class="row-meta">快递：${esc(pc.carrierText)} · 预估运费：<strong>${freightTxt}</strong> · 0 退货/退款</div>`;
    byId<HTMLButtonElement>("btnConfirmSubmit").textContent =
      ui.settings.autopilotMode === "assist_fill" ? "已在左侧点完下单，继续下一位 →" : "立即发出并继续下一位 →";
  } else {
    confirmCard.classList.add("hidden");
  }

  // 3. Mode switch & metrics
  byId<HTMLInputElement>("chkAutopilotSchedule").checked = ui.settings.autopilotEnabled;
  document.querySelectorAll<HTMLButtonElement>("#modeSelector .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === ui.settings.autopilotMode);
  });
  byId<HTMLDivElement>("modeDescText").textContent = MODE_DESCRIPTIONS[ui.settings.autopilotMode];

  const remainingGroups = ui.dispatchGroups;
  const remainingPkgs = remainingGroups.reduce((s, g) => s + g.packageCount, 0);
  byId<HTMLDivElement>("metricPending").textContent = `${remainingGroups.length} 人 / ${remainingPkgs} 包`;
  byId<HTMLDivElement>("metricOrders").textContent = `${ui.daily.ordersSyncedCount} / 拦 ${ui.daily.refundsBlockedCount}`;
  byId<HTMLDivElement>("metricWaybills").textContent = `${ui.daily.shippedWaybillCount} 个`;
  byId<HTMLDivElement>("metricReconcile").textContent = ui.daily.parcelsAt
    ? `${formatCstHm(ui.daily.parcelsAt)} 已同步 ✓`
    : `待 ${ui.settings.reconcileTimeCst}`;

  byId<HTMLDivElement>("liveRunLine").textContent = ui.autopilot.running
    ? ui.autopilot.currentTaskText
    : `待命中 · 实时锁定 ${ui.autopilot.liveRefundedOrderIds.length} 笔退单严禁发件 · 下次发件 ${ui.settings.dispatchTimeCst}`;

  const runBtn = byId<HTMLButtonElement>("btnRunWaveNow");
  const stopBtn = byId<HTMLButtonElement>("btnStopWaveNow");
  runBtn.disabled = ui.autopilot.running || !ui.connected;
  runBtn.textContent = ui.autopilot.running ? "正在执行自动发件…" : "立即跑一轮自动发件";
  stopBtn.classList.toggle("hidden", !ui.autopilot.running);

  // 4. Logs drawer
  byId<HTMLElement>("logsDrawerSummary").textContent = `查看运行日志（${ui.autopilot.recentLogs.length} 条）`;
  const logBox = byId<HTMLDivElement>("autopilotLogList");
  logBox.innerHTML = ui.autopilot.recentLogs.length
    ? ui.autopilot.recentLogs
        .map(
          (l) =>
            `<div class="log-row lvl-${l.level}"><span class="log-tag">[${formatCstHm(l.ts)} ${l.layer}]</span><span>${esc(l.text)}</span></div>`,
        )
        .join("")
    : `<div class="empty">暂无运行记录。</div>`;
}

// ---------- State Hydration ----------

function fillSettingsForm(): void {
  const s = ui.settings;
  byId<HTMLInputElement>("setEndpoint").value = s.endpointUrl;
  byId<HTMLTextAreaElement>("setJwt").value = s.adminToken;
  byId<HTMLInputElement>("setShopId").value = s.doudianShopId;
  byId<HTMLInputElement>("setMaxFreightYuan").value = (s.maxFreightFen / 100).toFixed(2);
  byId<HTMLInputElement>("setPrimaryCarrier").value = s.primaryCarrier;
  byId<HTMLInputElement>("setFallbackCarrier").value = s.fallbackCarrier;
  byId<HTMLInputElement>("setDispatchTime").value = s.dispatchTimeCst;
  byId<HTMLInputElement>("setReconcileTime").value = s.reconcileTimeCst;
  byId<HTMLInputElement>("setSyncInterval").value = String(s.orderSyncIntervalMin);
  byId<HTMLInputElement>("setFailLimit").value = String(s.consecutiveFailLimit);
  byId<HTMLInputElement>("setMinPaceSec").value = String(Math.round(s.minPaceDelayMs / 1000));
  byId<HTMLInputElement>("setMaxPaceSec").value = String(Math.round(s.maxPaceDelayMs / 1000));
  byId<HTMLInputElement>("setL1Url").value = s.l1FastModelUrl;
  byId<HTMLInputElement>("setL1Key").value = s.l1FastModelKey;
  byId<HTMLInputElement>("setL1Conf").value = String(s.l1MinConfidence);
  byId<HTMLInputElement>("setL2Url").value = s.l2SlowModelUrl;
  byId<HTMLInputElement>("setL2Key").value = s.l2SlowModelKey;
  byId<HTMLInputElement>("setWebhookUrl").value = s.alertWebhookUrl;
}

async function refreshAllState(pullBackendQueue = true): Promise<void> {
  ui.settings = await sendBg<CopilotSettings>({ type: "BG_GET_SETTINGS" });
  try {
    ui.daily = await sendBg<DailyProgressRecord>({ type: "BG_GET_DAILY_PROGRESS" });
    ui.autopilot = await sendBg<AutopilotRunState>({ type: "BG_GET_AUTOPILOT_STATE" });
    if (ui.autopilot.swVersion !== EXPECTED_SW_VERSION && typeof chrome !== "undefined" && chrome.runtime?.reload) {
      const guardKey = `wxtz_sw_reloaded_${EXPECTED_SW_VERSION}`;
      if (!sessionStorage.getItem(guardKey)) {
        sessionStorage.setItem(guardKey, "1");
        chrome.runtime.reload();
        return;
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("未知后台指令") && typeof chrome !== "undefined" && chrome.runtime?.reload) {
      const guardKey = `wxtz_sw_reloaded_${EXPECTED_SW_VERSION}`;
      if (!sessionStorage.getItem(guardKey)) {
        sessionStorage.setItem(guardKey, "1");
        chrome.runtime.reload();
        return;
      }
    }
  }

  if (pullBackendQueue) {
    try {
      const q = await callAdmin<{ groups: DoudianDispatchGroupItem[]; addressTodos: DoudianAddressTodoItem[] }>(
        "admin.listDoudianDispatchQueue",
        { doudianShopId: ui.settings.doudianShopId },
      );
      ui.connected = true;
      ui.dispatchGroups = q.groups ?? [];
      ui.addressTodos = q.addressTodos ?? [];
      ui.autopilot = await sendBg<AutopilotRunState>({ type: "BG_GET_AUTOPILOT_STATE" });
    } catch {
      ui.connected = false;
      ui.dispatchGroups = [];
      ui.addressTodos = [];
    }
  }

  fillSettingsForm();
  renderAll();
}

// ---------- Events: Topbar & Mode ----------

byId<HTMLButtonElement>("btnOpenSettings").addEventListener("click", () => setSettingsVisible(!ui.showingSettings));
byId<HTMLButtonElement>("btnBackFromSettings").addEventListener("click", () => setSettingsVisible(false));
byId<HTMLButtonElement>("btnRefreshAll").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    await refreshAllState(true);
    showToast("已刷新最新待发与异常状态");
  }),
);

byId<HTMLDivElement>("modeSelector").addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-mode]");
  const mode = btn?.dataset.mode as AutopilotMode | undefined;
  if (!mode) return;
  void (async () => {
    ui.settings = await sendBg<CopilotSettings>({ type: "BG_SAVE_SETTINGS", payload: { autopilotMode: mode } });
    renderAll();
    showToast(mode === "full_auto" ? "已切换为「全自动无人」档（5 重硬锁 + 双快照保护）" : `已切换为「${btn!.textContent}」档`);
  })();
});

byId<HTMLInputElement>("chkAutopilotSchedule").addEventListener("change", (e) => {
  const enabled = (e.currentTarget as HTMLInputElement).checked;
  void (async () => {
    ui.settings = await sendBg<CopilotSettings>({ type: "BG_SAVE_SETTINGS", payload: { autopilotEnabled: enabled } });
    renderAll();
    showToast(enabled ? "已开启后台定时自动守护" : "已暂停定时守护（仍可手动触发）");
  })();
});

// ---------- Events: Run Wave, Stop & Pending Confirm ----------

byId<HTMLButtonElement>("btnRunWaveNow").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    try {
      const res = await sendBg<{ ok: boolean; summary: string }>({ type: "BG_RUN_DISPATCH_WAVE" });
      showToast(res.summary);
      await refreshAllState(true);
    } catch (err) {
      showToast(`⛔ ${err instanceof Error ? err.message : String(err)}`);
      await refreshAllState(false);
    }
  }),
);

byId<HTMLButtonElement>("btnStopWaveNow").addEventListener("click", () => {
  void sendBg({ type: "BG_STOP_AUTOPILOT" }).then(() => refreshAllState(false));
});

byId<HTMLButtonElement>("btnConfirmSubmit").addEventListener("click", () => {
  void sendBg({ type: "BG_CONFIRM_PENDING_DISPATCH", payload: { decision: "submit" } });
});
byId<HTMLButtonElement>("btnConfirmSkip").addEventListener("click", () => {
  void sendBg({ type: "BG_CONFIRM_PENDING_DISPATCH", payload: { decision: "skip" } });
});
byId<HTMLButtonElement>("btnConfirmAbort").addEventListener("click", () => {
  void sendBg({ type: "BG_STOP_AUTOPILOT" });
});

// ---------- Events: Exception Inbox (1-Click Human Resolution) ----------

document.addEventListener("click", (e) => {
  const copyBtn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-copy]");
  if (copyBtn?.dataset.copy !== undefined) {
    void copyText(copyBtn.dataset.copy, copyBtn.dataset.copyLabel || "内容");
  }
});

byId<HTMLDivElement>("exceptionList").addEventListener("click", (e) => {
  const target = e.target as HTMLElement;

  const dismissBtn = target.closest<HTMLButtonElement>("[data-exc-dismiss]");
  if (dismissBtn?.dataset.excDismiss) {
    const id = dismissBtn.dataset.excDismiss;
    void withBusy(dismissBtn, async () => {
      await sendBg({ type: "BG_RESOLVE_EXCEPTION", payload: { exceptionId: id } });
      await refreshAllState(false);
    });
    return;
  }

  const resumeBtn = target.closest<HTMLButtonElement>("[data-exc-resume]");
  if (resumeBtn?.dataset.excResume) {
    const id = resumeBtn.dataset.excResume;
    void withBusy(resumeBtn, async () => {
      await sendBg({ type: "BG_RESOLVE_EXCEPTION", payload: { exceptionId: id, resumeWave: true } });
      await refreshAllState(false);
    });
    return;
  }

  const overrideBtn = target.closest<HTMLButtonElement>("[data-exc-override-freight]");
  if (overrideBtn?.dataset.excOverrideFreight) {
    const id = overrideBtn.dataset.excOverrideFreight;
    const weaverId = overrideBtn.dataset.weaverId!;
    const freightFen = Number(overrideBtn.dataset.freightFen);
    void withBusy(overrideBtn, async () => {
      await sendBg({ type: "BG_RESOLVE_EXCEPTION", payload: { exceptionId: id } });
      const res = await sendBg<{ summary: string }>({
        type: "BG_RUN_DISPATCH_WAVE",
        payload: { singleWeaverId: weaverId, overrideMaxFreightFen: freightFen },
      });
      showToast(res.summary);
      await refreshAllState(true);
    });
    return;
  }

  const retryBtn = target.closest<HTMLButtonElement>("[data-exc-retry-weaver]");
  if (retryBtn?.dataset.excRetryWeaver) {
    const id = retryBtn.dataset.excRetryWeaver;
    const weaverId = retryBtn.dataset.weaverId!;
    void withBusy(retryBtn, async () => {
      await sendBg({ type: "BG_RESOLVE_EXCEPTION", payload: { exceptionId: id } });
      const res = await sendBg<{ summary: string }>({
        type: "BG_RUN_DISPATCH_WAVE",
        payload: { singleWeaverId: weaverId },
      });
      showToast(res.summary);
      await refreshAllState(true);
    });
    return;
  }

  const jumpBtn = target.closest<HTMLButtonElement>("[data-exc-jump]");
  if (jumpBtn?.dataset.excJump) {
    const kind = jumpBtn.dataset.excJump as SupportedDoudianPageKind;
    void withBusy(jumpBtn, () => ensurePage(kind));
    return;
  }

  const fillAddrBtn = target.closest<HTMLButtonElement>("[data-exc-fill-addr]");
  if (fillAddrBtn?.dataset.excFillAddr) {
    const exc = ui.autopilot.exceptions.find((x) => x.id === fillAddrBtn.dataset.excFillAddr);
    const todo = exc?.addressTodo;
    if (!todo?.address) {
      showToast("该织女尚未在小程序填写家庭地址");
      return;
    }
    const check = validateNewAddressForm({
      alias: todo.doudianAddressAlias,
      contactPhone: todo.address.contactPhone,
      province: todo.address.province,
      city: todo.address.city,
      district: todo.address.district,
      detail: todo.address.detail,
      aftersaleRemark: "",
    });
    if (!check.valid) {
      showToast(`⛔ 格式不合规：${check.errors[0]}`);
      return;
    }
    void withBusy(
      fillAddrBtn,
      async () => {
        await ensurePage("address_list");
        const res = await sendTab<{ filledFields: string[] }>({
          type: "P1_FILL_NEW_ADDRESS_MODAL",
          payload: {
            alias: todo.doudianAddressAlias,
            contactPhone: todo.address!.contactPhone,
            province: todo.address!.province,
            city: todo.address!.city,
            district: todo.address!.district,
            detail: todo.address!.detail,
            smartFillLine: todo.smartFillLine,
            autoOpenModal: true,
          },
        });
        showToast(
          res.filledFields.length
            ? `✅ 已填好（${res.filledFields.join("、")}），请在左侧填短信码并保存！`
            : "已打开地址库，请先点左侧「新建地址」再点一次自动填表",
        );
      },
      "正在自动跳页填表…",
    );
    return;
  }

  const priceBtn = target.closest<HTMLButtonElement>("[data-exc-price]");
  if (priceBtn?.dataset.excPrice) {
    const exc = ui.autopilot.exceptions.find((x) => x.id === priceBtn.dataset.excPrice);
    const addr = exc?.addressTodo?.address;
    if (!addr) return;
    void withBusy(priceBtn, async () => {
      await ensurePage("price_inquiry");
      const res = await sendTab<{ filled: boolean; queryText: string }>({
        type: "P1_FILL_PRICE_INQUIRY",
        payload: { province: addr.province, city: addr.city, district: addr.district },
      });
      showToast(res.filled ? `已填入查询地区：${res.queryText}` : `已打开查价页，请查 ${res.queryText}`);
    });
    return;
  }

  const syncBtn = target.closest<HTMLButtonElement>("[data-exc-mark-synced]");
  if (syncBtn?.dataset.excMarkSynced) {
    const id = syncBtn.dataset.excMarkSynced;
    const userId = syncBtn.dataset.userId!;
    void withBusy(syncBtn, async () => {
      await callAdmin("admin.syncWeaverDoudianAddress", {
        userId,
        state: "synced",
        doudianShopId: ui.settings.doudianShopId,
      });
      await sendBg({ type: "BG_RESOLVE_EXCEPTION", payload: { exceptionId: id } });
      showToast("✅ 已标记可用！该织女即刻可接抖店单");
      await refreshAllState(true);
    });
  }
});

// ---------- Events: Emergency Manual Tools & CSV/.xlsx Fallback ----------

byId<HTMLButtonElement>("btnManualSyncOrders").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    const out = byId<HTMLDivElement>("manualToolResult");
    try {
      const res = await sendBg<{ summary: string }>({ type: "BG_RUN_AUTO_SYNC_ORDERS" });
      out.textContent = res.summary;
      await refreshAllState(true);
    } catch (err) {
      out.textContent = `⛔ ${err instanceof Error ? err.message : String(err)}`;
    }
  }),
);

byId<HTMLButtonElement>("btnManualReconcile").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    const out = byId<HTMLDivElement>("manualToolResult");
    try {
      const res = await sendBg<{ summary: string }>({ type: "BG_RUN_AUTO_RECONCILE", payload: { includeBills: true } });
      out.textContent = `✅ ${res.summary}`;
      await refreshAllState(true);
    } catch (err) {
      out.textContent = `⛔ ${err instanceof Error ? err.message : String(err)}`;
    }
  }),
);

byId<HTMLButtonElement>("btnManualAudit").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    const out = byId<HTMLDivElement>("manualToolResult");
    try {
      const res = await sendBg<{ violations: number }>({ type: "BG_RUN_AUTO_AUDIT" });
      out.textContent = res.violations === 0 ? "✅ 开关与在架库存全部安全！" : `⚠️ 检出 ${res.violations} 项风险，已推送到上方异常收件箱。`;
      await refreshAllState(false);
    } catch (err) {
      out.textContent = `⛔ ${err instanceof Error ? err.message : String(err)}`;
    }
  }),
);

byId<HTMLButtonElement>("btnManualCaptureShipped").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    const out = byId<HTMLDivElement>("manualToolResult");
    try {
      await ensurePage("online_post");
      await sendTab({ type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "shipped" } });
      const scraped = await sendTab<{ rows: ScrapedShippedRow[] }>({ type: "P0_SCRAPE_SHIPPED_WAYBILLS" });
      const deduped = deduplicateScrapedLogistics(scraped.rows);
      if (deduped.rows.length === 0) {
        out.textContent = "⚠️ 「已寄件」当前未读到运单号。";
        return;
      }
      const res = await callAdmin<{ pickupScheduledUpdated: number; shippedUpdated: number }>(
        "admin.importDouyinLogistics",
        { rows: deduped.rows },
      );
      out.textContent = `✅ 已回传 ${deduped.rows.length} 个运单（待揽 ${res.pickupScheduledUpdated}、实揽 ${res.shippedUpdated}）。`;
      await refreshAllState(true);
    } catch (err) {
      out.textContent = `⛔ ${err instanceof Error ? err.message : String(err)}`;
    }
  }),
);

byId<HTMLButtonElement>("btnCheckDeleteLocks").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    const reportEl = byId<HTMLDivElement>("deleteLockReport");
    const targetWeaverNo = byId<HTMLInputElement>("deleteLockWeaverNo").value.trim().toUpperCase();
    if (!targetWeaverNo) {
      showToast("请先输入织女短码");
      return;
    }
    try {
      await ensurePage("address_list");
      const scraped = await sendTab<{ rows: ScrapedAddressRow[] }>({ type: "P1_SCRAPE_ADDRESS_BOOK" });
      const inFlight = ui.dispatchGroups.find((g) => g.weaverNo.toUpperCase() === targetWeaverNo)?.packageCount ?? 0;
      const report = evaluateAddressDeleteLocks({
        targetWeaverNo,
        inFlightPackageCount: inFlight,
        rows: scraped.rows,
      });
      const banner = report.safeToDelete
        ? `<div class="alert-banner alert-ok">✅ 3 把安全锁全绿！可先去后台冷降级再手工删除。</div>`
        : `<div class="alert-banner alert-danger">⛔ 禁止删除！触发安全锁拦截。</div>`;
      reportEl.innerHTML =
        banner +
        report.locks
          .map(
            (l) =>
              `<div class="row-card ${l.passed ? "is-ok-card" : "is-critical"}"><div class="row-head"><span class="row-title">${esc(l.label)}</span><span class="pill ${l.passed ? "pill-ok" : "pill-danger"}">${l.passed ? "安全" : "拦截"}</span></div><div class="row-meta">${esc(l.detail)}</div></div>`,
          )
          .join("");
    } catch (err) {
      reportEl.innerHTML = `<div class="alert-banner alert-danger">⛔ ${esc(err instanceof Error ? err.message : String(err))}</div>`;
    }
  }),
);

byId<HTMLButtonElement>("btnLookupOrder").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    const id = byId<HTMLInputElement>("manualOrderIdInput").value.trim();
    if (!id) return;
    const box = byId<HTMLDivElement>("singleOrderResult");
    try {
      const card = await callAdmin<OrderFulfillmentCard>("admin.lookupOrderFulfillmentCard", { externalOrderId: id });
      const guard = evaluateAftersaleGuard(card);
      const copyStr = [
        `订单号：${card.externalOrderId}`,
        `包裹号：${card.packageId ?? "-"}`,
        `状态：${card.packageStatus ?? "-"}`,
        `织女短码：${card.weaverNo ?? "-"}`,
        card.bagQrCode ? `唯一袋码：${card.bagQrCode}` : "",
        card.trackingNo ? `运单号：${card.trackingNo}` : "",
      ]
        .filter(Boolean)
        .join(" | ");
      box.innerHTML =
        `<div class="alert-banner ${guard.severity === "danger" ? "alert-danger" : guard.severity === "safe" ? "alert-ok" : "alert-warn"}">${esc(guard.headline)}</div>` +
        `<div class="row-card">${guard.bullets.map((b) => `<div class="row-meta">• ${esc(b)}</div>`).join("")}${card.found ? `<button class="btn-ghost btn-sm" type="button" data-copy="${esc(copyStr)}" data-copy-label="无敏举证">复制无敏举证</button>` : ""}</div>`;
    } catch (err) {
      box.innerHTML = `<div class="alert-banner alert-danger">⛔ ${esc(err instanceof Error ? err.message : String(err))}</div>`;
    }
  }),
);

byId<HTMLInputElement>("fileOrders").addEventListener("change", async (e) => {
  const file = (e.currentTarget as HTMLInputElement).files?.[0];
  if (!file) return;
  const out = byId<HTMLDivElement>("fallbackResult");
  const mapped = mapDouyinOrderRows(parseCsvText(decodeCsvBytes(new Uint8Array(await file.arrayBuffer()))));
  if (mapped.errors.length) {
    out.textContent = `⛔ 订单表错误：${mapped.errors.slice(0, 3).join("；")}`;
    return;
  }
  ui.fallbackOrders = mapped.rows;
  out.textContent = `✅ 已加载订单表：${mapped.rows.length} 条。`;
});

byId<HTMLInputElement>("fileAftersales").addEventListener("change", async (e) => {
  const file = (e.currentTarget as HTMLInputElement).files?.[0];
  if (!file) return;
  const out = byId<HTMLDivElement>("fallbackResult");
  const mapped = mapDouyinRefundRows(parseCsvText(decodeCsvBytes(new Uint8Array(await file.arrayBuffer()))));
  if (mapped.errors.length) {
    out.textContent = `⛔ 售后表错误：${mapped.errors.slice(0, 3).join("；")}`;
    return;
  }
  ui.fallbackAftersales = mapped.rows;
  out.textContent = `✅ 已加载售后表：${mapped.rows.length} 条。`;
});

byId<HTMLButtonElement>("btnCommitCsvFallback").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    const out = byId<HTMLDivElement>("fallbackResult");
    try {
      const res = await callAdmin<any>("admin.commitDouyinCsv", {
        orderRows: ui.fallbackOrders,
        ...(ui.fallbackAftersales.length > 0 ? { refundRows: ui.fallbackAftersales } : {}),
        confirmZeroRefundsToday: byId<HTMLInputElement>("chkZeroRefund").checked,
        doudianShopId: ui.settings.doudianShopId,
      });
      out.textContent = `✅ 表格入库完成：新增 ${res.createdPackages} 单，拦退 ${res.cancelledPreMake} 单。`;
      await refreshAllState(true);
    } catch (err) {
      out.textContent = `⛔ ${err instanceof Error ? err.message : String(err)}`;
    }
  }),
);

byId<HTMLInputElement>("fileParcelXlsx").addEventListener("change", async (e) => {
  const file = (e.currentTarget as HTMLInputElement).files?.[0];
  if (!file) return;
  const out = byId<HTMLDivElement>("fallbackResult");
  const mapped = mapDouyinParcelCenterRows(await parseSpreadsheetBytes(await file.arrayBuffer()));
  if (mapped.errors.length) {
    out.textContent = `⛔ 包裹表错误：${mapped.errors.slice(0, 3).join("；")}`;
    return;
  }
  ui.fallbackLogistics = mapped.rows;
  out.textContent = `✅ 已解析包裹表：${mapped.rows.length} 单。`;
});

byId<HTMLInputElement>("fileBillXlsx").addEventListener("change", async (e) => {
  const file = (e.currentTarget as HTMLInputElement).files?.[0];
  if (!file) return;
  const out = byId<HTMLDivElement>("fallbackResult");
  const mapped = mapDouyinShippingBillRows(await parseSpreadsheetBytes(await file.arrayBuffer()));
  if (mapped.errors.length) {
    out.textContent = `⛔ 账单表错误：${mapped.errors.slice(0, 3).join("；")}`;
    return;
  }
  ui.fallbackBills = mapped.bills;
  out.textContent = `✅ 已解析账单表：${mapped.bills.length} 笔。`;
});

byId<HTMLButtonElement>("btnPushLogistics").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    const out = byId<HTMLDivElement>("fallbackResult");
    if (ui.fallbackLogistics.length === 0) {
      out.textContent = "⚠️ 请先选择包裹中心 .xlsx 文件。";
      return;
    }
    const res = await callAdmin<any>("admin.importDouyinLogistics", { rows: ui.fallbackLogistics });
    out.textContent = `✅ 表格回流：待揽 ${res.pickupScheduledUpdated}、实揽 ${res.shippedUpdated}、签收 ${res.signedUpdated}。`;
    await refreshAllState(true);
  }),
);

byId<HTMLButtonElement>("btnPushBills").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    const out = byId<HTMLDivElement>("fallbackResult");
    if (ui.fallbackBills.length === 0) {
      out.textContent = "⚠️ 请先选择寄件账单 .xlsx 文件。";
      return;
    }
    const res = await callAdmin<{ updatedCount: number }>("admin.reconcileDouyinShippingBills", {
      bills: ui.fallbackBills.map((b) => ({ trackingNo: b.trackingNo, totalCostFen: b.totalCostFen })),
    });
    out.textContent = `✅ 运费回填完成：更新 ${res.updatedCount} 笔。`;
  }),
);

// ---------- Events: Settings ----------

byId<HTMLButtonElement>("btnPasscodeLogin").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    const out = byId<HTMLDivElement>("settingsResult");
    const endpointUrl = byId<HTMLInputElement>("setEndpoint").value.trim();
    const passcode = byId<HTMLInputElement>("setPasscode").value.trim();
    if (!endpointUrl || !passcode) {
      out.textContent = "⚠️ 请填写后台地址与运营口令";
      return;
    }
    try {
      const res = await sendBg<{ token: string }>({
        type: "BG_ADMIN_LOGIN",
        payload: { endpointUrl, passcode },
      });
      byId<HTMLTextAreaElement>("setJwt").value = res.token;
      byId<HTMLInputElement>("setPasscode").value = "";
      out.textContent = "✅ 登录成功，正在返回驾驶舱…";
      await refreshAllState(true);
      setTimeout(() => setSettingsVisible(false), 500);
    } catch (err) {
      out.textContent = `⛔ 登录失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }),
);

byId<HTMLButtonElement>("btnSaveSettings").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    const out = byId<HTMLDivElement>("settingsResult");
    const yuan = Number.parseFloat(byId<HTMLInputElement>("setMaxFreightYuan").value || "6");
    const minSec = Number.parseFloat(byId<HTMLInputElement>("setMinPaceSec").value || "4");
    const maxSec = Number.parseFloat(byId<HTMLInputElement>("setMaxPaceSec").value || "9");
    ui.settings = await sendBg<CopilotSettings>({
      type: "BG_SAVE_SETTINGS",
      payload: {
        endpointUrl: byId<HTMLInputElement>("setEndpoint").value.trim(),
        adminToken: byId<HTMLTextAreaElement>("setJwt").value.trim(),
        doudianShopId: byId<HTMLInputElement>("setShopId").value.trim() || "D1",
        maxFreightFen: Number.isFinite(yuan) && yuan > 0 ? Math.round(yuan * 100) : 600,
        primaryCarrier: byId<HTMLInputElement>("setPrimaryCarrier").value.trim(),
        fallbackCarrier: byId<HTMLInputElement>("setFallbackCarrier").value.trim(),
        dispatchTimeCst: byId<HTMLInputElement>("setDispatchTime").value.trim() || "15:30",
        reconcileTimeCst: byId<HTMLInputElement>("setReconcileTime").value.trim() || "09:30",
        orderSyncIntervalMin: Number.parseInt(byId<HTMLInputElement>("setSyncInterval").value || "30", 10),
        consecutiveFailLimit: Number.parseInt(byId<HTMLInputElement>("setFailLimit").value || "2", 10),
        minPaceDelayMs: Math.max(1500, Math.round(minSec * 1000)),
        maxPaceDelayMs: Math.max(2500, Math.round(maxSec * 1000)),
        l1FastModelUrl: byId<HTMLInputElement>("setL1Url").value.trim(),
        l1FastModelKey: byId<HTMLInputElement>("setL1Key").value.trim(),
        l1MinConfidence: Number.parseFloat(byId<HTMLInputElement>("setL1Conf").value || "0.95"),
        l2SlowModelUrl: byId<HTMLInputElement>("setL2Url").value.trim(),
        l2SlowModelKey: byId<HTMLInputElement>("setL2Key").value.trim(),
        alertWebhookUrl: byId<HTMLInputElement>("setWebhookUrl").value.trim(),
      },
    });
    out.textContent = "✅ 全部设置已保存并同步定时计划。";
    await refreshAllState(true);
  }),
);

byId<HTMLButtonElement>("btnTestConnection").addEventListener("click", (e) =>
  withBusy(e.currentTarget as HTMLButtonElement, async () => {
    const out = byId<HTMLDivElement>("settingsResult");
    try {
      const ov = await callAdmin<{ doudianDispatchGroups?: unknown[]; doudianAddressTodos?: unknown[] }>(
        "admin.overview",
      );
      out.textContent = `✅ 连接正常：待发织女 ${ov.doudianDispatchGroups?.length ?? 0} 位，待录址 ${ov.doudianAddressTodos?.length ?? 0} 人。`;
      await refreshAllState(true);
    } catch (err) {
      out.textContent = `⛔ 连接失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }),
);

// Live background push updates
if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg: { type?: string }) => {
    if (msg?.type === "SP_STATE_UPDATED") {
      void refreshAllState(false);
    }
  });
}

// ---------- Boot ----------
void (async () => {
  await refreshAllState(true);
  if (!ui.connected) setSettingsVisible(true);
})();
