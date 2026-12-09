import {
  decodeCsvBytes, mapDouyinOrderRows, mapDouyinParcelCenterRows, mapDouyinRefundRows,
  mapDouyinShippingBillRows, parseCsvText, parseSpreadsheetBytes,
} from "../../../admin/src/douyinCsvParse.js";
import { isAllowedExternalEndpointUrl, isLocalhostEndpointUrl, stripInternalErrorPrefix } from "../core/autonomy.ts";
import { deduplicateScrapedLogistics, evaluateAddressDeleteLocks, evaluateAftersaleGuard, validateNewAddressForm } from "../core/extractors.ts";
import type {
  AutopilotMode, AutopilotRunState, ContentCommand, CopilotSettings,
  DailyProgressRecord, DoudianAddressTodoItem, DoudianDispatchGroupItem, OrderFulfillmentCard,
  ScrapedAddressRow, ScrapedShippedRow, SupportedDoudianPageKind,
} from "../core/types.ts";
import type { CopilotBackgroundRequest } from "../background/serviceWorker.ts";
import {
  byId, esc, fillSettingsForm, readSettingsFieldValue, renderAll, renderSettingsFields, ui,
} from "./renderCockpit.ts";

let toastTimer: ReturnType<typeof setTimeout> | null = null;
function showToast(msg: string): void {
  const el = byId<HTMLDivElement>("globalToast");
  el.textContent = msg;
  el.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
}

async function sendBg<T = any>(req: CopilotBackgroundRequest): Promise<T> {
  const resp = await chrome.runtime.sendMessage<{ ok: boolean; data?: T; error?: string }>(req);
  if (!resp) throw new Error("后台引擎未响应，请重试");
  if (!resp.ok) throw new Error(resp.error || "操作失败");
  return resp.data as T;
}

const callAdmin = <T = any>(action: string, params: Record<string, unknown> = {}) =>
  sendBg<T>({ type: "BG_ADMIN_CALL", payload: { action, params } });
const sendTab = <T = any>(command: ContentCommand, tabId?: number) =>
  sendBg<T>({ type: "BG_SEND_TAB_COMMAND", payload: command, ...(tabId !== undefined ? { tabId } : {}) });
const ensurePage = async (pageKind: SupportedDoudianPageKind, tabId?: number) =>
  (await sendBg<{ tabId: number }>({ type: "BG_ENSURE_DOUDIAN_PAGE", payload: { pageKind, ...(tabId !== undefined ? { tabId } : {}) } })).tabId;

async function runAction(
  btn: HTMLButtonElement | null,
  fn: () => Promise<void>,
  opts?: { busyText?: string; resultEl?: HTMLElement | null; errorPrefix?: string },
): Promise<void> {
  const prevDisabled = btn?.disabled ?? false;
  const prevText = btn?.textContent ?? null;
  if (btn) { btn.disabled = true; if (opts?.busyText) btn.textContent = opts.busyText; }
  try {
    await fn();
  } catch (err) {
    const cleanErr = stripInternalErrorPrefix(err instanceof Error ? err.message : String(err));
    const msg = `${opts?.errorPrefix ?? "⛔ "}${cleanErr}`;
    if (opts?.resultEl) opts.resultEl.textContent = msg; else showToast(msg);
  } finally {
    if (btn) { btn.disabled = prevDisabled; if (opts?.busyText && prevText !== null) btn.textContent = prevText; }
  }
}

function setSettingsVisible(show: boolean): void {
  ui.showingSettings = show;
  byId<HTMLElement>("view-cockpit").classList.toggle("active", !show);
  byId<HTMLElement>("view-settings").classList.toggle("active", show);
  byId<HTMLButtonElement>("btnOpenSettings").classList.toggle("is-active", show);
  if (show) fillSettingsForm();
  window.scrollTo(0, 0);
}

function reloadOnceOnVersionMismatch(expectedVersion: string): boolean {
  if (typeof chrome === "undefined" || !chrome.runtime?.reload) return false;
  const guardKey = `wxtz_sw_reloaded_${expectedVersion}`;
  if (sessionStorage.getItem(guardKey)) return false;
  sessionStorage.setItem(guardKey, "1");
  chrome.runtime.reload();
  return true;
}

