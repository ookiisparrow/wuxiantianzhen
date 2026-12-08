import {
  decodeCsvBytes,
  mapDouyinOrderRows,
  mapDouyinParcelCenterRows,
  mapDouyinRefundRows,
  mapDouyinShippingBillRows,
  parseCsvText,
  parseSpreadsheetBytes,
} from "./douyinCsvParse.js";

const $ = (id) => document.getElementById(id);
const endpointInput = $("endpointInput");
const jwtInput = $("jwtInput");
const modeBadge = $("modeBadge");

const JWT_SESSION_KEY = "wxtz_admin_jwt";
const OVERVIEW_TTL_MS = 400;
const LIST_PAGE_SIZE = 200;
const MAX_CSV_FILE_BYTES = 20 * 1024 * 1024;
const JWT_SHAPE_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const OVERVIEW_LIST_IDS = [
  "readyShipGroups", "doudianAddressTodoList", "manualHoldList", "starterKitList",
  "arbitrateList", "funnelQueueList", "afterSaleList", "openSettlementBatchesList",
];
const RISK_BADGES = {
  collision_high_risk: '<span class="badge badge-danger">同城异款高危</span>',
  mixed_sku: '<span class="badge badge-demo">异款扫面单</span>',
  same_sku: '<span class="badge badge-live">全同款免核</span>',
};
const STEP_CHECK_SVG =
  '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';

function setStepProgress(cardId, currentStep, allDone = false) {
  const card = $(cardId);
  if (!card) return;
  const items = [...card.querySelectorAll(".step-item")];
  const total = items.length;
  const clamped = Math.max(1, Math.min(total, currentStep));
  for (const item of items) {
    const stepNo = Number(item.dataset.step || 0);
    const node = item.querySelector(".step-node");
    const stateEl = item.querySelector(".step-state");
    const isDone = allDone || stepNo < clamped;
    const isCurrent = !allDone && stepNo === clamped;
    item.dataset.state = isDone ? "done" : isCurrent ? "current" : "upcoming";
    if (node) node.innerHTML = isDone ? STEP_CHECK_SVG : "";
    if (stateEl) stateEl.textContent = isDone ? "已完成" : isCurrent ? "进行中" : "待执行";
  }
  const countEl = card.querySelector("[data-step-count]");
  if (countEl) countEl.textContent = allDone ? `${total} of ${total} · 已完成` : `${clamped} of ${total}`;
}
const SIMPLE_FUNNEL_BTNS = {
  apply_entry: ["passPortfolio", "通过作品集"],
  trial_make: ["passTrial", "通过试钩照"],
  wait_capacity: ["releaseCapacity", "开闸放行签约"],
};
const SIMPLE_FUNNEL_ACTIONS = {
  passPortfolio: "admin.funnelPassPortfolio",
  passTrial: "admin.funnelPassTrialPhotos",
  releaseCapacity: "admin.funnelReleaseWaitCapacity",
};

const overview = { seq: 0, abort: null, inFlight: null, inFlightKey: "", lastAt: 0, lastKey: "", timer: null };
const lastRenderedHtml = new Map();
const pagedStore = new Map();
const csvJsonCache = new Map();
let parsedShippingBills = [];
let lastEndpointForBatch = "";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const errMsg = (err) => (err instanceof Error ? err.message : String(err));
const setText = (elOrId, text) => {
  const el = typeof elOrId === "string" ? $(elOrId) : elOrId;
  if (el) el.textContent = text;
};
const storageGet = (key) => { try { return sessionStorage.getItem(key) || ""; } catch { return ""; } };
const storageSet = (key, val) => { try { val ? sessionStorage.setItem(key, val) : sessionStorage.removeItem(key); } catch {} };
const batchKey = () => `wxtz_latest_payout_batch:${endpointInput.value.trim() || "default"}`;
const looksLikeJwt = (raw) => JWT_SHAPE_RE.test(raw);
const formatFenToYuan = (fen) => (Number.isFinite(Number(fen)) ? (Number(fen) / 100).toFixed(2) : "0.00");
let latestBatchId = storageGet(batchKey());

function isValidHttpUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function clearActiveBatch(batchId) {
  latestBatchId = "";
  storageSet(batchKey(), "");
  const input = $("manualBatchIdInput");
  if (input && input.value.trim() === batchId) input.value = "";
}

async function withBusy(buttons, fn) {
  const list = buttons.filter(Boolean);
  if (list.some((b) => b.disabled)) return;
  list.forEach((b) => (b.disabled = true));
  try {
    return await fn();
  } finally {
    list.forEach((b) => (b.disabled = false));
  }
}

const rowButtons = (btn) => {
  const row = btn?.closest(".list-item");
  return row ? [...row.querySelectorAll("button")] : [btn];
};

async function parseResponseJson(res) {
  const raw = await res.text();
  let json;
  try {
    json = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`[HTTP_${res.status}] 后台返回非 JSON 响应：${raw.slice(0, 160)}`);
  }
  if (!res.ok && !json.code) throw new Error(`[HTTP_${res.status}] ${json.message || "后台请求失败"}`);
  return json;
}

function invalidateOverviewCache() {
  overview.seq++;
  overview.lastAt = 0;
  overview.inFlight = null;
  overview.inFlightKey = "";
  if (overview.abort) {
    overview.abort.abort();
    overview.abort = null;
  }
}

async function refreshAfterMutation() {
  invalidateOverviewCache();
  await refreshOverview({ force: true });
}

function bindAdminAction(btnId, resultId, errPrefix, handler, refresh = false) {
  const btn = $(btnId);
  btn?.addEventListener("click", () =>
    withBusy([btn], async () => {
      try {
        const msg = await handler(btn);
        if (msg === false) return;
        if (typeof msg === "string") setText(resultId, msg);
        if (refresh) await refreshAfterMutation();
      } catch (err) {
        setText(resultId, `${errPrefix}${errMsg(err)}`);
      }
    }),
  );
}

function bindRowAction(listId, selector, resultId, errPrefix, handler, refresh = true) {
  $(listId)?.addEventListener("click", (e) => {
    const btn = e.target.closest(selector);
    if (!btn) return;
    withBusy(rowButtons(btn), async () => {
      try {
        const msg = await handler(btn, btn.closest(".list-item"));
        if (msg === false) return;
        if (typeof msg === "string") setText(resultId, msg);
        if (refresh) await refreshAfterMutation();
      } catch (err) {
        setText(resultId, `${errPrefix}${errMsg(err)}`);
      }
    });
  });
}

function setHtmlIfChanged(el, html) {
  if (!el || lastRenderedHtml.get(el.id) === html) return;
  lastRenderedHtml.set(el.id, html);
  el.innerHTML = html;
}

const emptyRow = (text) => `<div class="list-item"><span class="muted">${text}</span></div>`;

function renderRow(title, sub, actions = "", { badge = "", extra = "", right = "", attrs = "" } = {}) {
  const subHtml = sub ? `<div class="muted row-sub">${sub}</div>` : "";
  const rightHtml = right || (actions ? `<div class="btn-group">${actions}</div>` : "");
  return `<div class="list-item"${attrs ? ` ${attrs}` : ""}><div><strong>${title}</strong>${badge ? ` ${badge}` : ""}${subHtml}${extra}</div>${rightHtml}</div>`;
}

function paintPagedList(el, entry) {
  let html = "";
  for (let i = 0; i < entry.limit; i++) html += entry.renderItem(entry.items[i]);
  if (entry.items.length > entry.limit) {
    html += `<div class="list-item"><button class="btn-ghost" type="button" data-show-more="${escapeHtml(el.id)}">显示更多（剩余 ${entry.items.length - entry.limit} 条）</button></div>`;
  }
  setHtmlIfChanged(el, html);
}

function renderPagedList(id, items, renderItem, emptyText) {
  const el = $(id);
  if (!el) return;
  if (!items?.length) {
    pagedStore.delete(id);
    setHtmlIfChanged(el, emptyRow(emptyText));
    return;
  }
  const prev = pagedStore.get(id);
  const limit = Math.min(items.length, prev ? Math.max(LIST_PAGE_SIZE, prev.limit) : LIST_PAGE_SIZE);
  const entry = { items, renderItem, limit };
  pagedStore.set(id, entry);
  paintPagedList(el, entry);
}

async function copyTextSafe(text) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

document.addEventListener("click", (e) => {
  const moreBtn = e.target.closest("button[data-show-more]");
  if (moreBtn) {
    const targetId = moreBtn.dataset.showMore;
    const entry = pagedStore.get(targetId);
    const el = $(targetId);
    if (!entry || !el) return;
    entry.limit = Math.min(entry.items.length, entry.limit + LIST_PAGE_SIZE);
    paintPagedList(el, entry);
    return;
  }
  const copyBtn = e.target.closest("button[data-copy-text]");
  if (!copyBtn) return;
  const orig = (copyBtn.dataset.origLabel ||= copyBtn.textContent || "");
  copyTextSafe(copyBtn.dataset.copyText || "").then((ok) => {
    copyBtn.textContent = ok ? "已复制" : "复制失败";
    if (copyBtn._copyTimer) clearTimeout(copyBtn._copyTimer);
    copyBtn._copyTimer = setTimeout(() => { copyBtn.textContent = orig; copyBtn._copyTimer = null; }, 1200);
  });
});

function updateModeBadge(opts = {}) {
  const url = endpointInput.value.trim();
  const token = jwtInput.value.trim();
  if (url !== lastEndpointForBatch) {
    lastEndpointForBatch = url;
    latestBatchId = storageGet(batchKey());
  }
  const live = Boolean(url);
  const authed = live && isValidHttpUrl(url) && looksLikeJwt(token);
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(url);
  const statusLabel = !live ? "未连接后台" : isLocal ? "已连本机演示" : "已连正式后台";
  modeBadge.textContent = statusLabel;
  modeBadge.title = statusLabel;
  modeBadge.className = `status-dot-only ${live ? "badge-live" : "badge-demo"}`;
  const authDrawer = $("authDrawer");
  if (authDrawer && !authDrawer.dataset.userToggled) {
    authDrawer.classList.toggle("hidden", authed);
  }
  updateSettingsAuthStatus();
  if (opts.autoRefresh !== false && authed) {
    if (overview.timer) clearTimeout(overview.timer);
    overview.timer = setTimeout(() => {
      overview.timer = null;
      refreshOverview().catch(() => {});
      if ($("ws-settings")?.classList.contains("active")) {
        loadSettingsSnapshot().catch(() => {});
      }
    }, 80);
  }
}
endpointInput.addEventListener("input", () => updateModeBadge());
jwtInput.addEventListener("input", () => updateModeBadge());
jwtInput.addEventListener("change", () => updateModeBadge());

function closeMenuSheet() {
  $("menuSheet")?.classList.add("hidden");
  $("btnOpenMenuSheet")?.setAttribute("aria-expanded", "false");
}

function isAdminAuthed() {
  return isValidHttpUrl(endpointInput.value.trim()) && looksLikeJwt(jwtInput.value.trim());
}

function switchToPanel(panel, opts = {}) {
  if (!panel || !$(panel)) return;
  closeMenuSheet();
  document.querySelectorAll(".nav-tab, .panel").forEach((el) => el.classList.remove("active"));
  document.querySelector(`.nav-tab[data-panel="${panel}"]`)?.classList.add("active");
  $(panel)?.classList.add("active");
  const isWide = panel === "ws-settings";
  document.querySelector(".zen-stage")?.classList.toggle("is-settings-wide", isWide);
  document.querySelector(".zen-bar")?.classList.toggle("is-settings-wide", isWide);
  if (opts.scroll !== false) window.scrollTo({ top: 0, behavior: "smooth" });
  const authed = isAdminAuthed();
  if ((panel === "ws-today" || panel === "ws-stock" || panel === "ws-ship" || panel === "ws-funnel" || panel === "ws-payout") && authed) {
    refreshOverview().catch(() => {});
  }
  if (panel === "ws-catalog" && authed) {
    loadCatalogStudioAssets().catch(() => {});
  }
  if (panel === "ws-settings") {
    updateSettingsAuthStatus();
    if (authed) loadSettingsSnapshot().catch(() => {});
  }
}

$("workspaceNav").addEventListener("click", (e) => {
  const btn = e.target.closest(".nav-tab");
  if (!btn) return;
  switchToPanel(btn.dataset.panel);
});

document.addEventListener("click", (e) => {
  const jump = e.target.closest("[data-jump-panel]");
  if (jump) {
    switchToPanel(jump.dataset.jumpPanel);
    return;
  }
});

$("btnOpenMenuSheet")?.addEventListener("click", () => {
  const sheet = $("menuSheet");
  if (!sheet) return;
  const hidden = sheet.classList.toggle("hidden");
  $("btnOpenMenuSheet")?.setAttribute("aria-expanded", String(!hidden));
});

$("btnCloseMenuSheet")?.addEventListener("click", closeMenuSheet);
$("menuSheet")?.addEventListener("click", (e) => {
  if (e.target === $("menuSheet")) closeMenuSheet();
});

$("btnShowAuthSettings")?.addEventListener("click", () => {
  const drawer = $("authDrawer");
  if (!drawer) return;
  drawer.dataset.userToggled = "1";
  drawer.classList.remove("hidden");
  window.scrollTo({ top: 0, behavior: "smooth" });
});

async function callAdmin(action, payload = {}, opts = {}) {
  const url = endpointInput.value.trim();
  if (!url) throw new Error("请先填写顶部 CloudBase HTTP 触发地址后再操作");
  const token = opts.skipAuth ? "" : jwtInput.value.trim();
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ action, ...(opts.skipAuth ? {} : { adminToken: token }), payload }),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const json = await parseResponseJson(res);
  if (!json.ok) {
    if (json.code === "FORBIDDEN" && token) {
      if (storageGet(JWT_SESSION_KEY) === token) storageSet(JWT_SESSION_KEY, "");
      if (jwtInput.value.trim() === token) {
        jwtInput.value = "";
        updateModeBadge({ autoRefresh: false });
      }
    }
    throw new Error(`[${json.code || "ERROR"}] ${json.message || "后台请求失败"}`);
  }
  return json.data;
}

function downloadTextFile(filename, content) {
  const objectUrl = URL.createObjectURL(new Blob(["\uFEFF" + content], { type: "text/csv;charset=utf-8;" }));
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 2000);
}

bindAdminAction("btnCalcStock", "stockResult", "⛔ 试算失败：", async () => {
  const plan = await callAdmin("admin.liveSafeStockPlan", {
    horizonDays: Number($("horizonDays").value || 5),
    shareWeights: { "TZ-SASA-01": Number($("weightSasa").value || 70), "TZ-PAPA-01": Number($("weightPapa").value || 30) },
  });
  lastSafeStockPlan = plan;
  $("stockResult").innerHTML = Object.entries(plan)
    .map(([sku, v]) => `<div><strong>${escapeHtml(sku)}</strong>：建议挂车安全上限 <strong>${escapeHtml(v.totalSafeQty)} 件</strong>（余货直发 ${escapeHtml(v.readyStock)} + 排产净产能 ${escapeHtml(v.craftCapacity)}）</div>`)
    .join("");
});

function parseJsonSafe(raw, label) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`「${label}」JSON 格式有误，请检查括号、引号或逗号是否正确`);
  }
}

function readJsonTextarea(id, emptyFallback) {
  const raw = $(id).value.trim();
  if (!raw) return emptyFallback;
  const cached = csvJsonCache.get(id);
  if (cached && cached.raw === raw) return cached.rows;
  const label = id === "refundCsvJson" ? "抖店售后退单预览" : "抖店订单预览";
  const parsed = parseJsonSafe(raw, label);
  csvJsonCache.set(id, { raw, rows: parsed });
  return parsed;
}

function bindFileUpload({ inputId, hintId, label, spreadsheet = false, mapper, onReset, onSuccess }) {
  const input = $(inputId);
  input?.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      if (file.size > MAX_CSV_FILE_BYTES) {
        onReset();
        setText(hintId, `⛔ ${label}过大（>${Math.round(MAX_CSV_FILE_BYTES / 1024 / 1024)}MB），请拆表后再上传。`);
        return;
      }
      const buf = await file.arrayBuffer();
      const table = spreadsheet ? await parseSpreadsheetBytes(buf) : parseCsvText(decodeCsvBytes(new Uint8Array(buf)));
      const mapped = mapper(table);
      if (mapped.errors.length) {
        onReset();
        setText(hintId, `⛔ ${label}解析失败：${mapped.errors.slice(0, 5).join("；")}`);
        return;
      }
      setText(hintId, onSuccess(mapped, file));
    } catch (err) {
      onReset();
      setText(hintId, `⛔ ${label}读取失败：${errMsg(err)}`);
    } finally {
      input.value = "";
    }
  });
}