async function refreshAllState(pullBackendQueue = true): Promise<void> {
  const expectedVersion = chrome?.runtime?.getManifest?.()?.version?.trim() || "0.4.2";
  const wasRunning = ui.autopilot.running;
  const prevShippedAt = ui.daily.shippedAt;
  ui.settings = await sendBg<CopilotSettings>({ type: "BG_GET_SETTINGS" });
  try {
    ui.daily = await sendBg<DailyProgressRecord>({ type: "BG_GET_DAILY_PROGRESS" });
    ui.autopilot = await sendBg<AutopilotRunState>({ type: "BG_GET_AUTOPILOT_STATE" });
    if (ui.autopilot.swVersion !== expectedVersion && reloadOnceOnVersionMismatch(expectedVersion)) return;
  } catch (err) {
    if ((err instanceof Error ? err.message : String(err)).includes("未知后台指令") && reloadOnceOnVersionMismatch(expectedVersion)) return;
  }

  const shouldPullQueue = pullBackendQueue || (wasRunning && !ui.autopilot.running) || ui.daily.shippedAt !== prevShippedAt;
  if (shouldPullQueue) {
    try {
      const q = await callAdmin<{ groups: DoudianDispatchGroupItem[]; addressTodos: DoudianAddressTodoItem[] }>(
        "admin.listDoudianDispatchQueue", { doudianShopId: ui.settings.doudianShopId },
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
  if (!ui.showingSettings) fillSettingsForm();
  renderAll();
}

const onClick = (id: string, fn: (btn: HTMLButtonElement) => Promise<void>, opts?: Parameters<typeof runAction>[2]) =>
  byId<HTMLButtonElement>(id).addEventListener("click", (e) => runAction(e.currentTarget as HTMLButtonElement, () => fn(e.currentTarget as HTMLButtonElement), opts));

byId<HTMLButtonElement>("btnOpenSettings").addEventListener("click", () => setSettingsVisible(!ui.showingSettings));
byId<HTMLButtonElement>("btnBackFromSettings").addEventListener("click", () => setSettingsVisible(false));
onClick("btnRefreshAll", async () => { await refreshAllState(true); showToast("已刷新最新待发与异常状态"); });

byId<HTMLButtonElement>("btnToggleAllLogs").addEventListener("click", () => {
  ui.showAllLogs = !ui.showAllLogs;
  renderAll();
});

byId<HTMLDivElement>("modeSelector").addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-mode]");
  const mode = btn?.dataset.mode as AutopilotMode | undefined;
  if (!btn || !mode) return;
  void runAction(btn, async () => {
    ui.settings = await sendBg<CopilotSettings>({ type: "BG_SAVE_SETTINGS", payload: { autopilotMode: mode } });
    renderAll();
    showToast(mode === "full_auto" ? "已切换为「全自动无人」档（5 重硬锁 + 双快照保护）" : `已切换为「${btn.textContent}」档`);
  });
});

byId<HTMLInputElement>("chkAutopilotSchedule").addEventListener("change", (e) => {
  const autopilotEnabled = (e.currentTarget as HTMLInputElement).checked;
  void runAction(null, async () => {
    ui.settings = await sendBg<CopilotSettings>({ type: "BG_SAVE_SETTINGS", payload: { autopilotEnabled } });
    renderAll();
    showToast(autopilotEnabled ? "已开启后台定时自动守护" : "已暂停定时守护（仍可手动触发）");
  });
});

onClick("btnRunWaveNow", async () => {
  try { showToast((await sendBg<{ summary: string }>({ type: "BG_RUN_DISPATCH_WAVE" })).summary); await refreshAllState(true); }
  catch (err) { showToast(`⛔ ${stripInternalErrorPrefix(err instanceof Error ? err.message : String(err))}`); await refreshAllState(false); }
});

const stopWave = async () => { await sendBg({ type: "BG_STOP_AUTOPILOT" }); await refreshAllState(false); };
onClick("btnStopWaveNow", stopWave);
onClick("btnConfirmAbort", stopWave);

for (const [id, decision] of [["btnConfirmSubmit", "submit"], ["btnConfirmSkip", "skip"]] as const) {
  onClick(id, async () => {
    const res = await sendBg<{ summary?: string }>({ type: "BG_CONFIRM_PENDING_DISPATCH", payload: { decision } });
    if (res?.summary) showToast(res.summary);
    await refreshAllState(true);
  });
}

document.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-copy]");
  if (btn?.dataset.copy !== undefined) {
    navigator.clipboard.writeText(btn.dataset.copy).then(
      () => showToast(`已复制${btn.dataset.copyLabel || "内容"}`),
      () => showToast(`请手动复制：${btn.dataset.copy!.slice(0, 32)}`),
    );
  }
});