bindAdminAction("btnOneClickImportCsv", "csvResult", "⛔ 导入没通过：", async () => {
  let orderRows;
  let refundRows;
  try {
    orderRows = readJsonTextarea("orderCsvJson", []);
    refundRows = readJsonTextarea("refundCsvJson", undefined);
  } catch (err) {
    const fold = $("foldCsvRaw");
    if (fold) fold.open = true;
    throw err;
  }
  const confirmZeroRefundsToday = $("chkZeroRefund").checked;
  const preview = await callAdmin("admin.previewDouyinCsv", { orderRows, refundRows, confirmZeroRefundsToday });
  if (!preview.valid) {
    setStepProgress("stepCsv", 2);
    return `⛔ 还没导入，先处理这个问题：${(preview.blockingErrors || []).join("；")}`;
  }
  const res = await callAdmin("admin.commitDouyinCsv", { orderRows, refundRows, confirmZeroRefundsToday });
  invalidateOverviewCache();
  setStepProgress("stepCsv", 3, true);
  return `✅ 导入完成！新建 ${res.createdPackages} 个包裹，合并 ${res.mergedOrders} 笔，自动拦下 ${res.cancelledPreMake} 笔退单。`;
});

for (const [btnId, action] of [["btnPreviewCsv", "admin.previewDouyinCsv"], ["btnCommitCsv", "admin.commitDouyinCsv"]]) {
  bindAdminAction(btnId, "csvResult", "⛔ 强校验拦截：", async () => {
    const res = await callAdmin(action, {
      orderRows: readJsonTextarea("orderCsvJson", []),
      refundRows: readJsonTextarea("refundCsvJson", undefined),
      confirmZeroRefundsToday: $("chkZeroRefund").checked,
    });
    if (action === "admin.previewDouyinCsv") {
      if (res.valid) setStepProgress("stepCsv", 3);
      return res.valid
        ? `🔍 Dry-Run 预检通过：新增订单 ${res.newOrderCount} 笔，合并入现有包裹 ${res.mergedIntoExistingPkgCount} 笔。`
        : `⛔ Dry-Run 预检拦截：${(res.blockingErrors || []).join("；")}`;
    }
    invalidateOverviewCache();
    setStepProgress("stepCsv", 3, true);
    return `✅ 正式导入成功：新建包裹 ${res.createdPackages} 单，同买家合并 ${res.mergedOrders} 单，自动秒拦未开工退单 ${res.cancelledPreMake} 单。`;
  });
}

for (const [inputId, targetId, mapper, label] of [
  ["orderCsvFile", "orderCsvJson", mapDouyinOrderRows, "订单表"],
  ["refundCsvFile", "refundCsvJson", mapDouyinRefundRows, "售后表"],
]) {
  bindFileUpload({
    inputId,
    hintId: "csvFileHint",
    label,
    mapper,
    onReset: () => { $(targetId).value = ""; csvJsonCache.delete(targetId); },
    onSuccess: (mapped, file) => {
      const serialized = mapped.rows.length > 500 ? JSON.stringify(mapped.rows) : JSON.stringify(mapped.rows, null, 2);
      $(targetId).value = serialized;
      csvJsonCache.set(targetId, { raw: serialized.trim(), rows: mapped.rows });
      const skip = mapped.skippedClosedCount > 0 ? `（已跳过 ${mapped.skippedClosedCount} 条关闭/撤销/拒绝售后）` : "";
      return `✅ ${label}已解析 ${mapped.rows.length} 行${skip}（${file.name}），请先预检再导入。`;
    },
  });
}

const isSafeImageHref = (url) => /^(https?:\/\/|\/)/.test(String(url ?? "").trim());

function collectReviewMediaUrls(r) {
  const seen = new Set();
  const urls = [
    ...(Array.isArray(r?.photoUrls) ? r.photoUrls : r?.photoUrls && typeof r.photoUrls === "object" ? Object.values(r.photoUrls) : []),
    r?.photoSlots?.frontOnScaleCard,
    r?.photoSlots?.sidePlumpness,
    ...(Array.isArray(r?.photoFileIds) ? r.photoFileIds : []),
  ];
  return urls.map((u) => String(u ?? "").trim()).filter((s) => s && !seen.has(s) && seen.add(s));
}

function renderArbitrateRow(r) {
  const id = escapeHtml(r._id);
  const skuLabel = [r.skuCode, r.skuName].filter(Boolean).join(" · ");
  const mediaUrls = collectReviewMediaUrls(r);
  const thumbsHtml = mediaUrls.length
    ? `<div class="arb-thumbs">${mediaUrls.slice(0, 4).map((u, idx) =>
        isSafeImageHref(u)
          ? `<a href="${escapeHtml(u)}" target="_blank" rel="noopener noreferrer"><img class="arb-thumb" src="${escapeHtml(u)}" alt="审照图${idx + 1}" /></a>`
          : `<span class="badge badge-demo">图${idx + 1}: ${escapeHtml(u.slice(0, 32))}</span>`,
      ).join("")}</div>`
    : `<div class="muted row-sub">暂无可预览照片 URL</div>`;
  return renderRow(
    skuLabel ? `${id} · ${escapeHtml(skuLabel)}` : id,
    "超时升级待仲裁",
    `<input data-arb-reason placeholder="打回原因(选填)" style="width:150px" /><button class="btn-primary" type="button" data-approve="true" data-rev="${id}">10秒通过</button><button class="btn-ghost" type="button" data-approve="false" data-rev="${id}">打回返修</button>`,
    { attrs: `data-review-id="${id}"`, badge: r.duplicateFlag ? '<span class="badge badge-demo">⚠️ 疑似重复图</span>' : "", extra: thumbsHtml },
  );
}

function renderReconcileBanner(status) {
  const el = $("reconcileBanner");
  if (!el) return;
  if (!status || typeof status !== "object") {
    el.className = "reconcile-banner pending";
    el.textContent = "⏳ 等待对账数据（尚未运行每日 02:00 复式账本恒等对账）";
    return;
  }
  const mismatches = Number(status.mismatchCount ?? (Array.isArray(status.mismatches) ? status.mismatches.length : 0));
  const ok = status.ok === true && mismatches === 0;
  const checkedAt = Number(status.reconciledAt || status.checkedAt || status.runAt || status.updatedAt || 0);
  const timeSuffix = Number.isFinite(checkedAt) && checkedAt > 0 ? `（时间：${new Date(checkedAt).toLocaleString("zh-CN")}）` : "";
  const countText = typeof status.reconciledWeavers === "number" ? `${status.reconciledWeavers} 位织女账户 ` : "全量织女账户 ";
  el.className = `reconcile-banner ${ok ? "ok" : "err"}`;
  el.textContent = ok
    ? `✅ 最近一次对账：${countText}100% 零误差平衡（分差 = 0 Fen）${timeSuffix}`
    : `🚨 账本对账异常：发现 ${mismatches || 1} 户借贷失衡，请立即停止结款并核查 ledgerEntries！${timeSuffix}`;
}

function renderFunnelQueueAction(f) {
  const uid = escapeHtml(f.userId);
  if (f.stage in SIMPLE_FUNNEL_BTNS) {
    const [act, label] = SIMPLE_FUNNEL_BTNS[f.stage];
    return `<button class="btn-primary" type="button" data-fq-action="${act}" data-uid="${uid}">${label}</button>`;
  }
  if (f.stage === "sample_inspect") {
    const isSelf = f.sampleShippingMode === "self_dropoff";
    return `<input data-fq-track value="${escapeHtml(f.sampleTrackingNo || "")}" placeholder="实物寄样单号" style="width:140px" /><select data-fq-ship-mode><option value="auto_pickup"${isSelf ? "" : " selected"}>上门取件</option><option value="self_dropoff"${isSelf ? " selected" : ""}>自寄驿站</option></select><button class="btn-primary" type="button" data-fq-action="passSample" data-uid="${uid}">实物终验通过</button><button class="btn-ghost" type="button" data-fq-action="failSample" data-uid="${uid}">终验不通过</button>`;
  }
  return `<span class="badge badge-live">待签约 (${uid})</span>`;
}

function renderOverviewMessage(html) {
  for (const id of OVERVIEW_LIST_IDS) {
    const el = $(id);
    if (el) { pagedStore.delete(id); setHtmlIfChanged(el, html); }
  }
}

async function refreshOverview(opts = {}) {
  if (overview.timer) { clearTimeout(overview.timer); overview.timer = null; }
  const url = endpointInput.value.trim();
  const token = jwtInput.value.trim();
  if (!url) return;
  const reqKey = `${url}|${token}`;
  if (!opts.force) {
    if (overview.inFlight && overview.inFlightKey === reqKey) return overview.inFlight;
    if (overview.lastKey === reqKey && Date.now() - overview.lastAt < OVERVIEW_TTL_MS) return;
  }

  const seq = ++overview.seq;
  if (overview.abort) overview.abort.abort();
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  overview.abort = controller;

  const task = (async () => {
    try {
      const data = await callAdmin("admin.overview", {}, { signal: controller?.signal });
      if (seq !== overview.seq || !data || !Array.isArray(data.readyPackages)) return;
      overview.lastAt = Date.now();
      overview.lastKey = reqKey;

      if (typeof data.currentMonthSalesFen === "number") {
        renderTaxMonitor(data.currentMonthSalesFen, data.taxPolicy);
      }

      if (data.doudianDispatchGroups?.length) {
        renderPagedList("readyShipGroups", data.doudianDispatchGroups, (g) => {
          const wid = escapeHtml(g.weaverId || "");
          const wno = escapeHtml(g.weaverNo || "");
          return renderRow(
            escapeHtml(g.doudianAddressAlias),
            `待发 ${escapeHtml(g.packageCount)} 个包裹（已出单号待揽 ${escapeHtml(g.pickupScheduledCount)}） · 短码 ${wno}`,
            `<button class="btn-primary" type="button" data-ws-dispatch-weaver="${wid}" data-ws-dispatch-no="${wno}">帮她填好快递单</button><button class="btn-ghost" type="button" data-ws-dispatch-assist="${wid}" data-ws-dispatch-no="${wno}">只预览不发</button><button class="btn-ghost" type="button" data-copy-text="${escapeHtml(g.commaOrderIds)}">复制单号</button><button class="btn-ghost" type="button" data-copy-text="${wno}">复制短码</button>`,
            { badge: RISK_BADGES[g.riskLevel] || '<span class="badge badge-live">单包直发</span>' },
          );
        }, "当前没有要发的抖店包裹");
      } else {
        renderPagedList("readyShipGroups", data.readyPackages, (p) => renderRow(
          `包裹 ${escapeHtml(p._id)}`, `织女 ${escapeHtml(p.assignedWeaverId || "-")}`, "", { right: '<span class="badge badge-live">待打单</span>' },
        ), "当前没有要发的包裹");
      }

      renderPagedList("doudianAddressTodoList", data.doudianAddressTodos, (w) => {
        const uid = escapeHtml(w.userId);
        const wno = escapeHtml(w.weaverNo || "");
        return renderRow(
          escapeHtml(w.doudianAddressAlias),
          `状态：${escapeHtml(w.doudianAddrSyncState)} · 短码 ${wno}`,
          `<button class="btn-ghost" type="button" data-ws-addr-prefill="${uid}" data-ws-addr-no="${wno}">去抖店预填新址</button><button class="btn-ghost" type="button" data-ws-addr-check="${uid}" data-ws-addr-no="${wno}">3锁核验可删</button><button class="btn-primary" type="button" data-addr-sync="synced" data-addr-uid="${uid}">标为已同步</button><button class="btn-ghost" type="button" data-addr-sync="cold_evicted" data-addr-uid="${uid}">冷降级</button>`,
        );
      }, "当前 500 抖店地址库无待同步/改址熔断织女");

      renderPagedList("manualHoldList", data.manualHoldPackages, (p) => {
        const id = escapeHtml(p._id);
        return renderRow(`包裹 ${id}`, "", `<input data-hold-target="${id}" placeholder="目标织女ID(可空)" style="width:140px" /><button class="btn-primary" data-reassign-pkg="${id}">改派</button>`, { attrs: `data-hold-pkg="${id}"`, badge: "· 人工挂起" });
      }, "当前暂无人工挂起包裹");

      renderPagedList("starterKitList", data.pendingStarterKits, (f) => {
        const uid = escapeHtml(f.userId);
        return renderRow(uid, "已签约 · 待寄发开工套装", `<input data-kit-track="${uid}" placeholder="填写寄出单号" style="width:150px" /><button class="btn-primary" data-ship-kit="${uid}">标记已寄出</button>`, { attrs: `data-kit-uid="${uid}"` });
      }, "当前暂无待发开工套装");

      renderPagedList("arbitrateList", data.escalatedReviews, renderArbitrateRow, "当前暂无超时待仲裁审照单");

      renderPagedList("funnelQueueList", data.funnelCandidates, (f) => renderRow(
        escapeHtml(f.userId),
        `阶段 ${escapeHtml(f.stage)} · 池位 ${escapeHtml(f.silentPool || "priority")}${f.sampleTrackingNo ? ` · 样件单号 ${escapeHtml(f.sampleTrackingNo)}` : ""}`,
        renderFunnelQueueAction(f),
      ), "当前暂无待审漏斗候选人");

      const openBatches = Array.isArray(data.openSettlementBatches) ? data.openSettlementBatches : [];
      if (openBatches.length > 0) setStepProgress("stepPayout", 2);
      const batchInput = $("manualBatchIdInput");
      if (openBatches.length && batchInput && !batchInput.value.trim()) {
        const firstId = openBatches[0]._id || openBatches[0].batchId || "";
        if (firstId) { batchInput.value = firstId; latestBatchId = firstId; }
      }
      renderPagedList("openSettlementBatchesList", openBatches, (b) => {
        const id = escapeHtml(b._id || b.batchId || "");
        return renderRow(
          `未核销批次 ${id}`,
          `人数 ${escapeHtml(b.payeeCount ?? 0)} 人 · 总额 ¥${formatFenToYuan(b.totalAmountFen ?? 0)} · 状态 ${escapeHtml(b.status || "exported")}`,
          `<button class="btn-primary" type="button" data-payout-action="confirm" data-batch-id="${id}">确认批次已汇出</button><button class="btn-ghost" type="button" data-payout-action="redownload" data-batch-id="${id}">重新下载网银CSV</button><input data-void-reason placeholder="作废原因(重开必填)" style="width:140px" /><button class="btn-ghost" type="button" data-payout-action="void" data-batch-id="${id}">作废重开</button>`,
          { attrs: `data-payout-batch="${id}"` },
        );
      }, "当前无待确认打款的已导出结款批次");

      renderReconcileBanner(data.latestReconcileStatus);
      renderTodayDashboard(data);

      const afterSaleItems = [
        ...(data.pendingRefunds || []).map((r) => ({ kind: "refund", r })),
        ...(data.returnStationItems || []).map((r) => ({ kind: "return", r })),
        ...(data.pendingCourierClaims || []).map((r) => ({ kind: "claim", r })),
      ];
      renderPagedList("afterSaleList", afterSaleItems, ({ kind, r }) => {
        const id = escapeHtml(r._id);
        if (kind === "refund") {
          return renderRow(`待审退款 ${id}`, `类型 ${escapeHtml(r.trigger)} · ¥${formatFenToYuan(r.amountFen)}`, `<button class="btn-primary" data-ref-approve="true" data-ref-id="${id}">同意退款</button><button class="btn-ghost" data-ref-approve="false" data-ref-id="${id}">驳回</button>`);
        }
        if (kind === "return") {
          return renderRow(`退货站点在库 ${id}`, `包 ${escapeHtml(r.packageId)} · 待重售尾款 ¥${formatFenToYuan(r.returnBalanceFen || 0)}`, `<input data-resale-ord="${id}" placeholder="重售新订单号" style="width:130px" /><button class="btn-primary" data-resale-id="${id}">重售补尾款</button>`);
        }
        return renderRow(`待理赔丢件 ${id}`, `包 ${escapeHtml(r.packageId)} · 已先结织女`, `<input data-claim-fen="${id}" type="number" placeholder="赔付(分)" style="width:95px" /><button class="btn-primary" data-claim-id="${id}">登记理赔到账</button>`);
      }, "当前暂无待处理退款、退货在库件或丢件理赔");
    } catch (err) {
      if (seq !== overview.seq || err?.name === "AbortError") return;
      renderOverviewMessage(`<div class="list-item"><span class="list-error">⛔ 加载后台概览失败：${escapeHtml(errMsg(err))}</span></div>`);
      throw err;
    } finally {
      if (overview.inFlight === task) { overview.inFlight = null; overview.inFlightKey = ""; }
      if (overview.abort === controller) overview.abort = null;
    }
  })();

  overview.inFlight = task;
  overview.inFlightKey = reqKey;
  return task;
}