byId<HTMLDivElement>("exceptionList").addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-exc-act]");
  if (!btn) return;
  const { excAct: act, excId: id = "", weaverId, freightFen, userId, pageKind, subTab } = btn.dataset;
  if (act === "open-settings") return setSettingsVisible(true);
  if (act === "approve-bridge-pair" || act === "reject-bridge-pair") {
    const approve = act === "approve-bridge-pair";
    void runAction(btn, async () => {
      const res = await sendBg<{ resolved: boolean; approved: boolean; endpointUrl?: string }>({
        type: "BG_RESOLVE_PENDING_BRIDGE_PAIR",
        payload: { approve },
      });
      showToast(approve && res.approved ? "✅ 已确认切换后台并完成配对" : "已拒绝跨环境配对请求，保留当前连接");
      await refreshAllState(approve);
    }, { busyText: approve ? "切换配对中…" : "处理中…" });
    return;
  }
  if (act === "auto-connect") {
    void runAction(btn, async () => {
      const res = await sendBg<{ connected: boolean; method: string; reason?: string }>({ type: "BG_AUTO_CONNECT" });
      if (res.connected) {
        showToast(res.method === "local_bootstrap" ? "✅ 已自动免密接入本机后台" : "✅ 已自动无感续期并恢复守护");
        await refreshAllState(true);
      } else {
        showToast(res.reason ? `⚠️ ${stripInternalErrorPrefix(res.reason)}` : "请在顶部输入一次口令或在总控台点「插件一键配对」");
        setSettingsVisible(false);
      }
    }, { busyText: "正在重连…" });
    return;
  }

  if (act === "dismiss" || act === "resume") {
    void runAction(btn, async () => {
      await sendBg({ type: "BG_RESOLVE_EXCEPTION", payload: { exceptionId: id, ...(act === "resume" ? { resumeWave: true } : {}) } });
      await refreshAllState(false);
    });
  } else if (act === "reverify-audit") {
    void runAction(btn, async () => {
      await sendBg<{ violations: number }>({ type: "BG_RUN_AUTO_AUDIT" });
      await refreshAllState(false);
      const stillPresent = ui.autopilot.exceptions.some((x) => x.id === id);
      showToast(stillPresent ? "⚠️ 复检仍未通过，请确认抖店页面已点保存后再试" : "✅ 复检通过，风险已自动清除");
    }, { busyText: "复检中…" });
  } else if ((act === "override-freight" || act === "retry-weaver") && weaverId) {
    void runAction(btn, async () => {
      await sendBg({ type: "BG_RESOLVE_EXCEPTION", payload: { exceptionId: id } });
      const res = await sendBg<{ summary: string }>({
        type: "BG_RUN_DISPATCH_WAVE",
        payload: { singleWeaverId: weaverId, ...(act === "override-freight" ? { overrideMaxFreightFen: Number(freightFen) } : {}) },
      });
      showToast(res.summary);
      await refreshAllState(true);
    });
  } else if (act === "jump" && pageKind) {
    void runAction(btn, async () => {
      const tabId = await ensurePage(pageKind as SupportedDoudianPageKind);
      if (pageKind === "address_list" && (subTab === "发货地配置" || subTab === "地址列表")) {
        await sendTab({ type: "P1_FOCUS_ADDRESS_SUBTAB", payload: { tabLabel: subTab } }, tabId).catch(() => {});
      }
    });
  } else if (act === "fill-addr") {
    const todo = ui.autopilot.exceptions.find((x) => x.id === id)?.addressTodo;
    if (!todo?.address) return showToast("该织女尚未在小程序填写家庭地址");
    const check = validateNewAddressForm({ alias: todo.doudianAddressAlias, ...todo.address, aftersaleRemark: "" });
    if (!check.valid) return showToast(`⛔ 格式不合规：${check.errors[0]}`);
    void runAction(btn, async () => {
      const tabId = await ensurePage("address_list");
      const res = await sendTab<{ filledFields: string[] }>({ type: "P1_FILL_NEW_ADDRESS_MODAL", payload: { alias: todo.doudianAddressAlias, ...todo.address!, smartFillLine: todo.smartFillLine, autoOpenModal: true } }, tabId);
      showToast(res.filledFields.length ? `✅ 已填好（${res.filledFields.join("、")}），请在左侧填短信码并保存！` : "已打开地址库，请先点左侧「新建地址」再点一次自动填表");
    }, { busyText: "正在自动跳页填表…" });
  } else if (act === "price") {
    const addr = ui.autopilot.exceptions.find((x) => x.id === id)?.addressTodo?.address;
    if (!addr) return;
    void runAction(btn, async () => {
      const tabId = await ensurePage("price_inquiry");
      const res = await sendTab<{ filled: boolean; queryText: string }>({ type: "P1_FILL_PRICE_INQUIRY", payload: { province: addr.province, city: addr.city, district: addr.district } }, tabId);
      showToast(res.filled ? `已填入查询地区：${res.queryText}` : `已打开查价页，请查 ${res.queryText}`);
    });
  } else if (act === "mark-synced" && userId) {
    void runAction(btn, async () => {
      await callAdmin("admin.syncWeaverDoudianAddress", { userId, state: "synced", doudianShopId: ui.settings.doudianShopId });
      await sendBg({ type: "BG_RESOLVE_EXCEPTION", payload: { exceptionId: id } });
      showToast("✅ 已标记可用！该织女即刻可接抖店单");
      await refreshAllState(true);
    });
  }
});