renderOverviewMessage(emptyRow("请先在顶部填写后台地址并登录后自动加载"));

bindRowAction("manualHoldList", "button[data-reassign-pkg]", "manualHoldResult", "⛔ 改派失败：", async (btn, row) => {
  const packageId = btn.dataset.reassignPkg;
  const targetWeaverId = row?.querySelector("input[data-hold-target]")?.value?.trim() || undefined;
  const res = await callAdmin("admin.reassignManualHold", { packageId, targetWeaverId });
  const pkg = res.package || res;
  return `✅ 已重派包裹 ${pkg._id || packageId} -> 状态 ${pkg.status || "waiting_dispatch"}`;
});

bindRowAction("starterKitList", "button[data-ship-kit]", "starterKitResult", "⛔ 寄发失败：", async (btn, row) => {
  const userId = btn.dataset.shipKit;
  const trackingNo = row?.querySelector("input[data-kit-track]")?.value?.trim() || "";
  const res = await callAdmin("admin.shipStarterKit", { userId, trackingNo });
  return `✅ 已寄发开工套装给 ${res.userId || userId}（单号 ${res.starterKitTrackingNo || trackingNo}）`;
});

bindRowAction("doudianAddressTodoList", "button[data-addr-sync]", "doudianAddressTodoResult", "⛔ 更新失败：", async (btn) => {
  const userId = btn.dataset.addrUid;
  const state = btn.dataset.addrSync;
  const res = await callAdmin("admin.syncWeaverDoudianAddress", { userId, state });
  return `✅ 已更新 ${res._id || userId} 抖店地址态 -> ${res.doudianAddrSyncState || state}`;
});

bindFileUpload({
  inputId: "douyinParcelFile",
  hintId: "douyinLogisticsFileHint",
  label: "包裹中心导出",
  spreadsheet: true,
  mapper: mapDouyinParcelCenterRows,
  onReset: () => { $("douyinLogisticsJson").value = ""; },
  onSuccess: (mapped, file) => {
    $("douyinLogisticsJson").value = JSON.stringify(mapped.rows, null, 2);
    const pickupOnly = mapped.rows.filter((r) => r.trackingNo && !r.pickedUpAtMs && !r.signedAtMs).length;
    const picked = mapped.rows.filter((r) => Boolean(r.pickedUpAtMs)).length;
    const signed = mapped.rows.filter((r) => Boolean(r.signedAtMs)).length;
    return `✅ 已解析「${file.name}」：共 ${mapped.rows.length} 单（去重多异常 ${mapped.mergedDuplicatesCount} 行；仅单号待揽 ${pickupOnly} / 实揽 ${picked} / 签收 ${signed}）。`;
  },
});

bindFileUpload({
  inputId: "douyinBillFile",
  hintId: "douyinLogisticsFileHint",
  label: "账单文件",
  spreadsheet: true,
  mapper: mapDouyinShippingBillRows,
  onReset: () => { parsedShippingBills = []; },
  onSuccess: (mapped, file) => {
    parsedShippingBills = mapped.bills;
    const totalYuan = formatFenToYuan(mapped.bills.reduce((a, b) => a + b.totalCostFen, 0));
    return `✅ 已聚合账单「${file.name}」：${mapped.bills.length} 笔运单，预扣+尾差合计 ¥${totalYuan}，请点击「回填在线寄件两笔运费账单」。`;
  },
});

bindAdminAction("btnReconcileBills", "douyinLogisticsResult", "⛔ 运费回填失败：", async () => {
  if (!parsedShippingBills.length) return "⛔ 请先上传在线寄件账单文件（.xlsx/.csv）";
  const res = await callAdmin("admin.reconcileDouyinShippingBills", {
    bills: parsedShippingBills.map((b) => ({ trackingNo: b.trackingNo, totalCostFen: b.totalCostFen })),
  });
  return `✅ 运费对账完成：已更新 ${res.updatedCount} 笔运单运费，未命中 ${res.notFoundTrackingNos?.length ?? 0} 笔。`;
});

bindAdminAction("btnImportDouyinLogistics", "douyinLogisticsResult", "⛔ 回导失败：", async () => {
  const rows = parseJsonSafe($("douyinLogisticsJson").value.trim() || "[]", "抖店物流回导");
  const res = await callAdmin("admin.importDouyinLogistics", { rows });
  const sched = res.pickupScheduledUpdated ?? 0;
  const shipped = res.shippedUpdated ?? res.shippedCount ?? 0;
  const signed = res.signedUpdated ?? res.signedCount ?? 0;
  const dedup = res.mergedDuplicatesCount ?? 0;
  const skipped = Array.isArray(res.notFoundIds) ? res.notFoundIds.length : (res.skippedCount ?? 0);
  return `✅ 回导完成：待揽收单号 ${sched} 单，实揽发货 ${shipped} 单，已签收 ${signed} 单，去重 ${dedup} 行，跳过 ${skipped} 单。`;
}, true);

bindRowAction("funnelQueueList", "button[data-fq-action]", "funnelQueueResult", "⛔ 操作失败：", async (btn, row) => {
  const act = btn.dataset.fqAction;
  const userId = btn.dataset.uid;
  let res;
  if (act in SIMPLE_FUNNEL_ACTIONS) {
    res = await callAdmin(SIMPLE_FUNNEL_ACTIONS[act], { userId });
  } else if (act === "passSample" || act === "failSample") {
    const trackingNo = row?.querySelector("input[data-fq-track]")?.value?.trim() || "";
    if (!trackingNo) { setText("funnelQueueResult", "⛔ 请先填写候选人的实物寄样快递单号再执行终验"); return false; }
    const shippingModeConfirmed = row?.querySelector("select[data-fq-ship-mode]")?.value === "self_dropoff" ? "self_dropoff" : "auto_pickup";
    res = await callAdmin("admin.funnelSampleInspect", { userId, trackingNo, passed: act === "passSample", shippingModeConfirmed });
  }
  return act === "passPortfolio"
    ? `✅ 候选人 ${userId} 作品集已审核通过（${res?.approvedCount ?? 0} 份），等待织女端解锁试钩小样`
    : `✅ 候选人 ${userId} 已推进至阶段 ${res?.stage || "done"}`;
});

bindAdminAction("btnRecordDouyinReturn", "afterSaleResult", "⛔ 登记失败：", async () => {
  const packageId = $("retPkgId").value.trim();
  const res = await callAdmin("admin.recordDouyinReturnAtStation", { packageId, advanceRatioBp: Number($("retAdvanceBp").value || 5000) });
  return `✅ 已入退货站点 (${res.refund?._id || packageId})：先付织女 ¥${formatFenToYuan(res.advanceFen)}，待重售尾款 ¥${formatFenToYuan(res.remainingBalanceFen)}。`;
}, true);

bindRowAction("afterSaleList", "button[data-ref-approve]", "afterSaleResult", "⛔ 处理失败：", async (btn) => {
  const res = await callAdmin("admin.resolveRefund", { refundId: btn.dataset.refId, approve: btn.dataset.refApprove === "true" });
  return `✅ 退款单 ${res._id || btn.dataset.refId} 已处理 -> ${res.status}`;
});

bindRowAction("afterSaleList", "button[data-resale-id]", "afterSaleResult", "⛔ 补付失败：", async (btn, row) => {
  const res = await callAdmin("admin.completeReturnStationResale", {
    refundId: btn.dataset.resaleId,
    resaleOrderId: row?.querySelector("input[data-resale-ord]")?.value?.trim() || "",
  });
  return `✅ 退货件已重售，补付织女尾款 ¥${formatFenToYuan(res.paidBalanceFen)}。`;
});

bindRowAction("afterSaleList", "button[data-claim-id]", "afterSaleResult", "⛔ 理赔登记失败：", async (btn, row) => {
  const res = await callAdmin("admin.recordCourierClaimRecovery", {
    refundId: btn.dataset.claimId,
    claimedFen: Number(row?.querySelector("input[data-claim-fen]")?.value || 0),
    claimRefNo: `CLAIM_${Date.now()}`,
  });
  return `✅ 快递理赔已到账 ¥${formatFenToYuan(res.courierClaimedFen || 0)}，已冲减平台垫付。`;
});

$("arbitrateList")?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-approve]");
  if (!btn) return;
  withBusy(rowButtons(btn), async () => {
    const row = btn.closest(".list-item");
    const approve = btn.dataset.approve === "true";
    const reviewId = btn.dataset.rev || "";
    const rejectReason = !approve ? row?.querySelector("input[data-arb-reason]")?.value?.trim() || undefined : undefined;
    try {
      await callAdmin("admin.arbitratePhotoReview", { reviewId, approve, ...(rejectReason ? { rejectReason } : {}) });
      invalidateOverviewCache();
      if (row) {
        const span = document.createElement("span");
        span.textContent = `✅ 已完成 10 秒仲裁 (${reviewId})：${approve ? "通过并解锁扫码装袋" : "已退回返修"}`;
        row.replaceChildren(span);
        lastRenderedHtml.delete("arbitrateList");
      }
    } catch (err) {
      if (row) {
        let errNode = row.querySelector(".list-error");
        if (!errNode) { errNode = document.createElement("div"); errNode.className = "list-error"; row.appendChild(errNode); }
        errNode.textContent = `⛔ 仲裁失败：${errMsg(err)}`;
      }
    }
  });
});

bindAdminAction("btnApproveWeaver", "funnelResult", "⛔ 开通失败：", async () => {
  const weaverNo = $("funnelWeaverNo").value.trim();
  const res = await callAdmin("admin.funnelApproveContract", {
    userId: $("funnelUserId").value.trim(),
    ...(weaverNo ? { weaverNo } : {}),
    contractVersion: $("funnelContractVer")?.value.trim() || "v2026.11",
  });
  return `🎉 已确认协议 (${res.contractVersion || "v2026.11"}) 签署并正式开通织女 ${res.weaverNo}（零押金 · 初始排产池：${res.pool}）！`;
}, true);

bindAdminAction("btnExportYarnCsv", "yarnCsvPreview", "⛔ 导出失败：", async () => {
  const weekKey = $("yarnWeekKey").value.trim();
  const res = await callAdmin("admin.exportSupplierYarnCsv", { weekKey });
  if (!res.exportedClaimCount) {
    return `ℹ️ 自然周 ${weekKey} 暂无待发货线材申领单（0 笔），无需下载导出。`;
  }
  downloadTextFile(`jzh-supplier-yarn-${weekKey}.csv`, res.csvContent);
  return res.csvContent;
});

if ($("manualBatchIdInput") && latestBatchId && !$("manualBatchIdInput").value.trim()) {
  $("manualBatchIdInput").value = latestBatchId;
}

bindAdminAction("btnExportBankCsv", "bankCsvPreview", "⛔ 导出失败：", async () => {
  const res = await callAdmin("admin.exportBankPayoutCsv");
  if (!res.payeeCount) {
    return "ℹ️ 当前暂无签收满 7 天的待结款织女（0 人），无需生成网银代发单。";
  }
  latestBatchId = res.batchId || "";
  storageSet(batchKey(), latestBatchId);
  if ($("manualBatchIdInput") && latestBatchId) $("manualBatchIdInput").value = latestBatchId;
  downloadTextFile(`bank-payout-${res.batchId}.csv`, res.csvContent);
  setStepProgress("stepPayout", 2);
  return res.csvContent;
}, true);

async function confirmPayoutBatch(batchId) {
  const cleanId = String(batchId || "").trim();
  if (!cleanId) return setText("bankCsvPreview", "⛔ 请先生成结款单，或选择/手动输入待核销的 batchId。");
  const res = await callAdmin("admin.confirmBankPayoutPaid", { batchId: cleanId });
  setText("bankCsvPreview", `✅ 批次 ${cleanId} 已核销：共完成 ${res.paidPayees} 位织女汇款（结清 ${res.settledPackages} 个订单包）。`);
  clearActiveBatch(cleanId);
  setStepProgress("stepPayout", 3, true);
  await refreshAfterMutation();
}

bindAdminAction("btnConfirmBankPaid", "bankCsvPreview", "⛔ 核销失败：", async () => {
  await confirmPayoutBatch($("manualBatchIdInput")?.value?.trim() || latestBatchId || storageGet(batchKey()));
});

bindRowAction("openSettlementBatchesList", "button[data-payout-action]", "bankCsvPreview", "⛔ 批次操作失败：", async (btn, row) => {
  const act = btn.dataset.payoutAction;
  const batchId = btn.dataset.batchId || "";
  if (act === "confirm") return confirmPayoutBatch(batchId);
  if (act === "redownload") {
    const res = await callAdmin("admin.redownloadBankPayoutCsv", { batchId });
    downloadTextFile(`bank-payout-${res.batchId || batchId}.csv`, res.csvContent);
    return res.csvContent;
  }
  if (act === "void") {
    const reason = row?.querySelector("input[data-void-reason]")?.value?.trim() || "";
    if (!reason) return "⛔ 请先在同行填写作废原因后再点「作废重开」。";
    await callAdmin("admin.voidSettlementBatch", { batchId, reason });
    setText("bankCsvPreview", `✅ 结款批次 ${batchId} 已作废重开（原因：${reason}），现在可重新生成新批次。`);
    clearActiveBatch(batchId);
    await refreshAfterMutation();
  }
}, false);

const btnAdminLogin = $("btnAdminLogin");
btnAdminLogin?.addEventListener("click", () =>
  withBusy([btnAdminLogin], async () => {
    const url = endpointInput.value.trim();
    const passcode = jwtInput.value.trim();
    if (!url) return alert("请先填写 CloudBase HTTP 触发地址");
    if (!passcode) return alert("请在输入框中填入运营口令");
    try {
      const data = await callAdmin("admin.login", { passcode }, { skipAuth: true });
      if (!data?.token) throw new Error("[LOGIN_FAIL] 登录失败");
      jwtInput.value = data.token;
      storageSet(JWT_SESSION_KEY, data.token);
      latestBatchId = storageGet(batchKey());
      const authDrawer = $("authDrawer");
      if (authDrawer) delete authDrawer.dataset.userToggled;
      updateModeBadge({ autoRefresh: false });
      syncCredentialsToWorkstation().catch(() => {});
      await refreshAfterMutation();
      if ($("ws-settings")?.classList.contains("active")) {
        await loadSettingsSnapshot();
      }
    } catch (err) {
      alert(`登录失败：${errMsg(err)}`);
    }
  }),
);
jwtInput?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !looksLikeJwt(jwtInput.value.trim())) btnAdminLogin?.click();
});

function pushPairingCodeToExtension(pairingCode, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const requestId = `pair_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      window.removeEventListener("message", onMsg);
      clearTimeout(timer);
      resolve(res);
    };
    const onMsg = (ev) => {
      if (ev.source !== window) return;
      const d = ev.data;
      if (!d || d.type !== "WXTZ_COPILOT_PAIR_RESULT") return;
      if (d.requestId && d.requestId !== requestId) return;
      finish({ bridged: true, ok: Boolean(d.ok), error: d.error });
    };
    const timer = setTimeout(() => finish({ bridged: false, ok: false }), timeoutMs);
    window.addEventListener("message", onMsg);
    window.postMessage({ type: "WXTZ_COPILOT_PAIR_PUSH", pairingCode, requestId }, window.location.origin);
  });
}

function encodePairingCode(url, data) {
  const rawJson = JSON.stringify({
    e: url,
    d: data.deviceId,
    r: data.refreshToken,
    ...(data.token ? { t: data.token } : {}),
    ...(typeof data.expiresAt === "number" ? { x: data.expiresAt } : {}),
    ...(typeof data.refreshExpiresAt === "number" ? { rx: data.refreshExpiresAt } : {}),
  });
  const b64 = btoa(unescape(encodeURIComponent(rawJson))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `wxtz-pair:${b64}`;
}

const btnCopyCopilotPair = $("btnCopyCopilotPair");
btnCopyCopilotPair?.addEventListener("click", () =>
  withBusy([btnCopyCopilotPair], async () => {
    const url = endpointInput.value.trim();
    if (!url || !looksLikeJwt(jwtInput.value.trim())) return alert("请先登录运营总控台后再生成插件一键配对码");
    try {
      const data = await callAdmin("admin.issueDeviceSession", { deviceLabel: "doudian-copilot-pair" });
      if (!data?.deviceId || !data?.refreshToken) throw new Error("服务端未返回设备配对凭证");
      const pairingCode = encodePairingCode(url, data);
      const prev = btnCopyCopilotPair.textContent || "插件一键配对";
      const bridgeRes = await pushPairingCodeToExtension(pairingCode, document.documentElement.dataset.wxtzCopilotInstalled === "1" ? 5000 : 1200);
      if (bridgeRes.bridged && bridgeRes.ok) {
        btnCopyCopilotPair.textContent = "已一键配对插件 ✓";
      } else {
        const ok = await copyTextSafe(pairingCode);
        btnCopyCopilotPair.textContent = ok ? "已复制配对码 ✓" : "复制失败";
        if (bridgeRes.bridged && !bridgeRes.ok && bridgeRes.error) {
          alert(`插件直连未成功（已复制配对码兜底）：${bridgeRes.error}`);
        }
      }
      setTimeout(() => { btnCopyCopilotPair.textContent = prev; }, 2500);
    } catch (err) {
      alert(`生成配对码失败：${errMsg(err)}`);
    }
  }),
);

(async function bootstrapEndpoint() {
  if (endpointInput.value.trim()) return;
  if (location.hostname.endsWith(".tcloudbaseapp.com")) {
    const hostPrefix = location.hostname.replace(/\.tcloudbaseapp\.com$/, "");
    const region =
      endpointInput?.dataset?.region?.trim() ||
      document.documentElement?.dataset?.region?.trim() ||
      document.querySelector('meta[name="wxtz-tcb-region"]')?.getAttribute("content")?.trim() ||
      "ap-shanghai";
    endpointInput.value = `https://${hostPrefix}.${region}.app.tcloudbase.com/wxtz-api`;
    const cached = storageGet(JWT_SESSION_KEY);
    if (cached && !jwtInput.value.trim()) jwtInput.value = cached;
    latestBatchId = storageGet(batchKey());
    updateModeBadge();
    return;
  }
  if (location.protocol !== "http:") return;
  try {
    const res = await fetch("/__dev/bootstrap");
    if (!res.ok) return;
    const info = await res.json();
    if (endpointInput.value.trim() || jwtInput.value.trim()) return;
    if (info?.mode === "local-dev" && info.apiUrl && info.adminToken) {
      endpointInput.value = info.apiUrl;
      jwtInput.value = info.adminToken;
      latestBatchId = storageGet(batchKey());
      updateModeBadge();
      syncCredentialsToWorkstation().catch(() => {});
    }
  } catch {
  }
})();

// ============================================================================
// 一体化本机工作站（ws://127.0.0.1:3881）+ 商品与图解工坊（一次录入三端建品）
// ============================================================================
const WORKSTATION_HTTP = "http://127.0.0.1:3881";
const WORKSTATION_WS = "ws://127.0.0.1:3881";
const FORBIDDEN_TITLE_WORDS = [
  "零抽佣", "公益", "慈善", "助残", "儿童玩具", "婴幼儿玩具",
  "国家级", "世界级", "最高级", "第一品牌", "全网第一", "全网最低", "最便宜", "绝对", "极品", "顶级", "万能", "秒杀全网",
];

let wsOnline = false;
let wsConn = null;
let wsReconnectTimer = null;
let lastSafeStockPlan = null;
let studioAssets = { patterns: [], styles: [], products: [], yarns: [] };
let lastWsState = null;
let localWsNotices = [];

function formatWorkstationError(err) {
  const raw = errMsg(err);
  if (/Failed to fetch|NetworkError|Load failed|ECONNREFUSED|fetch failed/i.test(raw)) {
    return "本机工作站未启动（请先在终端运行 npm run workstation）";
  }
  return raw;
}

function renderExceptionInboxMerged() {
  const inbox = $("wsExceptionInbox");
  if (!inbox) return;
  const remoteList = Array.isArray(lastWsState?.exceptions) ? lastWsState.exceptions : [];
  const all = [...localWsNotices, ...remoteList];
  if (all.length === 0) {
    inbox.classList.add("hidden");
    inbox.innerHTML = "";
    return;
  }
  inbox.classList.remove("hidden");
  inbox.innerHTML = all
    .map((exc) => {
      const id = escapeHtml(exc.id);
      const isLocal = Boolean(exc._local);
      const copyBtn = exc.evidenceCopy
        ? `<button class="btn-ghost" type="button" data-copy-text="${escapeHtml(exc.evidenceCopy)}">复制无敏举证</button>`
        : "";
      const xlsxBtn = exc.fallbackXlsxAction
        ? `<button class="btn-ghost" type="button" data-ws-xlsx="${escapeHtml(exc.fallbackXlsxAction)}">下载官方 .xlsx 兜底</button>`
        : "";
      const reconcileBtn = exc.kind === "awaiting_confirm"
        ? `<button class="btn-primary" type="button" data-ws-reconcile-now="1">我已点确认 · 立即回流运单</button>`
        : "";
      const dismissBtn = isLocal
        ? `<button class="btn-ghost" type="button" data-ws-dismiss-local="${id}">知道了</button>`
        : `<button class="btn-ghost" type="button" data-ws-resolve="${id}">已处理</button>`;
      return `<div class="exc-card ${exc.severity === "critical" ? "critical" : ""}">
        <div><strong>${exc.severity === "critical" ? "🚨" : "⚠️"} ${escapeHtml(exc.title)}</strong><div class="muted row-sub">${escapeHtml(exc.detail)}</div></div>
        <div class="btn-group">${reconcileBtn}${copyBtn}${xlsxBtn}${dismissBtn}</div>
      </div>`;
    })
    .join("");
}

function showLocalWorkstationNotice(title, detail, severity = "warn") {
  localWsNotices = localWsNotices.filter((n) => n.title !== title);
  localWsNotices.unshift({ id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, title, detail, severity, _local: true });
  if (localWsNotices.length > 5) localWsNotices.length = 5;
  renderExceptionInboxMerged();
}

function computeTitleBytes(title) {
  let bytes = 0;
  for (const ch of String(title || "").trim()) bytes += (ch.codePointAt(0) || 0) <= 0x7f ? 1 : 2;
  return bytes;
}

function parseLines(id) {
  return String($(id)?.value || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseShipModeSelect(val) {
  if (val === "spot_24") return { kind: "spot", hours: 24 };
  if (val === "spot_48") return { kind: "spot", hours: 48 };
  if (val === "presale_7") return { kind: "presale", days: 7 };
  return { kind: "presale", days: 5 };
}

function downloadBlobFile(filename, blob) {
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 2000);
}

async function callWorkstation(route, body) {
  const opts = body !== undefined
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    : { method: "GET" };
  let res;
  try {
    res = await fetch(`${WORKSTATION_HTTP}${route}`, opts);
  } catch (err) {
    throw new Error(formatWorkstationError(err));
  }
  const json = await parseResponseJson(res);
  if (!json.ok) throw new Error(json.message || "本机工作站调用失败");
  return json.data;
}

async function syncCredentialsToWorkstation() {
  if (!wsOnline) return;
  const url = endpointInput.value.trim();
  const token = jwtInput.value.trim();
  if (!url || !looksLikeJwt(token)) return;
  await callWorkstation("/api/workstation/config", {
    cloudEndpointUrl: url,
    cloudAdminToken: token,
  });
}

function renderWorkstationState(snap) {
  if (!snap || typeof snap !== "object") return;
  lastWsState = snap;
  const dot = $("wsDot");
  const title = $("wsStatusTitle");
  const taskEl = $("wsTaskText");
  if (dot) dot.className = `ws-dot ${snap.running ? "busy" : "online"}`;
  if (title) {
    title.textContent = snap.running ? "电脑助手干活中…" : "电脑助手在线";
  }
  if (taskEl) {
    const sweep = snap.lastReadonlySweep;
    const sweepText = sweep
      ? `｜最近巡检：商品 ${sweep.products?.length ?? 0} · 订单 ${sweep.ordersCount ?? 0} · 售后 ${sweep.aftersalesCount ?? 0} · 包裹 ${sweep.parcelsCount ?? 0} · 地址 ${sweep.addressBook?.normalAddressCount ?? 0}/500`
      : "";
    taskEl.textContent = `${snap.currentTaskText || "待命"}${sweepText}`;
  }
  if ($("wsDriverSelect") && snap.config?.channelDriver) $("wsDriverSelect").value = snap.config.channelDriver;
  if ($("wsModeSelect") && snap.config?.autopilotMode) $("wsModeSelect").value = snap.config.autopilotMode;
  renderExceptionInboxMerged();
}

function setWorkstationOffline() {
  wsOnline = false;
  const dot = $("wsDot");
  if (dot) dot.className = "ws-dot offline";
  setText("wsStatusTitle", "电脑助手未开");
  const taskEl = $("wsTaskText");
  if (taskEl) taskEl.innerHTML = "没启动也没关系，手机纯看盘和审批不受影响；需要自动操作抖店时在电脑运行 <code>npm run workstation</code>";
}

function connectWorkstationWs() {
  if (location.protocol !== "http:" || typeof WebSocket === "undefined") return;
  if (wsConn && (wsConn.readyState === WebSocket.OPEN || wsConn.readyState === WebSocket.CONNECTING)) return;
  try {
    const ws = new WebSocket(WORKSTATION_WS);
    wsConn = ws;
    ws.addEventListener("open", () => {
      wsOnline = true;
      localWsNotices = localWsNotices.filter((n) => !n.detail.includes("npm run workstation"));
      renderExceptionInboxMerged();
      syncCredentialsToWorkstation().catch(() => {});
    });
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || "{}"));
        if (msg.type === "workstation_state") renderWorkstationState(msg.data);
      } catch {}
    });
    ws.addEventListener("close", () => {
      if (wsConn === ws) wsConn = null;
      setWorkstationOffline();
      if (!wsReconnectTimer) {
        wsReconnectTimer = setTimeout(() => { wsReconnectTimer = null; connectWorkstationWs(); }, 4000);
      }
    });
    ws.addEventListener("error", () => {
      try { ws.close(); } catch {}
    });
  } catch {
    setWorkstationOffline();
  }
}
connectWorkstationWs();

$("wsDriverSelect")?.addEventListener("change", async (e) => {
  const prev = lastWsState?.config?.channelDriver || "ego_cdp";
  if (!wsOnline) {
    e.target.value = prev;
    showLocalWorkstationNotice("无法切换执行驱动", "本机工作站未启动（请先在终端运行 npm run workstation）");
    return;
  }
  try {
    const snap = await callWorkstation("/api/workstation/config", { channelDriver: e.target.value });
    renderWorkstationState(snap);
  } catch (err) {
    e.target.value = prev;
    showLocalWorkstationNotice("切换执行驱动未生效", formatWorkstationError(err));
  }
});

$("wsModeSelect")?.addEventListener("change", async (e) => {
  const prev = lastWsState?.config?.autopilotMode || "confirm_once";
  if (!wsOnline) {
    e.target.value = prev;
    showLocalWorkstationNotice("无法切换发件档位", "本机工作站未启动（请先在终端运行 npm run workstation）");
    return;
  }
  try {
    const snap = await callWorkstation("/api/workstation/config", { autopilotMode: e.target.value });
    renderWorkstationState(snap);
  } catch (err) {
    e.target.value = prev;
    showLocalWorkstationNotice("切换发件档位失败", formatWorkstationError(err));
  }
});

for (const [btnId, route, label] of [
  ["btnWsReadonlySweep", "/api/workstation/sync-readonly", "6 页只读巡检"],
  ["btnWsSyncOrders", "/api/workstation/sync-orders", "旁路抓单拦退"],
  ["btnWsReconcile", "/api/workstation/reconcile", "包裹与运费对账"],
  ["btnWsDispatchWave", "/api/workstation/dispatch", "5 锁在线寄件"],
  ["btnWsStop", "/api/workstation/stop", "暂停自动巡航"],
]) {
  const btn = $(btnId);
  btn?.addEventListener("click", () =>
    withBusy([btn], async () => {
      try {
        await syncCredentialsToWorkstation();
        await callWorkstation(route, {});
        if (route !== "/api/workstation/stop") refreshAfterMutation().catch(() => {});
      } catch (err) {
        showLocalWorkstationNotice(`${label}暂不可用`, formatWorkstationError(err));
      }
    }),
  );
}

$("wsExceptionInbox")?.addEventListener("click", (e) => {
  const localDismiss = e.target.closest("button[data-ws-dismiss-local]");
  if (localDismiss) {
    localWsNotices = localWsNotices.filter((n) => n.id !== localDismiss.dataset.wsDismissLocal);
    renderExceptionInboxMerged();
    return;
  }
  const resolveBtn = e.target.closest("button[data-ws-resolve]");
  if (resolveBtn) {
    callWorkstation("/api/workstation/resolve-exception", { id: resolveBtn.dataset.wsResolve })
      .then(renderWorkstationState)
      .catch((err) => showLocalWorkstationNotice("异常确认失败", formatWorkstationError(err)));
    return;
  }
  const reconcileNowBtn = e.target.closest("button[data-ws-reconcile-now]");
  if (reconcileNowBtn) {
    withBusy([reconcileNowBtn], async () => {
      try {
        await syncCredentialsToWorkstation();
        await callWorkstation("/api/workstation/reconcile", {});
        await refreshAfterMutation();
      } catch (err) {
        showLocalWorkstationNotice("回流运单失败", formatWorkstationError(err));
      }
    });
    return;
  }
  const xlsxBtn = e.target.closest("button[data-ws-xlsx]");
  if (xlsxBtn) {
    if (xlsxBtn.dataset.wsXlsx === "product") $("btnDownloadProductXlsx")?.click();
    else $("btnDownloadStockXlsx")?.click();
  }
});

// 待发台单组一键 5 锁填单 / 仅填单预览
$("readyShipGroups")?.addEventListener("click", (e) => {
  const fullBtn = e.target.closest("button[data-ws-dispatch-weaver]");
  const assistBtn = e.target.closest("button[data-ws-dispatch-assist]");
  const btn = fullBtn || assistBtn;
  if (!btn) return;
  const weaverId = fullBtn ? fullBtn.dataset.wsDispatchWeaver : assistBtn.dataset.wsDispatchAssist;
  const weaverNo = btn.dataset.wsDispatchNo || weaverId;
  const mode = assistBtn ? "assist_fill" : ($("wsModeSelect")?.value || "confirm_once");
  withBusy(rowButtons(btn), async () => {
    try {
      await syncCredentialsToWorkstation();
      const res = await callWorkstation("/api/workstation/dispatch", { singleWeaverId: weaverId, mode });
      const detail = (res.details || []).find((d) => d.weaverId === weaverId) || (res.details || [])[0];
      if (!detail || detail.outcome === "skipped") {
        setText("readyShipResult", `ℹ️ ${weaverNo} 当前无可发待约取件订单（${detail?.reason || "队列为空"}）。`);
      } else if (detail.outcome === "blocked") {
        setText("readyShipResult", `⛔ ${weaverNo} 已被 5 锁拦停：${detail.reason || "未通过安全校验"}`);
      } else if (detail.outcome === "assist_filled") {
        setStepProgress("stepDispatch", 2);
        setText("readyShipResult", `✅ 已为 ${weaverNo} 在抖店「在线寄件」自动填好预览单（仅填单不提交），请切换窗口查看。`);
      } else if (detail.outcome === "awaiting_confirm") {
        setStepProgress("stepDispatch", 3);
        setText("readyShipResult", `✅ ${weaverNo} 5 锁全绿！已高亮抖店「寄件并发货」按钮，人工点 1 下后点顶栏「包裹/运费对账」即可回流运单。`);
      } else {
        setStepProgress("stepDispatch", 3, true);
        const tracks = (detail.trackingNos || []).join("、") || "已触发提交";
        setText("readyShipResult", `✅ ${weaverNo} 5 锁发件已提交并捕获运单：${tracks}`);
        await refreshAfterMutation();
      }
    } catch (err) {
      setText("readyShipResult", `⛔ ${weaverNo} 发件失败：${formatWorkstationError(err)}`);
    }
  });
});