const manualOut = () => byId<HTMLDivElement>("manualToolResult");
const fallbackOut = () => byId<HTMLDivElement>("fallbackResult");

onClick("btnManualFullSync", async () => {
  const res = await sendBg<{ summary: string }>({ type: "BG_RUN_FULL_SYNC_AND_AUDIT" });
  manualOut().textContent = `✅ ${res.summary}`;
  await refreshAllState(true);
}, { busyText: "同步与体检中…", resultEl: manualOut() });

onClick("btnManualSyncOrders", async () => { manualOut().textContent = (await sendBg<{ summary: string }>({ type: "BG_RUN_AUTO_SYNC_ORDERS" })).summary; await refreshAllState(true); }, { resultEl: manualOut() });
onClick("btnManualReconcile", async () => { manualOut().textContent = `✅ ${(await sendBg<{ summary: string }>({ type: "BG_RUN_AUTO_RECONCILE", payload: { includeBills: true } })).summary}`; await refreshAllState(true); }, { resultEl: manualOut() });
onClick("btnManualAudit", async () => {
  const { violations } = await sendBg<{ violations: number }>({ type: "BG_RUN_AUTO_AUDIT" });
  manualOut().textContent = violations === 0 ? "✅ 开关与在架库存全部安全！" : `⚠️ 检出 ${violations} 项风险，已推送到上方异常收件箱。`;
  await refreshAllState(false);
}, { resultEl: manualOut() });

onClick("btnManualCaptureShipped", async () => {
  const tabId = await ensurePage("online_post");
  await sendTab({ type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab: "shipped" } }, tabId);
  const deduped = deduplicateScrapedLogistics((await sendTab<{ rows: ScrapedShippedRow[] }>({ type: "P0_SCRAPE_SHIPPED_WAYBILLS", payload: { maxPages: 5 } }, tabId)).rows);
  if (deduped.rows.length === 0) { manualOut().textContent = "⚠️ 「已寄件」当前未读到运单号。"; return; }
  const res = await callAdmin<{ pickupScheduledUpdated: number; shippedUpdated: number }>("admin.importDouyinLogistics", { rows: deduped.rows });
  await sendBg({ type: "BG_RECORD_MANUAL_WAYBILLS", payload: { count: deduped.rows.length } });
  manualOut().textContent = `✅ 已回传 ${deduped.rows.length} 个运单（待揽 ${res.pickupScheduledUpdated}、实揽 ${res.shippedUpdated}）。`;
  await refreshAllState(true);
}, { resultEl: manualOut() });