// Stock -> Doudian 免审同步 & .xlsx 下载
bindAdminAction("btnSyncStockToDoudian", "stockSyncResult", "⛔ 同步抖店库存失败：", async () => {
  await syncCredentialsToWorkstation();
  const res = await callWorkstation("/api/workstation/sync-stock", {
    horizonDays: Number($("horizonDays").value || 5),
    shareWeights: { "TZ-SASA-01": Number($("weightSasa").value || 70), "TZ-PAPA-01": Number($("weightPapa").value || 30) },
  });
  return `✅ 抖店免审改库存完成：更新 ${res.updated} 款，已对齐 ${res.skippedAligned} 款，异常 ${res.readbackMismatches?.length ?? 0} 项。`;
});

bindAdminAction("btnDownloadStockXlsx", "stockSyncResult", "⛔ 生成库存模板失败：", async () => {
  const plan = lastSafeStockPlan || (await callAdmin("admin.liveSafeStockPlan", {
    horizonDays: Number($("horizonDays").value || 5),
    shareWeights: { "TZ-SASA-01": Number($("weightSasa").value || 70), "TZ-PAPA-01": Number($("weightPapa").value || 30) },
  }));
  lastSafeStockPlan = plan;
  const targets = Object.entries(plan).map(([skuCode, v]) => ({ skuCode, targetStock: v.totalSafeQty }));
  let res;
  try {
    res = await fetch(`${WORKSTATION_HTTP}/api/workstation/xlsx/stock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targets }),
    });
  } catch (err) {
    throw new Error(formatWorkstationError(err));
  }
  if (!res.ok) throw new Error(`HTTP_${res.status}（请先运行 npm run workstation）`);
  downloadBlobFile(`doudian-stock-sync-${Date.now()}.xlsx`, await res.blob());
  return `✅ 已下载抖店官方批量改库存 .xlsx（共 ${targets.length} 款），可直接上传至「库存管理 → 批量导入」。`;
});

// 地址库行：去抖店预填新址 / 3 锁核验可删
$("doudianAddressTodoList")?.addEventListener("click", (e) => {
  const prefillBtn = e.target.closest("button[data-ws-addr-prefill]");
  const checkBtn = e.target.closest("button[data-ws-addr-check]");
  const btn = prefillBtn || checkBtn;
  if (!btn) return;
  withBusy(rowButtons(btn), async () => {
    try {
      await syncCredentialsToWorkstation();
      if (prefillBtn) {
        const uid = prefillBtn.dataset.wsAddrPrefill;
        const queue = await callAdmin("admin.listDoudianDispatchQueue", {});
        const todo = (queue.addressTodos || []).find((t) => t.userId === uid);
        if (!todo?.address) throw new Error("该织女尚未登记完整家庭发件地址");
        const res = await callWorkstation("/api/workstation/address-sync", {
          kind: "prefill_new",
          weaverId: uid,
          weaverNo: todo.weaverNo,
          alias: todo.doudianAddressAlias,
          contactPhone: todo.address.contactPhone,
          province: todo.address.province,
          city: todo.address.city,
          district: todo.address.district,
          detail: todo.address.detail,
          smartFillLine: todo.smartFillLine,
        });
        setText("doudianAddressTodoResult", res.readyForSmsInput
          ? `✅ 已在 ego lite 打开并预填 ${todo.doudianAddressAlias}（售后备注已清空），请在浏览器填入短信验证码提交。`
          : `⛔ 预填拦截：${res.blockReason || "未知原因"}`);
      } else if (checkBtn) {
        const res = await callWorkstation("/api/workstation/address-sync", {
          kind: "verify_delete_3locks",
          weaverId: checkBtn.dataset.wsAddrCheck,
          weaverNo: checkBtn.dataset.wsAddrNo,
        });
        setText("doudianAddressTodoResult", res.safeToDelete
          ? `✅ 3 锁全绿：${checkBtn.dataset.wsAddrNo} 零在途且非默认发/退货地址，可安全删除旧址。`
          : `⛔ 3 锁拦停：${res.blockReason || "禁止删除"}`);
      }
    } catch (err) {
      setText("doudianAddressTodoResult", `⛔ 工作站地址操作失败：${errMsg(err)}`);
    }
  });
});

// ============================================================================
// ② 商品与图解工坊（三端同源建品）实时预检与提交
// ============================================================================
function updateTitlePreviewMeter() {
  const el = $("catTitleByteHint");
  const title = $("catTitle")?.value?.trim() || "";
  if (!el) return;
  const bytes = computeTitleBytes(title);
  const hits = FORBIDDEN_TITLE_WORDS.filter((w) => title.includes(w));
  const lenOk = bytes >= 15 && bytes <= 60;
  if (lenOk && hits.length === 0) {
    el.className = "studio-meter ok";
    el.textContent = `✅ 标题预检通过：共 ${bytes} / 60 字节（约 ${Math.round(bytes / 2)} 汉字），0 合规禁用词`;
  } else {
    el.className = "studio-meter err";
    const msgs = [];
    if (bytes < 15) msgs.push(`当前 ${bytes} 字节，至少还差 ${Math.ceil((15 - bytes) / 2)} 汉字`);
    if (bytes > 60) msgs.push(`当前 ${bytes} 字节，超出上限约 ${Math.ceil((bytes - 60) / 2)} 汉字`);
    if (hits.length) msgs.push(`命中红线词：${hits.join("、")}`);
    el.textContent = `⛔ ${msgs.join("；")}`;
  }
}

function updateCostPreviewMeter() {
  const el = $("catCostHint");
  if (!el) return;
  try {
    const bom = JSON.parse($("catYarnBomJson")?.value || "[]");
    const yarnById = new Map((studioAssets.yarns || []).map((y) => [y._id, y]));
    let matFen = 0;
    for (const item of Array.isArray(bom) ? bom : []) {
      const y = yarnById.get(item.yarnCode);
      const unitW = y?.unitWeightG || 50;
      const unitCost = y?.unitCostFen || 400;
      const consumed = Math.ceil((Number(item.netWeightG || 0) * 11000) / 10000);
      matFen += Math.ceil((consumed * unitCost) / unitW);
    }
    const craftFen = Math.round(Number($("catCraftFeeYuan")?.value || 0) * 100);
    const poolFen = Math.round(Number($("catYarnPoolYuan")?.value || 0) * 100);
    const priceFen = Math.round(Number($("catPriceYuan")?.value || 0) * 100);
    const floorFen = craftFen + poolFen + 300;
    const ok = poolFen >= matFen && priceFen >= floorFen;
    el.className = `studio-meter ${ok ? "ok" : "err"}`;
    el.textContent = ok
      ? `✅ BOM 含 10% 损耗材料费 ¥${formatFenToYuan(matFen)}｜线材池计提 ¥${formatFenToYuan(poolFen)} 不亏空｜售价 ¥${formatFenToYuan(priceFen)} ≥ 成本底线 ¥${formatFenToYuan(floorFen)}`
      : `⛔ 材料费 ¥${formatFenToYuan(matFen)}，线材池计提须 ≥ 材料费且售价须 ≥ ¥${formatFenToYuan(floorFen)}`;
  } catch {
    el.className = "studio-meter err";
    el.textContent = "⛔ 毛线 BOM JSON 格式非法，请核对";
  }
}

async function loadCatalogStudioAssets() {
  const data = await callAdmin("admin.listCatalogStudioAssets", {});
  studioAssets = data || studioAssets;
  const sel = $("catPatternSelect");
  if (sel && Array.isArray(studioAssets.patterns) && studioAssets.patterns.length > 0) {
    const styleByPat = new Map((studioAssets.styles || []).map((s) => [s.patternId, s]));
    sel.innerHTML = studioAssets.patterns
      .map((p) => {
        const st = styleByPat.get(p._id);
        return `<option value="${escapeHtml(p._id)}">${escapeHtml(p._id)}（${escapeHtml(st?.name || p.skuCode)}）</option>`;
      })
      .join("");
    applySelectedPatternDefaults();
  }
  updateTitlePreviewMeter();
  updateCostPreviewMeter();
}

function applySelectedPatternDefaults() {
  const patId = $("catPatternSelect")?.value;
  const st = (studioAssets.styles || []).find((s) => s.patternId === patId);
  if (st) {
    if ($("catStandardMin")) $("catStandardMin").value = String(st.standardMin);
    if ($("catCraftFeeYuan")) $("catCraftFeeYuan").value = String(Number((st.craftFeeFen / 100).toFixed(2)));
    if ($("catYarnPoolYuan")) $("catYarnPoolYuan").value = String(Number((st.yarnPoolAccrualFen / 100).toFixed(2)));
    if ($("catYarnBomJson") && Array.isArray(st.yarnBom)) $("catYarnBomJson").value = JSON.stringify(st.yarnBom);
  }
  updateCostPreviewMeter();
}

$("catPatternSelect")?.addEventListener("change", applySelectedPatternDefaults);
for (const id of ["catTitle"]) $(id)?.addEventListener("input", updateTitlePreviewMeter);
for (const id of ["catCraftFeeYuan", "catYarnPoolYuan", "catPriceYuan", "catYarnBomJson"]) {
  $(id)?.addEventListener("input", updateCostPreviewMeter);
}
updateTitlePreviewMeter();
updateCostPreviewMeter();

function collectCatalogPublishPayload() {
  const shipMode = parseShipModeSelect($("catShipMode")?.value || "presale_5");
  let yarnBom;
  try {
    yarnBom = parseJsonSafe($("catYarnBomJson")?.value?.trim() || "[]", "毛线配方");
  } catch (err) {
    const fold = $("foldCatalogAdvanced");
    if (fold) fold.open = true;
    throw err;
  }
  return {
    skuCode: $("catSkuCode")?.value?.trim() || "",
    title: $("catTitle")?.value?.trim() || "",
    patternId: $("catPatternSelect")?.value || "pat_sasa_01",
    standardMin: Number($("catStandardMin")?.value || 90),
    yarnBom,
    craftFeeFen: Math.round(Number($("catCraftFeeYuan")?.value || 0) * 100),
    yarnPoolAccrualFen: Math.round(Number($("catYarnPoolYuan")?.value || 0) * 100),
    priceFen: Math.round(Number($("catPriceYuan")?.value || 0) * 100),
    saleType: shipMode.kind === "spot" ? "ready_stock" : "made_to_order",
    shipMode,
    enableCustomEmbroiderySku: Boolean($("catEnableCustom")?.checked),
    customEmbroideryExtraFen: Math.round(Number($("catCustomExtraYuan")?.value || 0) * 100),
    templateProductId: $("catTemplateProductId")?.value?.trim() || "3858030749064233873",
    leafCategoryId: $("catLeafCategoryId")?.value?.trim() || "1000005698",
    publishAction: $("catPublishAction")?.value || "save_draft",
    mainImagePaths: parseLines("catMainImagePaths"),
    detailImagePaths: parseLines("catDetailImagePaths"),
  };
}

bindAdminAction("btnPublishCloudOnly", "catPublishResult", "⛔ 云端建品失败：", async () => {
  const payload = collectCatalogPublishPayload();
  const res = await callAdmin("admin.publishUnifiedCatalogItem", payload);
  setStepProgress("stepCatalog", 3);
  return `✅ 云端原子落库成功：款式 ${res.style._id} + 小程序商品 ${res.product._id}，实时安全初始库存 ${res.initialSafeStock} 件（BOM 材料费 ¥${formatFenToYuan(res.style.materialCostFen)}）。`;
});

bindAdminAction("btnPublishUnifiedAndClone", "catPublishResult", "⛔ 一键三端建品失败：", async () => {
  const payload = collectCatalogPublishPayload();
  if (payload.publishAction === "submit_publish" && !confirm("确认直接提交抖店发布审核？（建议默认使用「保存草稿」）")) {
    return false;
  }
  const cloudRes = await callAdmin("admin.publishUnifiedCatalogItem", payload);
  setStepProgress("stepCatalog", 3);
  await syncCredentialsToWorkstation();
  const cloneRes = await callWorkstation("/api/workstation/create-product", { spec: cloudRes.doudianDraftSpec });
  if (cloneRes.ok) {
    setStepProgress("stepCatalog", 3, true);
    return `🎉 三端建品闭环完成：云端 ${cloudRes.style._id}（安全库存 ${cloudRes.initialSafeStock} 件）+ 抖店母版克隆已收口（${cloneRes.mode}，读回商家编码 ${cloneRes.readbackVerified?.skuCodes?.join("/") || payload.skuCode}）。`;
  }
  return `⚠️ 云端落库已成功（${cloudRes.style._id}），抖店克隆已降级为官方 .xlsx 模板（${cloneRes.fallbackXlsxFileName || "可点击右侧下载"}）：${(cloneRes.warnings || []).join("；")}`;
});

bindAdminAction("btnDownloadProductXlsx", "catPublishResult", "⛔ 生成建品模板失败：", async () => {
  const payload = collectCatalogPublishPayload();
  const skus = payload.enableCustomEmbroiderySku
    ? [
        { specLabel: "常规款（7天无理由）", skuCode: payload.skuCode, priceFen: payload.priceFen, initialSafeStock: 5 },
        { specLabel: "纯毛线直绣定制（不可退）", skuCode: `${payload.skuCode}-CUST`, priceFen: payload.priceFen + payload.customEmbroideryExtraFen, initialSafeStock: 5 },
      ]
    : [{ skuCode: payload.skuCode, priceFen: payload.priceFen, initialSafeStock: 5 }];
  const spec = {
    skuCode: payload.skuCode,
    templateProductId: payload.templateProductId,
    leafCategoryId: payload.leafCategoryId,
    title: payload.title,
    mainImagePaths: payload.mainImagePaths,
    detailImagePaths: payload.detailImagePaths,
    shipMode: payload.shipMode,
    skus,
    publishAction: payload.publishAction,
  };
  let res;
  try {
    res = await fetch(`${WORKSTATION_HTTP}/api/workstation/xlsx/product`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec }),
    });
  } catch (err) {
    throw new Error(formatWorkstationError(err));
  }
  if (!res.ok) throw new Error(`HTTP_${res.status}（请先运行 npm run workstation）`);
  downloadBlobFile(`doudian-goods-import-${payload.skuCode || "draft"}.xlsx`, await res.blob());
  setStepProgress("stepCatalog", 3, true);
  return `✅ 已下载抖店官方批量建品 .xlsx 模板（${payload.skuCode}），可上传至「商品工具 → Excel导入」。`;
});

// ============================================================================
// 一屏一卡专注待办流（零切页、原地执行、做完自动滑出下一张）
// ============================================================================
let lastOverviewSnapshot = null;
const skippedDeckKeys = new Set();
let selectedRejectReason = "";
let deckFeedbackTimer = null;

function showDeckFeedback(msg, isErr = false) {
  const el = $("deckFeedback");
  if (!el) return;
  el.textContent = msg;
  el.className = `zen-feedback${isErr ? " is-err" : ""}`;
  if (deckFeedbackTimer) clearTimeout(deckFeedbackTimer);
  if (msg) {
    deckFeedbackTimer = setTimeout(() => {
      el.textContent = "";
      deckFeedbackTimer = null;
    }, 3200);
  }
}

const FUNNEL_STAGE_PLAIN = {
  apply_entry: { desc: "交了作品，要通过吗？", btn: "通过作品" },
  trial_make: { desc: "交了试钩照，合格吗？", btn: "通过试钩" },
  sample_inspect: { desc: "样件寄到了，验收合格吗？", btn: "实物合格" },
  wait_capacity: { desc: "正在排队，要放行吗？", btn: "放行签约" },
  contract_ready: { desc: "验收过了，正式开通吗？", btn: "确认正式开通" },
  contract_pending: { desc: "验收过了，正式开通吗？", btn: "确认正式开通" },
  sign_contract: { desc: "验收过了，正式开通吗？", btn: "确认正式开通" },
};

function buildActionDeck(data) {
  const deck = [];
  for (const r of data.escalatedReviews || []) {
    deck.push({
      key: `review:${r._id}`,
      kind: "review",
      kicker: "看图拍板",
      title: "这张成品照片合格吗？",
      sub: `包裹 ${r.packageId || r._id}`,
      photos: collectReviewMediaUrls(r),
      data: r,
    });
  }
  for (const p of data.manualHoldPackages || []) {
    deck.push({
      key: `hold:${p._id}`,
      kind: "manual_hold",
      kicker: "包裹换人",
      title: "这个包裹超时没人做，换位阿姨？",
      sub: `包裹 ${p._id}`,
      data: p,
    });
  }
  for (const g of data.doudianDispatchGroups || []) {
    const rawAlias = String(g.doudianAddressAlias || g.weaverNo || "阿姨");
    const cleanName = rawAlias.includes("-") ? rawAlias.split("-").pop() || rawAlias : rawAlias;
    deck.push({
      key: `ship:${g.weaverId || g.weaverNo}`,
      kind: "ship_group",
      kicker: "发快递",
      title: `给 ${cleanName} 发快递（${g.packageCount || 1} 包）`,
      sub: `短码 ${g.weaverNo || "-"} · 点按钮直接处理`,
      data: g,
    });
  }
  for (const f of data.funnelCandidates || []) {
    const stageInfo = FUNNEL_STAGE_PLAIN[f.stage] || { desc: "验收过了，正式开通吗？", btn: "确认正式开通" };
    deck.push({
      key: `funnel:${f.userId}:${f.stage}`,
      kind: "funnel",
      kicker: "新阿姨申请",
      title: `新阿姨${stageInfo.desc}`,
      sub: f.sampleTrackingNo ? `${f.userId} · 样件单号 ${f.sampleTrackingNo}` : `账号 ${f.userId}`,
      btnText: stageInfo.btn,
      data: f,
    });
  }
  for (const b of data.openSettlementBatches || []) {
    const id = b._id || b.batchId || "";
    deck.push({
      key: `payout:${id}`,
      kind: "payout",
      kicker: "发工资",
      title: `确认已打款 ¥${formatFenToYuan(b.totalAmountFen || 0)}`,
      sub: `共 ${b.payeeCount || 0} 位阿姨 · 批次 ${id}`,
      data: { ...b, id },
    });
  }
  for (const k of data.pendingStarterKits || []) {
    deck.push({
      key: `kit:${k.userId}`,
      kind: "starter_kit",
      kicker: "寄开工套装",
      title: `给新阿姨 ${k.userId} 寄开工套装`,
      sub: "填好快递单号后点下面按钮就行",
      data: k,
    });
  }
  for (const w of data.doudianAddressTodos || []) {
    if (w.doudianAddrSyncState !== "dirty_addr_changed") continue;
    const rawAlias = String(w.doudianAddressAlias || w.weaverNo || "阿姨");
    const cleanName = rawAlias.includes("-") ? rawAlias.split("-").pop() || rawAlias : rawAlias;
    deck.push({
      key: `addr:${w.userId}`,
      kind: "address_todo",
      kicker: "改地址同步",
      title: `${cleanName} 改了地址`,
      sub: "在抖店存好新地址后点「已同步」",
      data: w,
    });
  }
  return deck.filter((item) => !skippedDeckKeys.has(item.key));
}

function formatThresholdWanOrYuan(fen) {
  const yuan = Math.max(0, Number(fen || 0)) / 100;
  if (yuan >= 10_000 && yuan % 1000 === 0) {
    const wan = yuan / 10_000;
    return `${Number(wan.toFixed(1))} 万`;
  }
  return `¥${yuan.toLocaleString("zh-CN", { maximumFractionDigits: 0 })}`;
}

function renderTaxMonitor(salesFenRaw, taxPolicy) {
  const salesFen = Math.max(0, Number(salesFenRaw || 0));
  const alertFen = Math.max(100, Number(taxPolicy?.monthlyRevenueTaxAlertFen ?? 8_000_000));
  const brakeFen = Math.max(alertFen, Number(taxPolicy?.taxBrakeFen ?? 9_500_000));
  const ceilingFen = Math.max(brakeFen, Number(taxPolicy?.solePropMonthlyCeilingFen ?? 10_000_000));
  const salesYuan = salesFen / 100;
  const alertYuan = alertFen / 100;
  const brakeYuan = brakeFen / 100;
  const ceilingYuan = ceilingFen / 100;
  setText("taxCurrentText", `¥${salesYuan.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  setText("taxCeilingText", `/ ¥${ceilingYuan.toLocaleString("zh-CN", { maximumFractionDigits: 0 })}`);
  const bar = $("taxBarFill");
  if (bar) bar.style.width = `${Math.min(100, Math.max(0, Math.round((salesFen / ceilingFen) * 100)))}%`;
  const leftToAlert = Math.max(0, alertYuan - salesYuan);
  const alertLabel = formatThresholdWanOrYuan(alertFen);
  const brakeLabel = formatThresholdWanOrYuan(brakeFen);
  const taxSummary =
    salesYuan >= brakeYuan
      ? `本月已卖 ¥${salesYuan.toLocaleString("zh-CN", { maximumFractionDigits: 0 })}，已到 ${brakeLabel}红线`
      : salesYuan >= alertYuan
        ? `本月已卖 ¥${salesYuan.toLocaleString("zh-CN", { maximumFractionDigits: 0 })}，已过 ${alertLabel}收窄线`
        : `本月已卖 ¥${salesYuan.toLocaleString("zh-CN", { maximumFractionDigits: 0 })} · 离 ${alertLabel}提醒线还差 ¥${leftToAlert.toLocaleString("zh-CN", { maximumFractionDigits: 0 })}`;
  setText("taxPlainGuidance", taxSummary);
  return taxSummary;
}

function renderTodayDashboard(data) {
  lastOverviewSnapshot = data;
  const taxSummary = renderTaxMonitor(data.currentMonthSalesFen, data.taxPolicy);

  const deck = buildActionDeck(data);
  const pill = $("deckProgressPill");
  if (pill) {
    pill.textContent = deck.length > 0 ? `还剩 ${deck.length} 件` : "今日已清空";
    pill.className = `zen-pill tabular ${deck.length > 0 ? "has-todo" : "is-done"}`;
  }

  const cardEl = $("focusDeckCard");
  if (!cardEl) return;

  if (deck.length === 0) {
    const skippedNotice =
      skippedDeckKeys.size > 0
        ? `<button class="btn-link-muted" type="button" data-deck-act="reset_skip">还有 ${skippedDeckKeys.size} 件刚才跳过的，点这里拿回来</button>`
        : "";
    cardEl.innerHTML = `<div class="deck-done-wrap">
      <span class="done-circle" aria-hidden="true">
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
      </span>
      <h1 class="zen-title">今天的事全做完了</h1>
      <p class="zen-sub">${escapeHtml(taxSummary)}</p>
      <button class="btn-primary btn-xl" type="button" data-deck-act="refresh">刷新看看有没有新事</button>
      ${skippedNotice}
      <div class="quiet-links">
        <button class="quiet-link" type="button" data-jump-panel="ws-catalog">上新商品</button>
        <button class="quiet-link" type="button" data-jump-panel="ws-csv">导订单</button>
        <button class="quiet-link" type="button" data-jump-panel="ws-stock">算今晚库存</button>
      </div>
    </div>`;
    return;
  }

  const item = deck[0];
  selectedRejectReason = "";
  let bodyHtml = "";
  let actionsHtml = "";

  if (item.kind === "review") {
    const photos = (item.photos || []).filter(isSafeImageHref);
    bodyHtml = `${
      photos.length
        ? `<div class="deck-photos">${photos.map((u) => `<img class="deck-photo" src="${escapeHtml(u)}" alt="成品照片" />`).join("")}</div>`
        : `<div class="deck-info-pill">（该单暂无附带图片，可直接拍板）</div>`
    }<div class="chip-row hidden" id="deckRejectChips" aria-label="退回原因">
      ${["有线头", "大小不对", "不够饱满", "拍糊了"].map((r) => `<button class="reason-chip" type="button" data-deck-reason="${r}">${r}</button>`).join("")}
    </div>`;
    actionsHtml = `
      <button class="btn-primary btn-xl" type="button" data-deck-act="review_pass">通过</button>
      <button class="btn-ghost btn-lg" type="button" data-deck-act="review_reject">退回重钩</button>
    `;
  } else if (item.kind === "manual_hold") {
    actionsHtml = `
      <button class="btn-primary btn-xl" type="button" data-deck-act="hold_auto">换给下一位空闲阿姨</button>
      <button class="btn-link-muted" type="button" data-deck-act="skip">先跳过，看下一件</button>
    `;
  } else if (item.kind === "ship_group") {
    actionsHtml = wsOnline
      ? `<button class="btn-primary btn-xl" type="button" data-deck-act="ship_auto">帮她填好快递单</button>
         <button class="btn-ghost btn-lg" type="button" data-deck-act="ship_copy">只复制她的订单号</button>
         <button class="btn-link-muted" type="button" data-deck-act="skip">先跳过</button>`
      : `<button class="btn-primary btn-xl" type="button" data-deck-act="ship_copy">复制她的订单号去发</button>
         <button class="btn-link-muted" type="button" data-deck-act="skip">发完了 / 先跳过</button>`;
  } else if (item.kind === "funnel") {
    actionsHtml = `
      <button class="btn-primary btn-xl" type="button" data-deck-act="funnel_pass">${escapeHtml(item.btnText)}</button>
      <button class="btn-link-muted" type="button" data-deck-act="skip">先跳过</button>
    `;
  } else if (item.kind === "payout") {
    actionsHtml = `
      <button class="btn-primary btn-xl" type="button" data-deck-act="payout_confirm">钱已打完，点此结清</button>
      <button class="btn-ghost btn-lg" type="button" data-deck-act="payout_download">重新下载打款表</button>
      <button class="btn-link-muted" type="button" data-deck-act="skip">先跳过</button>
    `;
  } else if (item.kind === "starter_kit") {
    bodyHtml = `<input id="deckKitTrackInput" placeholder="输入快递单号" autocomplete="off" />`;
    actionsHtml = `
      <button class="btn-primary btn-xl" type="button" data-deck-act="kit_ship">填好单号，标记寄出</button>
      <button class="btn-link-muted" type="button" data-deck-act="skip">先跳过</button>
    `;
  } else if (item.kind === "address_todo") {
    actionsHtml = `
      <button class="btn-primary btn-xl" type="button" data-deck-act="addr_synced">标记抖店已同步</button>
      <button class="btn-link-muted" type="button" data-deck-act="skip">先跳过</button>
    `;
  }

  cardEl.dataset.currentKey = item.key;
  cardEl.innerHTML = `
    <div class="zen-kicker"><span class="zen-kicker-dot"></span><span>${escapeHtml(item.kicker)}</span></div>
    <h1 class="zen-title">${escapeHtml(item.title)}</h1>
    <p class="zen-sub">${escapeHtml(item.sub)}</p>
    ${bodyHtml}
    <div class="zen-stack">${actionsHtml}</div>
  `;
}

$("focusDeckCard")?.addEventListener("click", (e) => {
  const chip = e.target.closest("button[data-deck-reason]");
  if (chip) {
    selectedRejectReason = selectedRejectReason === chip.dataset.deckReason ? "" : chip.dataset.deckReason;
    $("focusDeckCard")?.querySelectorAll(".reason-chip").forEach((c) => {
      c.classList.toggle("selected", c.dataset.deckReason === selectedRejectReason);
    });
    return;
  }

  const btn = e.target.closest("button[data-deck-act]");
  if (!btn) return;
  const act = btn.dataset.deckAct;

  if (act === "reset_skip") {
    skippedDeckKeys.clear();
    if (lastOverviewSnapshot) renderTodayDashboard(lastOverviewSnapshot);
    return;
  }
  if (act === "refresh") {
    withBusy([btn], async () => {
      try {
        await refreshOverview({ force: true });
        showDeckFeedback("已刷新，没有新的急事");
      } catch (err) {
        showDeckFeedback(`刷新失败：${errMsg(err)}`, true);
      }
    });
    return;
  }

  const deck = lastOverviewSnapshot ? buildActionDeck(lastOverviewSnapshot) : [];
  const item = deck[0];
  if (!item) return;

  if (act === "skip") {
    skippedDeckKeys.add(item.key);
    renderTodayDashboard(lastOverviewSnapshot);
    showDeckFeedback("已先跳过，切到下一件");
    return;
  }

  const allBtns = [...($("focusDeckCard")?.querySelectorAll("button[data-deck-act]") || [])];
  withBusy(allBtns, async () => {
    try {
      if (act === "review_pass" || act === "review_reject") {
        const approve = act === "review_pass";
        const chipsBox = $("deckRejectChips");
        if (!approve && chipsBox && chipsBox.classList.contains("hidden")) {
          chipsBox.classList.remove("hidden");
          btn.textContent = "确认退回重钩";
          return;
        }
        await callAdmin("admin.arbitratePhotoReview", {
          reviewId: item.data._id,
          approve,
          ...(!approve && selectedRejectReason ? { rejectReason: selectedRejectReason } : {}),
        });
        showDeckFeedback(approve ? "已通过，切到下一件" : "已退回重钩，切到下一件");
      } else if (act === "hold_auto") {
        await callAdmin("admin.reassignManualHold", { packageId: item.data._id });
        showDeckFeedback("已换给下一位空闲阿姨，切到下一件");
      } else if (act === "ship_auto") {
        await syncCredentialsToWorkstation();
        await callWorkstation("/api/workstation/dispatch", { singleWeaverId: item.data.weaverId });
        skippedDeckKeys.add(item.key);
        showDeckFeedback("已帮她填好快递单，切到下一件");
      } else if (act === "ship_copy") {
        await copyTextSafe(item.data.commaOrderIds || item.data.weaverNo || "");
        skippedDeckKeys.add(item.key);
        renderTodayDashboard(lastOverviewSnapshot);
        showDeckFeedback("已复制订单号，去抖店粘贴发件即可");
        return;
      } else if (act === "funnel_pass") {
        const st = item.data.stage;
        if (st in SIMPLE_FUNNEL_BTNS) {
          const action = SIMPLE_FUNNEL_ACTIONS[SIMPLE_FUNNEL_BTNS[st][0]];
          await callAdmin(action, { userId: item.data.userId });
        } else if (st === "sample_inspect") {
          const trackingNo = item.data.sampleTrackingNo || `SAMPLE_${Date.now()}`;
          await callAdmin("admin.funnelSampleInspect", {
            userId: item.data.userId,
            trackingNo,
            passed: true,
            shippingModeConfirmed: item.data.sampleShippingMode === "self_dropoff" ? "self_dropoff" : "auto_pickup",
          });
        } else {
          await callAdmin("admin.funnelApproveContract", { userId: item.data.userId });
        }
        showDeckFeedback("已通过，切到下一件");
      } else if (act === "payout_confirm") {
        await callAdmin("admin.confirmBankPayoutPaid", { batchId: item.data.id });
        clearActiveBatch(item.data.id);
        showDeckFeedback("已确认打款结清，切到下一件");
      } else if (act === "payout_download") {
        const res = await callAdmin("admin.redownloadBankPayoutCsv", { batchId: item.data.id });
        downloadTextFile(`bank-payout-${res.batchId || item.data.id}.csv`, res.csvContent);
        showDeckFeedback("打款表已开始下载");
        return;
      } else if (act === "kit_ship") {
        const trackingNo = $("deckKitTrackInput")?.value?.trim() || "";
        if (!trackingNo) { showDeckFeedback("请先填一下快递单号", true); return; }
        await callAdmin("admin.shipStarterKit", { userId: item.data.userId, trackingNo });
        showDeckFeedback("已标记寄出，切到下一件");
      } else if (act === "addr_synced") {
        await callAdmin("admin.syncWeaverDoudianAddress", { userId: item.data.userId, state: "synced" });
        showDeckFeedback("已标记地址同步，切到下一件");
      }
      await refreshAfterMutation();
    } catch (err) {
      const cleanMsg = errMsg(err).replace(/^\[[A-Z0-9_]+\]\s*/, "");
      showDeckFeedback(cleanMsg, true);
    }
  });
});

// Topinspo 密钥脱敏显隐切换 + 文件投放区选中反馈
$("btnToggleJwtMask")?.addEventListener("click", () => {
  jwtInput?.classList.toggle("is-revealed");
});

for (const zone of document.querySelectorAll("[data-dropzone]")) {
  const input = zone.querySelector('input[type="file"]');
  const nameEl = zone.querySelector("[data-dropzone-name]");
  input?.addEventListener("change", () => {
    const file = input.files?.[0];
    if (file) {
      zone.classList.add("has-file");
      if (nameEl) nameEl.textContent = `已选择：${file.name}`;
      if (zone.dataset.dropzone === "orderCsvFile" || zone.dataset.dropzone === "refundCsvFile") {
        setStepProgress("stepCsv", 2);
      }
    }
  });
}

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DEVICE_TYPE_LABELS = {
  win11_helper: "Win11 电脑助手",
  chrome_ext: "Chrome 飞鸽伴侣",
};

let settingsSnapshot = null;
let settingsLoadSeq = 0;

function formatCstDateTime(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return "—";
  const d = new Date(num + 8 * 3600_000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function decodeJwtSubject(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return "";
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const parsed = JSON.parse(decodeURIComponent(escape(atob(padded))));
    return typeof parsed?.sub === "string" ? parsed.sub : "";
  } catch {
    return "";
  }
}

function fenToInputYuan(fen) {
  const num = Number(fen);
  if (!Number.isFinite(num)) return "0";
  return String(Number((num / 100).toFixed(2)));
}

function yuanToFenInt(raw, label, { minFen = 0, maxFen = 1_000_000_000 } = {}) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) throw new Error(`「${label}」不能为空`);
  const num = Number(trimmed);
  if (!Number.isFinite(num)) throw new Error(`「${label}」必须为有效数字`);
  const fen = Math.round(num * 100);
  if (fen < minFen) throw new Error(`「${label}」不得小于 ¥${fenToInputYuan(minFen)}`);
  if (fen > maxFen) throw new Error(`「${label}」不得超过 ¥${fenToInputYuan(maxFen)}`);
  return fen;
}

function parseBoundedInt(raw, label, min, max) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) throw new Error(`「${label}」不能为空`);
  const num = Number(trimmed);
  if (!Number.isFinite(num) || !Number.isInteger(num)) throw new Error(`「${label}」必须为整数`);
  if (num < min || num > max) throw new Error(`「${label}」必须在 ${min} 到 ${max} 之间`);
  return num;
}

function parseHHMMMinutes(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function setSegActive(selector, attrName, value) {
  const target = String(value);
  for (const btn of document.querySelectorAll(selector)) {
    const active = btn.getAttribute(attrName) === target;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
}

function getActiveSegValue(selector, attrName, fallback) {
  const active = document.querySelector(`${selector}.active`);
  return active ? active.getAttribute(attrName) : fallback;
}

function updateSettingsAuthStatus() {
  const badge = $("settingsAuthStatus");
  const logoutBtn = $("btnSettingsLogout");
  const authed = isAdminAuthed();
  if (badge) {
    const sub = authed ? decodeJwtSubject(jwtInput.value.trim()) || "admin" : "";
    badge.textContent = authed ? `当前：${sub}` : "未登录";
    badge.className = `badge ${authed ? "badge-live" : "badge-demo"}`;
  }
  if (logoutBtn) logoutBtn.disabled = !authed;
}

function syncBagQtyOptionLabels() {
  const selWeaver = $("selBagWeaver");
  const selQty = $("selBagQty");
  if (!selQty) return;
  const weavers = settingsSnapshot?.bagStickers?.weavers || [];
  const selected = weavers.find((w) => w.weaverId === selWeaver?.value);
  const prefix = selected ? `（带 ${selected.weaverNo} 前缀）` : "";
  for (const opt of selQty.options) {
    opt.textContent = `${opt.value} 枚${prefix}`;
  }
}

function renderAuthorizedDevices(devices) {
  const listEl = $("authorizedDevicesList");
  if (!listEl) return;
  if (!Array.isArray(devices) || devices.length === 0) {
    listEl.innerHTML = emptyRow("暂无已签发的 30 天设备配对凭证");
    return;
  }
  listEl.innerHTML = devices
    .map((d) => {
      const devId = escapeHtml(d.deviceId);
      const name = escapeHtml(d.name || d.deviceId);
      const typeLbl = escapeHtml(DEVICE_TYPE_LABELS[d.deviceType] || d.deviceType || "Win11 电脑助手");
      const preview = escapeHtml(d.tokenPreview || "");
      const statusBadge = d.active
        ? '<span class="badge badge-live">有效</span>'
        : `<span class="badge badge-danger">${d.revoked ? "已吊销" : "已过期"}</span>`;
      const meta = `类型：${typeLbl} · 凭证：<span class="mono-code">${preview}</span><br />签发 ${escapeHtml(formatCstDateTime(d.issuedAt))} · 有效期至 ${escapeHtml(formatCstDateTime(d.expiresAt))} · 最近心跳 ${escapeHtml(formatCstDateTime(d.lastSeenAt))}`;
      const copyBtn = d.active && d.tokenPreview
        ? `<button class="btn-ghost btn-sm" type="button" data-copy-text="${preview}">复制摘要</button>`
        : "";
      const revokeBtn = `<button class="btn-ghost btn-sm btn-danger-ghost" type="button" data-revoke-device="${devId}"${d.active ? "" : " disabled"}>${d.active ? "一键吊销" : "已吊销"}</button>`;
      return `<div class="list-item" data-device-row="${devId}">
        <div class="settings-device-meta">
          <strong>${name}</strong> ${statusBadge}
          <div class="row-sub">${meta}</div>
        </div>
        <div class="btn-group">${copyBtn}${revokeBtn}</div>
      </div>`;
    })
    .join("");
}

function renderBagStickersSection(bagStickers) {
  const bs = bagStickers || { bagStockTotal: 0, lowStockThreshold: 10, weavers: [], lowStockQueue: [] };
  setText("cfgBagStockBadge", `当前包材总余量 ${Number(bs.bagStockTotal || 0)} 枚`);

  const selWeaver = $("selBagWeaver");
  const genBtn = $("btnGenBagStickers");
  const weavers = Array.isArray(bs.weavers) ? bs.weavers : [];
  if (selWeaver) {
    const prevVal = selWeaver.value;
    if (weavers.length === 0) {
      selWeaver.innerHTML = '<option value="">暂无正式在岗织女</option>';
      if (genBtn) genBtn.disabled = true;
    } else {
      selWeaver.innerHTML = weavers
        .map((w) => {
          const label = `${w.weaverNo} · ${w.realName}（${w.region} · 余 ${w.unusedCount}）`;
          return `<option value="${escapeHtml(w.weaverId)}">${escapeHtml(label)}</option>`;
        })
        .join("");
      if (weavers.some((w) => w.weaverId === prevVal)) selWeaver.value = prevVal;
      if (genBtn) genBtn.disabled = false;
    }
  }
  syncBagQtyOptionLabels();

  const listEl = $("bagLowStockList");
  if (!listEl) return;
  const queue = Array.isArray(bs.lowStockQueue) ? bs.lowStockQueue : [];
  const threshold = Number(bs.lowStockThreshold || 10);
  if (queue.length === 0) {
    listEl.innerHTML = emptyRow(`当前所有在岗织女袋码余量均 ≥ ${threshold} 枚，无需补寄`);
    return;
  }
  listEl.innerHTML = queue
    .map((item) => {
      const wid = escapeHtml(item.weaverId);
      const title = `${escapeHtml(item.weaverNo)} · ${escapeHtml(item.realName)}（${escapeHtml(item.region)}）`;
      const isSent = item.status === "sent";
      const badge = isSent
        ? '<span class="badge badge-live">已安排补寄</span>'
        : `<span class="badge badge-danger">仅剩 ${escapeHtml(item.remainingCount)} 枚（&lt;${threshold} 预警）</span>`;
      const right = isSent
        ? '<span class="badge badge-live">补寄已登记 ✓</span>'
        : `<div class="btn-group">
            <button class="btn-primary btn-sm" type="button" data-bag-replenish-weaver="${wid}" data-bag-replenish-mode="solo">异地独立补寄 30 枚</button>
            <button class="btn-ghost btn-sm" type="button" data-bag-replenish-weaver="${wid}" data-bag-replenish-mode="yarn">随本周毛线合并寄</button>
          </div>`;
      return `<div class="list-item" data-bag-low-row="${wid}">
        <div class="settings-device-meta">
          <strong>${title}</strong> ${badge}
          <div class="row-sub">${escapeHtml(item.note || "")}</div>
        </div>
        ${right}
      </div>`;
    })
    .join("");
}

function updateSlotMeter(textId, barId, used, limit) {
  const safeLimit = Math.max(1, Number(limit || 500));
  const safeUsed = Math.max(0, Number(used || 0));
  const pct = Math.min(100, Math.round((safeUsed / safeLimit) * 100));
  setText(textId, `${safeUsed} / ${safeLimit} 槽`);
  const bar = $(barId);
  if (bar) {
    bar.style.width = `${pct}%`;
    bar.className = `settings-meter-fill ${pct >= 90 ? "danger" : pct >= 75 ? "warn" : "ok"}`;
  }
}

function renderSettingsSnapshot(snap) {
  if (!snap || typeof snap !== "object") return;
  settingsSnapshot = snap;
  updateSettingsAuthStatus();

  const doudian = snap.doudian || {};
  const activeDriver = doudian.driver || "ego_cdp";
  setSegActive("button[data-cfg-driver]", "data-cfg-driver", activeDriver);
  if (!wsOnline && $("wsDriverSelect")) {
    $("wsDriverSelect").value = activeDriver;
  }
  renderAuthorizedDevices(snap.devices || []);

  const presaleCool = doudian.presaleCoolMin ?? 120;
  const spotCool = doudian.spotCoolMin ?? 30;
  setSegActive("button[data-cfg-cool]", "data-cfg-cool", presaleCool);
  setSegActive("button[data-cfg-spot-cool]", "data-cfg-spot-cool", spotCool);
  setSegActive("button[data-cfg-ship-policy]", "data-cfg-ship-policy", doudian.shipPolicy || "dual");
  setText("cfgSpotCoolHint", `当前现货冷静期 ${spotCool} 分钟`);

  const disp = snap.dispatch || {};
  const yarn = snap.yarn || {};
  const settle = snap.settlementPolicy || {};
  const setVal = (id, v) => { const el = $(id); if (el) el.value = String(v ?? ""); };
  setVal("cfgDispStart", disp.dispatchStart ?? "08:00");
  setVal("cfgDispEnd", disp.dispatchEnd ?? "21:00");
  setVal("cfgRevSla", disp.reviewSlaHours ?? 2);
  setVal("cfgHorMini", disp.miniappHorizonDays ?? 3);
  setVal("cfgHorDy", disp.douyinHorizonDays ?? 5);
  setVal("cfgCancelFree", disp.cancelFreeHours ?? 12);
  setVal("cfgStallPing", disp.stallPingHours ?? 24);
  setVal("cfgStallReclaim", disp.stallReclaimHours ?? 6);
  setVal("cfgSkeinVal", fenToInputYuan(yarn.skeinRedeemUnitFen ?? 510));
  setVal("cfgMinSkein", yarn.minShipSkeins ?? 3);
  setVal("cfgYarnIn", fenToInputYuan(yarn.shippingFeeInProvFen ?? 250));
  setVal("cfgYarnOut", fenToInputYuan(yarn.shippingFeeCrossProvFen ?? 400));
  setVal("cfgRetAdv", Math.max(1, Math.round((settle.douyinReturnAdvanceBp ?? 5000) / 100)));
  setVal("cfgClearDays", disp.stockClearDays ?? 7);

  renderBagStickersSection(snap.bagStickers);

  const ent = snap.entity || {};
  renderTaxMonitor(ent.currentMonthSalesFen, ent);
  const salesYuanText = (Number(ent.currentMonthSalesFen || 0) / 100).toLocaleString("zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const ceilYuanText = (Number(ent.solePropMonthlyCeilingFen || 10_000_000) / 100).toLocaleString("zh-CN", {
    maximumFractionDigits: 0,
  });
  setText("cfgTaxSummary", `当月流水 ¥${salesYuanText} / 免税上限 ¥${ceilYuanText}`);
  setVal("cfgLegalEntity", ent.legalEntityId === "ltd" ? "ltd" : "sole_prop");
  setVal("cfgOldMch", ent.oldMchId ?? "");
  setVal("cfgNewMch", ent.newMchId ?? "");
  setText("cfgActiveMchBadge", `当前生效商户号：${ent.activeMchId || "MCH_DEFAULT"}`);
  setVal("cfgSelfShip", fenToInputYuan(ent.selfShipReimbFen ?? 500));
  setVal("cfgTaxWarn", fenToInputYuan(ent.monthlyRevenueTaxAlertFen ?? 8_000_000));
  setVal("cfgTaxBrake", fenToInputYuan(ent.taxBrakeFen ?? 9_500_000));
  const rebindChk = $("cfgOpenidRebind");
  if (rebindChk) rebindChk.checked = Boolean(ent.allowOpenidRebind || ent.allowUnionidRebind);

  const slotLimit = ent.doudianSlotLimit ?? 500;
  updateSlotMeter("cfgD1SlotsText", "cfgD1SlotsBar", ent.d1SlotsUsed ?? 0, slotLimit);
  updateSlotMeter("cfgD2SlotsText", "cfgD2SlotsBar", ent.d2SlotsUsed ?? 0, slotLimit);
  setVal("cfgRetAddr", snap.warehouse?.returnAddr ?? "");

  const legal = snap.legal || {};
  const titleText = legal.contractTitle || "《织女订单承揽合作协议》";
  const verText = legal.contractVersion || "v2026.12";
  setText("cfgContractTitle", `法务协议版本（${titleText} ${verText}）`);
  setText("cfgContractSummary", legal.contractSummary || "");
  setVal("cfgLegalVersion", verText);
  setVal("cfgLegalTitle", titleText);
  setVal("cfgLegalSummary", legal.contractSummary ?? "");
  setVal("cfgLegalBody", legal.contractBody ?? "");
}

async function loadSettingsSnapshot() {
  if (!isAdminAuthed()) {
    updateSettingsAuthStatus();
    if ($("authorizedDevicesList")) $("authorizedDevicesList").innerHTML = emptyRow("请先登录后加载已授权设备");
    if ($("bagLowStockList")) $("bagLowStockList").innerHTML = emptyRow("请先登录后加载低库存补寄队列");
    return null;
  }
  const seq = ++settingsLoadSeq;
  try {
    const snap = await callAdmin("admin.getSettingsSnapshot", {});
    if (seq !== settingsLoadSeq || !snap) return null;
    renderSettingsSnapshot(snap);
    return snap;
  } catch (err) {
    if (seq !== settingsLoadSeq) return null;
    setText("settingsAuthFeedback", `⛔ 加载系统配置失败：${errMsg(err)}`);
    throw err;
  }
}

$("btnSettingsOpenAuth")?.addEventListener("click", () => {
  const drawer = $("authDrawer");
  if (!drawer) return;
  drawer.dataset.userToggled = "1";
  drawer.classList.remove("hidden");
  window.scrollTo({ top: 0, behavior: "smooth" });
});

$("btnSettingsLogout")?.addEventListener("click", () => {
  storageSet(JWT_SESSION_KEY, "");
  jwtInput.value = "";
  settingsSnapshot = null;
  invalidateOverviewCache();
  const banner = $("issuedDeviceBanner");
  if (banner) {
    delete banner.dataset.deviceId;
    banner.classList.add("hidden");
    banner.innerHTML = "";
  }
  const drawer = $("authDrawer");
  if (drawer) {
    drawer.dataset.userToggled = "1";
    drawer.classList.remove("hidden");
  }
  updateModeBadge({ autoRefresh: false });
  if ($("authorizedDevicesList")) $("authorizedDevicesList").innerHTML = emptyRow("已退出登录，重新登录后查看设备列表");
  if ($("bagLowStockList")) $("bagLowStockList").innerHTML = emptyRow("已退出登录，重新登录后查看低库存队列");
  setText("settingsAuthFeedback", "✅ 已退出当前运营登录态，请重新输入运营口令登录。");
  window.scrollTo({ top: 0, behavior: "smooth" });
});

$("settingsCardAuth")?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-cfg-driver]");
  if (!btn) return;
  const driver = btn.dataset.cfgDriver;
  if (!driver) return;
  const groupBtns = [...document.querySelectorAll("button[data-cfg-driver]")];
  withBusy(groupBtns, async () => {
    try {
      const res = await callAdmin("admin.updateSettings", { doudian: { driver } });
      if (res?.snapshot) renderSettingsSnapshot(res.snapshot);
      const label = driver === "doudian_openapi" ? "公司官方 API (doudian_openapi)" : "个体店浏览器 (ego_cdp)";
      if (wsOnline) {
        try {
          const wsSnap = await callWorkstation("/api/workstation/config", { channelDriver: driver });
          renderWorkstationState(wsSnap);
          setText("settingsAuthFeedback", `✅ 已切换为 ${label}，并已同步至本机电脑助手。`);
        } catch (wsErr) {
          setText("settingsAuthFeedback", `✅ 云端已切换为 ${label}（本机助手同步未完成：${formatWorkstationError(wsErr)}）。`);
        }
      } else {
        setText("settingsAuthFeedback", `✅ 云端已切换为 ${label}（本机电脑助手未开启，下次启动将按新配置运行）。`);
      }
    } catch (err) {
      setText("settingsAuthFeedback", `⛔ 切换抖店通道失败：${errMsg(err)}`);
    }
  });
});