onClick("btnCheckDeleteLocks", async () => {
  const reportEl = byId<HTMLDivElement>("deleteLockReport");
  const targetWeaverNo = byId<HTMLInputElement>("deleteLockWeaverNo").value.trim().toUpperCase();
  if (!targetWeaverNo) return showToast("请先输入织女短码");
  try {
    const tabId = await ensurePage("address_list");
    const scraped = await sendTab<{ rows: ScrapedAddressRow[] }>({ type: "P1_SCRAPE_ADDRESS_BOOK", payload: { targetWeaverNo, maxPages: 10 } }, tabId);
    const knownGroup = ui.dispatchGroups.find((g) => g.weaverNo.toUpperCase() === targetWeaverNo);
    const knownUserId = knownGroup?.weaverId ?? ui.addressTodos.find((t) => t.weaverNo.toUpperCase() === targetWeaverNo)?.userId;
    let inFlightPackageCount: number | null = null;
    let lock1UnknownReason: string | undefined;
    try {
      const pre = await callAdmin<{ userExists?: boolean; canDelete?: boolean; inFlightPackageIds?: string[] }>(
        "admin.checkWeaverAddressDeletePreflight",
        { weaverNo: targetWeaverNo, ...(knownUserId ? { userId: knownUserId } : {}), doudianShopId: ui.settings.doudianShopId },
      );
      if (pre.userExists === false) lock1UnknownReason = `后台未找到短码 ${targetWeaverNo} 的织女档案，无法确认在途包裹数，禁止删除！`;
      else if (Array.isArray(pre.inFlightPackageIds)) inFlightPackageCount = pre.inFlightPackageIds.length;
      else if (typeof pre.canDelete === "boolean") inFlightPackageCount = pre.canDelete ? 0 : 1;
      else lock1UnknownReason = "后台预检返回缺少在途包裹字段，按安全默认禁止删除！";
    } catch (err) {
      if (knownGroup && knownGroup.packageCount > 0) inFlightPackageCount = knownGroup.packageCount;
      else lock1UnknownReason = `后台在途包裹预检不可用（${(err instanceof Error ? err.message : String(err)).slice(0, 48)}），无法证明全链路零在途，禁止删除！`;
    }
    const report = evaluateAddressDeleteLocks({ targetWeaverNo, inFlightPackageCount, lock1UnknownReason, rows: scraped.rows });
    reportEl.innerHTML =
      (report.safeToDelete ? `<div class="alert-banner alert-ok">✅ 3 把安全锁全绿！可先去后台冷降级再手工删除。</div>` : `<div class="alert-banner alert-danger">⛔ 禁止删除！触发安全锁拦截。</div>`) +
      report.locks.map((l) => `<div class="row-card ${l.passed ? "is-ok-card" : "is-critical"}"><div class="row-head"><span class="row-title">${esc(l.label)}</span><span class="pill ${l.passed ? "pill-ok" : "pill-danger"}">${l.passed ? "安全" : "拦截"}</span></div><div class="row-meta">${esc(l.detail)}</div></div>`).join("");
  } catch (err) {
    reportEl.innerHTML = `<div class="alert-banner alert-danger">⛔ ${esc(stripInternalErrorPrefix(err instanceof Error ? err.message : String(err)))}</div>`;
  }
});

onClick("btnLookupOrder", async () => {
  const id = byId<HTMLInputElement>("manualOrderIdInput").value.trim();
  if (!id) return;
  const box = byId<HTMLDivElement>("singleOrderResult");
  try {
    const card = await callAdmin<OrderFulfillmentCard>("admin.lookupOrderFulfillmentCard", { externalOrderId: id });
    const guard = evaluateAftersaleGuard(card);
    const copyStr = [`订单号：${card.externalOrderId}`, `包裹号：${card.packageId ?? "-"}`, `状态：${card.packageStatus ?? "-"}`, `织女短码：${card.weaverNo ?? "-"}`, card.bagQrCode ? `唯一袋码：${card.bagQrCode}` : "", card.trackingNo ? `运单号：${card.trackingNo}` : ""].filter(Boolean).join(" | ");
    const cls = guard.severity === "danger" ? "alert-danger" : guard.severity === "safe" ? "alert-ok" : "alert-warn";
    box.innerHTML =
      `<div class="alert-banner ${cls}">${esc(guard.headline)}</div>` +
      `<div class="row-card">${guard.bullets.map((b) => `<div class="row-meta">• ${esc(b)}</div>`).join("")}${card.found ? `<button class="btn-ghost btn-sm" type="button" data-copy="${esc(copyStr)}" data-copy-label="无敏举证">复制无敏举证</button>` : ""}</div>`;
  } catch (err) {
    box.innerHTML = `<div class="alert-banner alert-danger">⛔ ${esc(stripInternalErrorPrefix(err instanceof Error ? err.message : String(err)))}</div>`;
  }
});

function bindFileInput<T>(
  id: string, label: string,
  parse: (buf: ArrayBuffer) => Promise<{ data: T[]; errors: string[] }> | { data: T[]; errors: string[] },
  assign: (rows: T[]) => void, unit: string,
): void {
  byId<HTMLInputElement>(id).addEventListener("change", (e) => {
    const file = (e.currentTarget as HTMLInputElement).files?.[0];
    if (!file) return;
    void runAction(null, async () => {
      const res = await parse(await file.arrayBuffer());
      if (res.errors.length) { fallbackOut().textContent = `⛔ ${label}错误：${res.errors.slice(0, 3).join("；")}`; return; }
      assign(res.data);
      fallbackOut().textContent = `✅ 已加载${label}：${res.data.length} ${unit}。`;
    }, { resultEl: fallbackOut() });
  });
}

bindFileInput("fileOrders", "订单表", (buf) => { const m = mapDouyinOrderRows(parseCsvText(decodeCsvBytes(new Uint8Array(buf)))); return { data: m.rows, errors: m.errors }; }, (r) => { ui.fallbackOrders = r; }, "条");
bindFileInput("fileAftersales", "售后表", (buf) => {
  const m = mapDouyinRefundRows(parseCsvText(decodeCsvBytes(new Uint8Array(buf))));
  if (!m.errors.length) ui.fallbackClosedRefundExternalIds = m.closedRefundExternalIds ?? [];
  return { data: m.rows, errors: m.errors };
}, (r) => { ui.fallbackAftersales = r; }, "条");
bindFileInput("fileParcelXlsx", "包裹表", async (buf) => { const m = mapDouyinParcelCenterRows(await parseSpreadsheetBytes(buf)); return { data: m.rows, errors: m.errors }; }, (r) => { ui.fallbackLogistics = r; }, "单");
bindFileInput("fileBillXlsx", "账单表", async (buf) => { const m = mapDouyinShippingBillRows(await parseSpreadsheetBytes(buf)); return { data: m.bills, errors: m.errors }; }, (r) => { ui.fallbackBills = r; }, "笔");

onClick("btnCommitCsvFallback", async () => {
  const res = await callAdmin<any>("admin.commitDouyinCsv", {
    orderRows: ui.fallbackOrders,
    ...(ui.fallbackAftersales.length > 0 ? { refundRows: ui.fallbackAftersales } : {}),
    ...(ui.fallbackClosedRefundExternalIds.length > 0 ? { closedRefundExternalIds: ui.fallbackClosedRefundExternalIds.slice(0, 500) } : {}),
    confirmZeroRefundsToday: byId<HTMLInputElement>("chkZeroRefund").checked,
    doudianShopId: ui.settings.doudianShopId,
  });
  fallbackOut().textContent = `✅ 表格入库完成：新增 ${res.createdPackages} 单，拦退 ${res.cancelledPreMake} 单。`;
  await refreshAllState(true);
}, { resultEl: fallbackOut() });

onClick("btnPushLogistics", async () => {
  if (ui.fallbackLogistics.length === 0) { fallbackOut().textContent = "⚠️ 请先选择包裹中心 .xlsx 文件。"; return; }
  const res = await callAdmin<any>("admin.importDouyinLogistics", { rows: ui.fallbackLogistics });
  fallbackOut().textContent = `✅ 表格回流：待揽 ${res.pickupScheduledUpdated}、实揽 ${res.shippedUpdated}、签收 ${res.signedUpdated}。`;
  await refreshAllState(true);
}, { resultEl: fallbackOut() });

onClick("btnPushBills", async () => {
  if (ui.fallbackBills.length === 0) { fallbackOut().textContent = "⚠️ 请先选择寄件账单 .xlsx 文件。"; return; }
  const res = await callAdmin<{ updatedCount: number }>("admin.reconcileDouyinShippingBills", {
    bills: ui.fallbackBills.map((b) => ({
      trackingNo: b.trackingNo,
      totalCostFen: b.totalCostFen,
      ...(b.billKey ? { billKey: b.billKey } : {}),
    })),
  });
  fallbackOut().textContent = `✅ 运费回填完成：更新 ${res.updatedCount} 笔。`;
}, { resultEl: fallbackOut() });

const settingsOut = () => byId<HTMLDivElement>("settingsResult");

async function loginWithPasscode(endpointUrl: string, passcode: string): Promise<void> {
  const cleanUrl = endpointUrl.trim();
  const cleanPass = passcode.trim();
  if (!cleanUrl || !cleanPass) { showToast("⚠️ 请填写后台地址与运营口令"); return; }
  if (!isAllowedExternalEndpointUrl(cleanUrl)) { showToast("⛔ 后台地址仅允许 https:// 或本机地址"); return; }
  const res = await sendBg<{ token: string }>({ type: "BG_ADMIN_LOGIN", payload: { endpointUrl: cleanUrl, passcode: cleanPass } });
  byId<HTMLTextAreaElement>("setJwt").value = res.token;
  byId<HTMLInputElement>("quickPasscode").value = "";
  showToast("✅ 登录成功！已开启 30 天无感自动续期并开始同步");
  await refreshAllState(true);
}

async function loginWithPairingCode(rawCode: string): Promise<void> {
  const clean = rawCode.trim();
  if (!clean) { showToast("⚠️ 未检测到配对码，请先在总控台点「插件一键配对」"); return; }
  const res = await sendBg<{ token: string }>({ type: "BG_PAIR_LOGIN", payload: { pairingCode: clean } });
  byId<HTMLTextAreaElement>("setJwt").value = res.token;
  byId<HTMLInputElement>("pairCodeInput").value = "";
  byId<HTMLDivElement>("pairManualRow").classList.add("hidden");
  showToast("✅ 总控台一键配对成功，已自动开始同步");
  await refreshAllState(true);
}