bindAdminAction("btnIssueDevice", "settingsAuthFeedback", "⛔ 签发配对码失败：", async () => {
  const url = endpointInput.value.trim();
  if (!url || !looksLikeJwt(jwtInput.value.trim())) throw new Error("请先登录运营总控台后再签发配对码");
  const deviceType = $("selDevType")?.value === "chrome_ext" ? "chrome_ext" : "win11_helper";
  const rawName = $("inpDevName")?.value?.trim() || "";
  const deviceLabel = rawName || (deviceType === "chrome_ext" ? "Chrome 飞鸽伴侣" : "Win11 电脑助手");
  const data = await callAdmin("admin.issueDeviceSession", { deviceLabel, deviceType });
  if (!data?.deviceId || !data?.refreshToken) throw new Error("服务端未返回设备配对凭证");
  const pairingCode = encodePairingCode(url, data);

  let extPushNote = "";
  if (deviceType === "chrome_ext") {
    const bridgeRes = await pushPairingCodeToExtension(
      pairingCode,
      document.documentElement.dataset.wxtzCopilotInstalled === "1" ? 5000 : 1200,
    );
    extPushNote = bridgeRes.bridged && bridgeRes.ok ? "并已自动推送到 Chrome 伴侣插件" : "（未检测到插件桥接，请粘贴下方配对码）";
  }
  const copied = await copyTextSafe(pairingCode);
  const banner = $("issuedDeviceBanner");
  if (banner) {
    banner.dataset.deviceId = data.deviceId;
    banner.classList.remove("hidden");
    banner.innerHTML = `<div class="settings-secret-banner-head">
        <strong>🔑 新签发 30 天免密配对码（${escapeHtml(data.deviceId)}）</strong>
        <div class="btn-group">
          <button class="btn-primary btn-sm" type="button" data-copy-text="${escapeHtml(pairingCode)}">复制完整配对码</button>
          <button class="btn-ghost btn-sm" type="button" data-dismiss-issued-banner="1">我已保存</button>
        </div>
      </div>
      <div class="row-sub">⚠️ 完整配对码仅本次明文展示，刷新后列表仅保留脱敏摘要，请立即粘贴到目标设备。</div>
      <code class="mono-code settings-secret-code">${escapeHtml(pairingCode)}</code>`;
  }
  if ($("inpDevName")) $("inpDevName").value = "";
  await loadSettingsSnapshot();
  return `✅ 已签发设备 ${data.deviceId}（${deviceLabel}）30 天免密配对码${copied ? "，已复制到剪贴板" : ""}${extPushNote ? ` ${extPushNote}` : ""}。`;
});

$("issuedDeviceBanner")?.addEventListener("click", (e) => {
  if (!e.target.closest("button[data-dismiss-issued-banner]")) return;
  const banner = $("issuedDeviceBanner");
  if (banner) {
    delete banner.dataset.deviceId;
    banner.classList.add("hidden");
    banner.innerHTML = "";
  }
});

$("authorizedDevicesList")?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-revoke-device]");
  if (!btn || btn.disabled) return;
  const deviceId = btn.dataset.revokeDevice || "";
  if (!deviceId) return;
  if (!confirm(`确认立即吊销设备 ${deviceId}？吊销后该设备需重新配对才可访问。`)) return;
  withBusy(rowButtons(btn), async () => {
    try {
      await callAdmin("admin.revokeDeviceSession", { deviceId });
      const banner = $("issuedDeviceBanner");
      if (banner && banner.dataset.deviceId === deviceId) {
        delete banner.dataset.deviceId;
        banner.classList.add("hidden");
        banner.innerHTML = "";
      }
      await loadSettingsSnapshot();
      setText("settingsAuthFeedback", `✅ 已吊销设备凭证 ${deviceId}。`);
    } catch (err) {
      setText("settingsAuthFeedback", `⛔ 吊销失败：${errMsg(err)}`);
    }
  });
});