async function tryClipboardPairLogin(): Promise<void> {
  let clip = "";
  try { clip = (await navigator.clipboard.readText()).trim(); } catch { }
  if (clip.startsWith("wxtz-pair:")) {
    await loginWithPairingCode(clip);
    return;
  }
  const row = byId<HTMLDivElement>("pairManualRow");
  row.classList.remove("hidden");
  byId<HTMLInputElement>("pairCodeInput").focus();
  showToast("请粘贴总控台配对码后点「直连」");
}

async function applyEndpointChange(rawUrl: string, manualJwt?: string, resultEl?: HTMLElement | null): Promise<void> {
  const cleanUrl = rawUrl.trim();
  if (!isAllowedExternalEndpointUrl(cleanUrl)) {
    const msg = "⛔ 后台地址仅允许 https:// 或本机 http://127.0.0.1 / http://localhost";
    if (resultEl) resultEl.textContent = msg; else showToast(msg);
    return;
  }
  const patch: Partial<CopilotSettings> = { endpointUrl: cleanUrl };
  if (manualJwt !== undefined && manualJwt.trim()) patch.adminToken = manualJwt.trim();
  ui.settings = await sendBg<CopilotSettings>({ type: "BG_SAVE_SETTINGS", payload: patch });
  fillSettingsForm();
  if (isLocalhostEndpointUrl(cleanUrl)) {
    const auto = await sendBg<{ connected: boolean; method: string }>({ type: "BG_AUTO_CONNECT", payload: { endpointUrl: cleanUrl } });
    if (auto.connected) {
      const msg = "✅ 已切换并自动免密接入本机后台";
      if (resultEl) resultEl.textContent = msg; else showToast(msg);
      await refreshAllState(true);
      if (ui.showingSettings) setTimeout(() => setSettingsVisible(false), 350);
      return;
    }
  }
  const msg = "✅ 后台地址已切换，旧环境缓存已自动清空";
  if (resultEl) resultEl.textContent = msg; else showToast(msg);
  await refreshAllState(true);
}

async function triggerAutoConnect(endpointOverride?: string, resultEl?: HTMLElement | null): Promise<void> {
  const res = await sendBg<{ connected: boolean; method: string; reason?: string }>({
    type: "BG_AUTO_CONNECT",
    payload: endpointOverride ? { endpointUrl: endpointOverride } : undefined,
  });
  if (res.connected) {
    const msg = res.method === "local_bootstrap" ? "✅ 已一键免密接入本机后台" : "✅ 已自动无感续期登录";
    if (resultEl) resultEl.textContent = msg; else showToast(msg);
    await refreshAllState(true);
    if (ui.showingSettings) setTimeout(() => setSettingsVisible(false), 350);
  } else {
    const msg = res.reason ? `⚠️ ${stripInternalErrorPrefix(res.reason)}` : "⚠️ 未检测到可自动续期的会话，请返回驾驶舱登录或在总控台点「插件一键配对」";
    if (resultEl) resultEl.textContent = msg; else showToast(msg);
    if (ui.showingSettings) setSettingsVisible(false);
  }
}

onClick("btnQuickPasscodeLogin", async () => {
  await loginWithPasscode(ui.settings.endpointUrl, byId<HTMLInputElement>("quickPasscode").value);
}, { busyText: "登录中…", errorPrefix: "⛔ 登录失败：" });

onClick("btnQuickLocalLogin", async () => {
  await triggerAutoConnect(ui.settings.endpointUrl);
}, { busyText: "连接中…" });

onClick("btnPastePairCode", async () => { await tryClipboardPairLogin(); }, { busyText: "配对中…", errorPrefix: "⛔ 配对失败：" });
onClick("btnPairCodeSubmit", async () => {
  await loginWithPairingCode(byId<HTMLInputElement>("pairCodeInput").value);
}, { busyText: "直连中…", errorPrefix: "⛔ 配对失败：" });