$("settingsCardPolicy")?.addEventListener("click", (e) => {
  const coolBtn = e.target.closest("button[data-cfg-cool]");
  const spotBtn = e.target.closest("button[data-cfg-spot-cool]");
  const policyBtn = e.target.closest("button[data-cfg-ship-policy]");
  const btn = coolBtn || spotBtn || policyBtn;
  if (!btn) return;

  let patch;
  let selector;
  let desc;
  if (coolBtn) {
    const min = Number(coolBtn.dataset.cfgCool);
    patch = { presaleCoolMin: min };
    selector = "button[data-cfg-cool]";
    desc = `预售冷静期 -> ${min === 0 ? "0 分钟立即派" : `${min} 分钟`}`;
  } else if (spotBtn) {
    const min = Number(spotBtn.dataset.cfgSpotCool);
    patch = { spotCoolMin: min };
    selector = "button[data-cfg-spot-cool]";
    desc = `现货冷静期 -> ${min === 0 ? "0 分钟直派" : `${min} 分钟`}`;
  } else {
    const shipPolicy = policyBtn.dataset.cfgShipPolicy;
    patch = { shipPolicy };
    selector = "button[data-cfg-ship-policy]";
    desc = `发件波次策略 -> ${policyBtn.textContent?.trim() || shipPolicy}`;
  }

  const groupBtns = [...document.querySelectorAll(selector)];
  withBusy(groupBtns, async () => {
    try {
      const res = await callAdmin("admin.updateSettings", { doudian: patch });
      if (res?.snapshot) renderSettingsSnapshot(res.snapshot);
      setText("settingsPolicyFeedback", `✅ 已即时保存：${desc}。`);
    } catch (err) {
      setText("settingsPolicyFeedback", `⛔ 保存策略失败：${errMsg(err)}`);
    }
  });
});

bindAdminAction("btnSaveAllCfg", "settingsPolicyFeedback", "⛔ 保存参数失败：", async () => {
  const dispatchStart = $("cfgDispStart")?.value?.trim() || "";
  const dispatchEnd = $("cfgDispEnd")?.value?.trim() || "";
  if (!HHMM_RE.test(dispatchStart)) throw new Error("「每日派单开始」必须为 HH:MM 格式（如 08:00）");
  if (!HHMM_RE.test(dispatchEnd)) throw new Error("「每日派单截止」必须为 HH:MM 格式（如 21:00）");
  if (parseHHMMMinutes(dispatchStart) >= parseHHMMMinutes(dispatchEnd)) {
    throw new Error(`「每日派单开始」(${dispatchStart}) 必须早于「每日派单截止」(${dispatchEnd})`);
  }

  const payload = {
    doudian: {
      presaleCoolMin: Number(getActiveSegValue("button[data-cfg-cool]", "data-cfg-cool", "120")),
      spotCoolMin: Number(getActiveSegValue("button[data-cfg-spot-cool]", "data-cfg-spot-cool", "30")),
      shipPolicy: getActiveSegValue("button[data-cfg-ship-policy]", "data-cfg-ship-policy", "dual"),
    },
    dispatch: {
      dispatchStart,
      dispatchEnd,
      reviewSlaHours: parseBoundedInt($("cfgRevSla")?.value, "审照超时升运营", 1, 12),
      miniappHorizonDays: parseBoundedInt($("cfgHorMini")?.value, "小程序排队上限", 1, 14),
      douyinHorizonDays: parseBoundedInt($("cfgHorDy")?.value, "抖店预售排队上限", 1, 20),
      cancelFreeHours: parseBoundedInt($("cfgCancelFree")?.value, "接单无责退单窗", 1, 48),
      stallPingHours: parseBoundedInt($("cfgStallPing")?.value, "队首无动静询问", 6, 72),
      stallReclaimHours: parseBoundedInt($("cfgStallReclaim")?.value, "询问不回自动收回", 1, 24),
      stockClearDays: parseBoundedInt($("cfgClearDays")?.value, "余货提醒天数", 1, 30),
    },
    yarn: {
      skeinRedeemUnitFen: yuanToFenInt($("cfgSkeinVal")?.value, "每团免费毛线折算", { minFen: 1 }),
      minShipSkeins: parseBoundedInt($("cfgMinSkein")?.value, "免费毛线起发团数", 1, 100),
      shippingFeeInProvFen: yuanToFenInt($("cfgYarnIn")?.value, "省内毛线运费", { minFen: 0 }),
      shippingFeeCrossProvFen: yuanToFenInt($("cfgYarnOut")?.value, "跨省毛线运费", { minFen: 0 }),
    },
    settlementPolicy: {
      douyinReturnAdvanceBp: parseBoundedInt($("cfgRetAdv")?.value, "抖店退货先付比例(%)", 1, 100) * 100,
    },
  };

  const res = await callAdmin("admin.updateSettings", payload);
  if (res?.snapshot) renderSettingsSnapshot(res.snapshot);
  return `✅ 已原子保存全部冷静期、排产熔断与毛线退货策略（分区：${(res?.updatedSections || []).join("、")}）。`;
});

$("selBagWeaver")?.addEventListener("change", syncBagQtyOptionLabels);

bindAdminAction("btnGenBagStickers", "settingsBagFeedback", "⛔ 生成袋码失败：", async () => {
  const weaverId = $("selBagWeaver")?.value?.trim() || "";
  if (!weaverId) throw new Error("请先选择一位在岗织女");
  const qty = parseBoundedInt($("selBagQty")?.value, "印刷数量", 1, 1000);
  const res = await callAdmin("admin.generateBagStickers", { weaverId, qty });
  if (res?.csvContent) {
    downloadTextFile(`bag-stickers-${res.batchId || Date.now()}.csv`, res.csvContent);
  }
  await loadSettingsSnapshot();
  return `✅ 已为 ${res.weaverNo || weaverId} 生成 ${res.createdCount} 枚专属袋码（批次 ${res.batchId}），CSV 已开始下载。`;
});

$("bagLowStockList")?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-bag-replenish-weaver]");
  if (!btn) return;
  const weaverId = btn.dataset.bagReplenishWeaver || "";
  const mode = btn.dataset.bagReplenishMode === "yarn" ? "yarn" : "solo";
  if (!weaverId) return;
  withBusy(rowButtons(btn), async () => {
    try {
      const res = await callAdmin("admin.recordBagStickerReplenish", { weaverId, mode, qty: 30 });
      if (res?.csvContent) {
        downloadTextFile(`bag-stickers-${res.batchId || Date.now()}.csv`, res.csvContent);
      }
      await loadSettingsSnapshot();
      const modeText = mode === "yarn" ? "随本周毛线合并补寄" : "异地独立补寄";
      setText("settingsBagFeedback", `✅ 已登记 ${res.weaverNo || weaverId} ${modeText} ${res.createdCount} 枚（批次 ${res.batchId}，当前余量 ${res.remainingCountAfter} 枚），打印 CSV 已下载。`);
    } catch (err) {
      setText("settingsBagFeedback", `⛔ 登记袋码补寄失败：${errMsg(err)}`);
    }
  });
});

bindAdminAction("btnSaveEntityCfg", "settingsEntityFeedback", "⛔ 保存主体配置失败：", async () => {
  const legalEntityId = $("cfgLegalEntity")?.value === "ltd" ? "ltd" : "sole_prop";
  const oldMchId = $("cfgOldMch")?.value?.trim() || "";
  const newMchId = $("cfgNewMch")?.value?.trim() || "";
  const selfShipReimbFen = yuanToFenInt($("cfgSelfShip")?.value, "村镇自寄邮费补贴", { minFen: 0 });
  const monthlyRevenueTaxAlertFen = yuanToFenInt($("cfgTaxWarn")?.value, "免税提醒阈值", { minFen: 100 });
  const taxBrakeFen = yuanToFenInt($("cfgTaxBrake")?.value, "免税自动刹车线", { minFen: 100 });
  if (taxBrakeFen < monthlyRevenueTaxAlertFen) {
    throw new Error("「免税自动刹车线」不得低于「免税提醒阈值」");
  }
  const returnAddr = $("cfgRetAddr")?.value?.trim() || "";
  if (!returnAddr) throw new Error("「平台退货站点与考级收样真实收件地址」不能为空");
  const allowRebind = Boolean($("cfgOpenidRebind")?.checked);

  const res = await callAdmin("admin.updateSettings", {
    finance: { legalEntityId, monthlyRevenueTaxAlertFen, taxBrakeFen },
    payment: { oldMchId, newMchId, selfShipReimbFen },
    authMigration: { allowOpenidRebind: allowRebind, allowUnionidRebind: allowRebind },
    warehouse: { returnAddr },
  });
  invalidateOverviewCache();
  if (res?.snapshot) renderSettingsSnapshot(res.snapshot);
  return `✅ 已保存主体、商户号、换绑开关、免税阈值与退货收样址（生效商户号：${res?.snapshot?.entity?.activeMchId || "已同步"}）。`;
});

$("btnToggleLegalEditor")?.addEventListener("click", () => {
  const editor = $("legalContractEditor");
  const btn = $("btnToggleLegalEditor");
  if (!editor || !btn) return;
  const hidden = editor.classList.toggle("hidden");
  btn.setAttribute("aria-expanded", String(!hidden));
  btn.textContent = hidden ? "编辑协议版本" : "收起协议编辑";
});

bindAdminAction("btnSaveLegalCfg", "settingsEntityFeedback", "⛔ 保存法务协议失败：", async () => {
  const contractVersion = $("cfgLegalVersion")?.value?.trim() || "";
  const contractTitle = $("cfgLegalTitle")?.value?.trim() || "";
  const contractSummary = $("cfgLegalSummary")?.value?.trim() || "";
  const contractBody = $("cfgLegalBody")?.value?.trim() || "";
  if (!contractVersion) throw new Error("「协议版本号」不能为空");
  if (!contractTitle) throw new Error("「协议标题」不能为空");
  if (!contractSummary) throw new Error("「协议摘要」不能为空");

  const res = await callAdmin("admin.updateSettings", {
    legal: { contractVersion, contractTitle, contractSummary, contractBody },
  });
  if (res?.snapshot) renderSettingsSnapshot(res.snapshot);
  $("legalContractEditor")?.classList.add("hidden");
  const toggleBtn = $("btnToggleLegalEditor");
  if (toggleBtn) {
    toggleBtn.setAttribute("aria-expanded", "false");
    toggleBtn.textContent = "编辑协议版本";
  }
  return `✅ 已更新法务协议版本至 ${contractTitle} ${contractVersion}。`;
});

(function applyInitialPanelDeepLink() {
  updateSettingsAuthStatus();
  const params = new URLSearchParams(location.search);
  const tab = params.get("t");
  const panelParam = params.get("panel");
  const target =
    tab === "settings"
      ? "ws-settings"
      : panelParam && $(panelParam)?.classList.contains("panel")
        ? panelParam
        : "";
  if (target) switchToPanel(target, { scroll: false });
})();