byId<HTMLButtonElement>("btnToggleQuickEndpoint").addEventListener("click", () => {
  const row = byId<HTMLDivElement>("quickEndpointRow");
  row.classList.toggle("hidden");
  if (!row.classList.contains("hidden")) {
    const inp = byId<HTMLInputElement>("quickEndpointInput");
    inp.value = ui.settings.endpointUrl;
    inp.focus();
  }
});
onClick("btnApplyQuickEndpoint", async () => {
  await applyEndpointChange(byId<HTMLInputElement>("quickEndpointInput").value);
  byId<HTMLDivElement>("quickEndpointRow").classList.add("hidden");
}, { busyText: "应用中…" });

byId<HTMLButtonElement>("btnToggleSettingsEndpoint").addEventListener("click", () => {
  const box = byId<HTMLDivElement>("settingsEndpointBox");
  box.classList.toggle("hidden");
  if (!box.classList.contains("hidden")) fillSettingsForm();
});
onClick("btnApplySettingsEndpoint", async () => {
  const jwtVal = byId<HTMLTextAreaElement>("setJwt").value.trim();
  const changedJwt = jwtVal !== (ui.settings.adminToken ?? "").trim() ? jwtVal : undefined;
  await applyEndpointChange(byId<HTMLInputElement>("setEndpoint").value, changedJwt, settingsOut());
}, { busyText: "切换中…", resultEl: settingsOut() });

onClick("btnSettingsReconnect", async () => {
  await triggerAutoConnect(ui.settings.endpointUrl, settingsOut());
}, { busyText: "重连中…", resultEl: settingsOut() });

onClick("btnTestConnection", async () => {
  const ov = await callAdmin<{ doudianDispatchGroups?: unknown[]; doudianAddressTodos?: unknown[] }>("admin.overview");
  settingsOut().textContent = `✅ 连接正常：待发织女 ${ov.doudianDispatchGroups?.length ?? 0} 位，待录址 ${ov.doudianAddressTodos?.length ?? 0} 人。`;
  await refreshAllState(true);
}, { resultEl: settingsOut(), errorPrefix: "⛔ 连接失败：" });

byId<HTMLInputElement>("quickPasscode").addEventListener("keydown", (e) => {
  if (e.key === "Enter") byId<HTMLButtonElement>("btnQuickPasscodeLogin").click();
});
byId<HTMLInputElement>("pairCodeInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") byId<HTMLButtonElement>("btnPairCodeSubmit").click();
});
byId<HTMLInputElement>("quickEndpointInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") byId<HTMLButtonElement>("btnApplyQuickEndpoint").click();
});

// Auto-save every rule, toggle, and advanced setting immediately on change (zero buried Save button)
let saveBadgeTimer: ReturnType<typeof setTimeout> | null = null;
function flashAutoSaveBadge(text: string): void {
  const el = document.getElementById("autoSaveBadge");
  if (!el) return;
  el.textContent = text;
  if (saveBadgeTimer) clearTimeout(saveBadgeTimer);
  saveBadgeTimer = setTimeout(() => { el.textContent = "修改自动保存"; }, 2200);
}

byId<HTMLElement>("view-settings").addEventListener("change", (e) => {
  const target = e.target as HTMLInputElement | null;
  if (!target?.id || !target.dataset.autosaveField) return;
  const patch = readSettingsFieldValue(target.id);
  if (!patch) return;
  void runAction(null, async () => {
    const maybeUrl = patch.alertWebhookUrl ?? patch.l1FastModelUrl ?? patch.l2SlowModelUrl;
    if (typeof maybeUrl === "string" && maybeUrl.trim() && typeof chrome !== "undefined" && chrome.permissions?.request) {
      try {
        const u = new URL(maybeUrl.trim());
        if (u.protocol === "https:") await chrome.permissions.request({ origins: [`${u.origin}/*`] });
      } catch { }
    }
    ui.settings = await sendBg<CopilotSettings>({ type: "BG_SAVE_SETTINGS", payload: patch });
    renderAll();
    flashAutoSaveBadge("已自动保存 ✓");
  }, { resultEl: settingsOut() });
});

renderSettingsFields();
if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg: { type?: string }) => {
    if (msg?.type === "SP_STATE_UPDATED") void refreshAllState(false);
  });
}

// Automatically open or focus a Doudian tab whenever the sidepanel opens
void sendBg({ type: "BG_ENSURE_DOUDIAN_OPEN" }).catch(() => {});

void refreshAllState(true).then(async () => {
  if (!ui.connected) {
    try {
      const auto = await sendBg<{ connected: boolean; method: string }>({ type: "BG_AUTO_CONNECT" });
      if (auto?.connected) {
        await refreshAllState(true);
        showToast(auto.method === "local_bootstrap" ? "✅ 已自动免密连接本机后台" : "✅ 已自动无感续期连接后台");
      }
    } catch { }
  }
});
