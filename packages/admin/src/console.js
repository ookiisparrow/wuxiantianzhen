import {
  decodeCsvBytes,
  mapDouyinOrderRows,
  mapDouyinParcelCenterRows,
  mapDouyinRefundRows,
  mapDouyinShippingBillRows,
  parseCsvText,
  parseSpreadsheetBytes,
} from "./douyinCsvParse.js";

const endpointInput = document.getElementById("endpointInput");
const jwtInput = document.getElementById("jwtInput");
const modeBadge = document.getElementById("modeBadge");
const workspaceNav = document.getElementById("workspaceNav");
const stockResultBox = document.getElementById("stockResult");
const taxCurrentText = document.getElementById("taxCurrentText");
const taxBarFill = document.getElementById("taxBarFill");
const csvResultBox = document.getElementById("csvResult");
const csvFileHint = document.getElementById("csvFileHint");
const orderCsvJsonEl = document.getElementById("orderCsvJson");
const refundCsvJsonEl = document.getElementById("refundCsvJson");
const chkZeroRefundEl = document.getElementById("chkZeroRefund");
const readyShipGroupsEl = document.getElementById("readyShipGroups");
const doudianAddressTodoListEl = document.getElementById("doudianAddressTodoList");
const doudianAddressTodoResultEl = document.getElementById("doudianAddressTodoResult");
const manualHoldListEl = document.getElementById("manualHoldList");
const manualHoldResultEl = document.getElementById("manualHoldResult");
const starterKitListEl = document.getElementById("starterKitList");
const starterKitResultEl = document.getElementById("starterKitResult");
const douyinParcelFileEl = document.getElementById("douyinParcelFile");
const douyinBillFileEl = document.getElementById("douyinBillFile");
const douyinLogisticsFileHintEl = document.getElementById("douyinLogisticsFileHint");
const douyinLogisticsJsonEl = document.getElementById("douyinLogisticsJson");
const douyinLogisticsResultEl = document.getElementById("douyinLogisticsResult");
let parsedShippingBills = [];
const arbitrateListEl = document.getElementById("arbitrateList");
const funnelQueueListEl = document.getElementById("funnelQueueList");
const funnelQueueResultEl = document.getElementById("funnelQueueResult");
const funnelResultEl = document.getElementById("funnelResult");
const afterSaleListEl = document.getElementById("afterSaleList");
const afterSaleResultEl = document.getElementById("afterSaleResult");
const yarnCsvPreviewEl = document.getElementById("yarnCsvPreview");
const bankCsvPreviewEl = document.getElementById("bankCsvPreview");

const JWT_SESSION_KEY = "wxtz_admin_jwt";
const OVERVIEW_TTL_MS = 400;
const LIST_PAGE_SIZE = 200;
const MAX_CSV_FILE_BYTES = 20 * 1024 * 1024;
const JWT_SHAPE_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isValidHttpUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function looksLikeJwt(raw) {
  return JWT_SHAPE_RE.test(raw);
}

function formatFenToYuan(fen) {
  const n = Number(fen);
  return Number.isFinite(n) ? (n / 100).toFixed(2) : "0.00";
}

function getBatchStorageKey() {
  return `wxtz_latest_payout_batch:${endpointInput.value.trim() || "demo"}`;
}

function loadLatestBatchId() {
  try {
    return sessionStorage.getItem(getBatchStorageKey()) || "settle_20261124";
  } catch {
    return "settle_20261124";
  }
}

function saveLatestBatchId(batchId) {
  try {
    if (batchId) sessionStorage.setItem(getBatchStorageKey(), batchId);
    else sessionStorage.removeItem(getBatchStorageKey());
  } catch {
    // ignore storage errors
  }
}

async function withBusyButton(btn, fn) {
  if (!btn) return fn();
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    return await fn();
  } finally {
    btn.disabled = false;
  }
}

async function parseResponseJson(res) {
  const raw = await res.text();
  let json;
  try {
    json = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`[HTTP_${res.status}] 后台返回非 JSON 响应：${raw.slice(0, 160)}`);
  }
  if (!res.ok && !json.code) {
    throw new Error(`[HTTP_${res.status}] ${json.message || "后台请求失败"}`);
  }
  return json;
}

// Overview state: sequence token + AbortController + short staleness TTL + DOM fingerprinting
let overviewSeq = 0;
let overviewAbort = null;
let overviewInFlight = null;
let overviewInFlightKey = "";
let lastOverviewAt = 0;
let lastOverviewKey = "";
let autoRefreshTimer = null;
const lastRenderedHtml = new Map();
const pagedStore = new Map();

function invalidateOverviewCache() {
  overviewSeq++;
  lastOverviewAt = 0;
  overviewInFlight = null;
  overviewInFlightKey = "";
  if (overviewAbort) {
    overviewAbort.abort();
    overviewAbort = null;
  }
}

function setHtmlIfChanged(el, html) {
  if (!el) return;
  if (lastRenderedHtml.get(el.id) === html) return;
  lastRenderedHtml.set(el.id, html);
  el.innerHTML = html;
}

function renderPagedList(el, items, renderItem, emptyHtml) {
  if (!el) return;
  if (!items || items.length === 0) {
    pagedStore.delete(el.id);
    setHtmlIfChanged(el, emptyHtml);
    return;
  }
  const prev = pagedStore.get(el.id);
  const limit = prev ? Math.max(LIST_PAGE_SIZE, prev.limit) : LIST_PAGE_SIZE;
  const visibleCount = Math.min(items.length, limit);
  pagedStore.set(el.id, { items, renderItem, emptyHtml, limit: visibleCount });

  let html = "";
  for (let i = 0; i < visibleCount; i++) {
    html += renderItem(items[i]);
  }
  if (items.length > visibleCount) {
    const remaining = items.length - visibleCount;
    html += `<div class="list-item"><button class="btn-ghost" type="button" data-show-more="${escapeHtml(el.id)}">显示更多（剩余 ${remaining} 条）</button></div>`;
  }
  setHtmlIfChanged(el, html);
}

document.addEventListener("click", (e) => {
  const moreBtn = e.target.closest("button[data-show-more]");
  if (!moreBtn) return;
  const targetId = moreBtn.dataset.showMore;
  const entry = pagedStore.get(targetId);
  const el = document.getElementById(targetId);
  if (!entry || !el) return;
  entry.limit = Math.min(entry.items.length, entry.limit + LIST_PAGE_SIZE);
  let html = "";
  for (let i = 0; i < entry.limit; i++) {
    html += entry.renderItem(entry.items[i]);
  }
  if (entry.items.length > entry.limit) {
    const remaining = entry.items.length - entry.limit;
    html += `<div class="list-item"><button class="btn-ghost" type="button" data-show-more="${escapeHtml(targetId)}">显示更多（剩余 ${remaining} 条）</button></div>`;
  }
  setHtmlIfChanged(el, html);
});

function scheduleAutoRefreshOverview() {
  if (autoRefreshTimer) clearTimeout(autoRefreshTimer);
  autoRefreshTimer = setTimeout(() => {
    autoRefreshTimer = null;
    refreshOverview().catch(() => {});
  }, 80);
}

let lastEndpointForBatch = "";
function updateModeBadge(opts = {}) {
  const autoRefresh = opts.autoRefresh !== false;
  const url = endpointInput.value.trim();
  const token = jwtInput.value.trim();
  if (url !== lastEndpointForBatch) {
    lastEndpointForBatch = url;
    latestBatchId = loadLatestBatchId();
  }
  const live = Boolean(url);
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(url);
  modeBadge.textContent = !live ? "本地交互沙盒模式" : isLocal ? "已连本机联调服务" : "已连 CloudBase 生产接口";
  modeBadge.className = `badge ${live ? "badge-live" : "badge-demo"}`;
  if (autoRefresh && live && isValidHttpUrl(url) && looksLikeJwt(token)) {
    scheduleAutoRefreshOverview();
  }
}
endpointInput.addEventListener("input", () => updateModeBadge());
jwtInput.addEventListener("input", () => updateModeBadge());
jwtInput.addEventListener("change", () => updateModeBadge());

// Tab navigation across all 6 operational workspaces
workspaceNav.addEventListener("click", (e) => {
  const btn = e.target.closest(".nav-tab");
  if (!btn) return;
  document.querySelectorAll(".nav-tab").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
  btn.classList.add("active");
  document.getElementById(btn.dataset.panel)?.classList.add("active");
  const url = endpointInput.value.trim();
  const token = jwtInput.value.trim();
  if (
    (btn.dataset.panel === "ws-ship" || btn.dataset.panel === "ws-funnel") &&
    isValidHttpUrl(url) &&
    looksLikeJwt(token)
  ) {
    refreshOverview().catch(() => {});
  }
});

/**
 * Calls live CloudBase HTTP endpoint if configured, otherwise executes deterministic sandbox simulation
 * matching `@wxtz/cloud` `dispatchCloudAction` contracts 1:1.
 */
async function callAdmin(action, payload = {}, opts = {}) {
  const url = endpointInput.value.trim();
  if (url) {
    const token = jwtInput.value.trim();
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        action,
        adminToken: token,
        payload,
      }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const json = await parseResponseJson(res);
    if (!json.ok) {
      if (json.code === "FORBIDDEN") {
        try {
          if (token && sessionStorage.getItem(JWT_SESSION_KEY) === token) {
            sessionStorage.removeItem(JWT_SESSION_KEY);
          }
        } catch {
          // ignore
        }
      }
      throw new Error(`[${json.code || "ERROR"}] ${json.message || "后台请求失败"}`);
    }
    return json.data;
  }

  // Deterministic local sandbox preview
  switch (action) {
    case "admin.liveSafeStockPlan": {
      const wSasa = Number(payload.shareWeights?.["TZ-SASA-01"] ?? 70);
      const wPapa = Number(payload.shareWeights?.["TZ-PAPA-01"] ?? 30);
      const totalW = Math.max(1, wSasa + wPapa);
      const days = Number(payload.horizonDays ?? 5);
      const poolUnits = days * 16; // 18 active JZH live weavers
      const sasaCraft = Math.floor(((poolUnits * wSasa) / totalW) * 0.85);
      const papaCraft = Math.floor(((poolUnits * wPapa) / totalW) * 0.85);
      return {
        "TZ-SASA-01": { readyStock: 4, craftCapacity: sasaCraft, totalSafeQty: 4 + sasaCraft },
        "TZ-PAPA-01": { readyStock: 2, craftCapacity: papaCraft, totalSafeQty: 2 + papaCraft },
      };
    }
    case "admin.previewDouyinCsv": {
      const hasRefunds = payload.refundRows !== undefined;
      const valid = hasRefunds || Boolean(payload.confirmZeroRefundsToday);
      return {
        valid,
        blockingErrors: valid ? [] : ["尚未上传今日售后退款表（若今日确实 0 退款，请勾选“确认今日 0 退款”后再导入）"],
        newOrderCount: Array.isArray(payload.orderRows) ? payload.orderRows.length : 0,
        mergedIntoExistingPkgCount: 0,
      };
    }
    case "admin.commitDouyinCsv": {
      if (payload.refundRows === undefined && !payload.confirmZeroRefundsToday) {
        throw new Error("[VALIDATION_ERROR] 请同时上传抖店退单CSV，或勾选【确认今日0退单】后再执行导单！");
      }
      const count = Array.isArray(payload.orderRows) ? payload.orderRows.length : 0;
      return {
        createdPackages: count,
        mergedOrders: 0,
        cancelledPreMake: payload.refundRows?.length ?? 0,
        cancelledInMake: 0,
        shippedUpdated: 0,
        signedUpdated: 0,
      };
    }
    case "admin.importDouyinLogistics": {
      const rows = Array.isArray(payload.rows) ? payload.rows : [];
      const pickupScheduledUpdated = rows.filter((r) => Boolean(r?.trackingNo) && !r?.pickedUpAtMs && !r?.signedAtMs).length;
      const shippedUpdated = rows.filter((r) => Boolean(r?.pickedUpAtMs)).length;
      const signedUpdated = rows.filter((r) => Boolean(r?.signedAtMs)).length;
      return {
        pickupScheduledUpdated,
        shippedUpdated,
        signedUpdated,
        mergedDuplicatesCount: 0,
        notFoundIds: [],
      };
    }
    case "admin.reconcileDouyinShippingBills": {
      const bills = Array.isArray(payload.bills) ? payload.bills : [];
      return { updatedCount: bills.length, notFoundTrackingNos: [] };
    }
    case "admin.syncWeaverDoudianAddress": {
      return { _id: payload.userId, doudianAddrSyncState: payload.state };
    }
    case "admin.reassignManualHold":
      return {
        package: {
          _id: payload.packageId,
          status: payload.targetWeaverId ? "offered" : "waiting_dispatch",
        },
      };
    case "admin.shipStarterKit":
      return {
        userId: payload.userId,
        starterKitTrackingNo: payload.trackingNo || "ZT_DEMO_KIT",
      };
    case "admin.funnelPassPortfolio":
      return { approvedCount: 1 };
    case "admin.funnelPassTrialPhotos":
      return { userId: payload.userId, stage: "sample_inspect" };
    case "admin.funnelSampleInspect":
      return { userId: payload.userId, stage: "pending_contract" };
    case "admin.funnelReleaseWaitCapacity":
      return { userId: payload.userId, stage: "pending_contract" };
    case "admin.arbitratePhotoReview":
      return { reviewStatus: payload.approve ? "approved" : "rejected" };
    case "admin.recordDouyinReturnAtStation": {
      const bp = Number(payload.advanceRatioBp ?? 5000);
      const total = 2800;
      const advanceFen = Math.max(1, Math.min(total, Math.floor((total * bp) / 10000)));
      return {
        refund: { _id: `ref_demo_${payload.packageId || "pkg"}` },
        advanceFen,
        remainingBalanceFen: total - advanceFen,
        yarnAccrualFen: 400,
      };
    }
    case "admin.resolveRefund":
      return {
        _id: payload.refundId,
        status: payload.approve ? "succeeded" : "rejected",
      };
    case "admin.completeReturnStationResale":
      return {
        refund: { _id: payload.refundId, returnStationStatus: "resold" },
        paidBalanceFen: 1400,
      };
    case "admin.recordCourierClaimRecovery":
      return {
        _id: payload.refundId,
        courierClaimStatus: "claimed",
        courierClaimedFen: Number(payload.claimedFen || 0),
      };
    case "admin.exportSupplierYarnCsv":
      return {
        exportBatchId: `yexp_${payload.weekKey}`,
        exportedClaimCount: 12,
        csvContent: [
          "claimId,weaverNo,recipient,phone,address,supplierSkuCode,qty",
          "claim_usr_01_2026-W48,WV-JZH-001,苏杭巧手,13800001111,浙江省嘉兴市南湖区***,JZH-4P-001,4",
          "claim_usr_02_2026-W48,WV-JZH-002,姑苏织造,13900002222,江苏省苏州市吴中区***,JZH-ACC-STD,2",
        ].join("\n"),
      };
    case "admin.exportBankPayoutCsv":
      return {
        batchId: "settle_20261124",
        payeeCount: 14,
        totalAmountFen: 486200,
        csvContent: [
          "batchId,weaverNo,bankAccountName,bankName,cardNo,netPayableYuan,memo",
          "settle_20261124,WV-JZH-001,林**,招商银行杭州分行,6214********8821,392.00,无限天真14天净工价结算",
        ].join("\n"),
      };
    case "admin.confirmBankPayoutPaid":
      return { paidPayees: 14, settledPackages: 168 };
    case "admin.funnelApproveContract":
      return {
        _id: payload.userId,
        weaverNo: payload.weaverNo,
        contractVersion: payload.contractVersion || "v2026.11",
        funnelStage: "approved",
        pool: "mp",
      };
    default:
      return { ok: true };
  }
}

function downloadTextFile(filename, content) {
  const blob = new Blob(["\uFEFF" + content], { type: "text/csv;charset=utf-8;" });
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 2000);
}

// ① Safe Stock Calculator
const btnCalcStock = document.getElementById("btnCalcStock");
btnCalcStock.addEventListener("click", () =>
  withBusyButton(btnCalcStock, async () => {
    try {
      const horizonDays = Number(document.getElementById("horizonDays").value || 5);
      const wSasa = Number(document.getElementById("weightSasa").value || 70);
      const wPapa = Number(document.getElementById("weightPapa").value || 30);
      const plan = await callAdmin("admin.liveSafeStockPlan", {
        horizonDays,
        shareWeights: { "TZ-SASA-01": wSasa, "TZ-PAPA-01": wPapa },
      });
      stockResultBox.innerHTML = Object.entries(plan)
        .map(
          ([sku, v]) =>
            `<div><strong>${escapeHtml(sku)}</strong>：建议挂车安全上限 <strong>${escapeHtml(v.totalSafeQty)} 件</strong>（余货直发 ${escapeHtml(v.readyStock)} + 排产净产能 ${escapeHtml(v.craftCapacity)}）</div>`,
        )
        .join("");
    } catch (err) {
      stockResultBox.textContent = err.message;
    }
  }),
);

// ② Douyin Dual-CSV Guard (caches parsed CSV rows when textarea is unchanged)
const csvJsonCache = new Map();

function readJsonTextarea(el, emptyFallback) {
  const raw = el.value.trim();
  if (!raw) return emptyFallback;
  const cached = csvJsonCache.get(el.id);
  if (cached && cached.raw === raw) return cached.rows;
  const parsed = JSON.parse(raw);
  csvJsonCache.set(el.id, { raw, rows: parsed });
  return parsed;
}

async function runCsvFlow(action, btn) {
  return withBusyButton(btn, async () => {
    try {
      const orderRows = readJsonTextarea(orderCsvJsonEl, []);
      const refundRows = readJsonTextarea(refundCsvJsonEl, undefined);
      const confirmZeroRefundsToday = chkZeroRefundEl.checked;
      const res = await callAdmin(action, { orderRows, refundRows, confirmZeroRefundsToday });
      if (action === "admin.previewDouyinCsv") {
        csvResultBox.textContent = res.valid
          ? `🔍 Dry-Run 预检通过：新增订单 ${res.newOrderCount} 笔，合并入现有包裹 ${res.mergedIntoExistingPkgCount} 笔。`
          : `⛔ Dry-Run 预检拦截：${(res.blockingErrors || []).join("；")}`;
      } else {
        invalidateOverviewCache();
        csvResultBox.textContent = `✅ 正式导入成功：新建包裹 ${res.createdPackages} 单，同买家合并 ${res.mergedOrders} 单，自动秒拦未开工退单 ${res.cancelledPreMake} 单。`;
      }
    } catch (err) {
      csvResultBox.textContent = `⛔ 强校验拦截：${err.message}`;
    }
  });
}
const btnPreviewCsv = document.getElementById("btnPreviewCsv");
const btnCommitCsv = document.getElementById("btnCommitCsv");
btnPreviewCsv.addEventListener("click", () => runCsvFlow("admin.previewDouyinCsv", btnPreviewCsv));
btnCommitCsv.addEventListener("click", () => runCsvFlow("admin.commitDouyinCsv", btnCommitCsv));

async function loadCsvFile(inputId, targetEl, mapper, label) {
  const input = document.getElementById(inputId);
  const file = input?.files?.[0];
  if (!file) return;
  try {
    if (file.size > MAX_CSV_FILE_BYTES) {
      csvFileHint.textContent = `⛔ ${label}过大（>${Math.round(MAX_CSV_FILE_BYTES / 1024 / 1024)}MB），请拆表后再上传。`;
      return;
    }
    const table = parseCsvText(decodeCsvBytes(new Uint8Array(await file.arrayBuffer())));
    const { rows, errors } = mapper(table);
    if (errors.length) {
      csvFileHint.textContent = `⛔ ${label}解析失败：${errors.slice(0, 5).join("；")}`;
      return;
    }
    const serialized = rows.length > 500 ? JSON.stringify(rows) : JSON.stringify(rows, null, 2);
    targetEl.value = serialized;
    csvJsonCache.set(targetEl.id, { raw: serialized.trim(), rows });
    csvFileHint.textContent = `✅ ${label}已解析 ${rows.length} 行（${file.name}），请先预检再导入。`;
  } catch (err) {
    csvFileHint.textContent = `⛔ ${label}读取失败：${err instanceof Error ? err.message : String(err)}`;
  }
}
document
  .getElementById("orderCsvFile")
  ?.addEventListener("change", () => loadCsvFile("orderCsvFile", orderCsvJsonEl, mapDouyinOrderRows, "订单表"));
document
  .getElementById("refundCsvFile")
  ?.addEventListener("change", () => loadCsvFile("refundCsvFile", refundCsvJsonEl, mapDouyinRefundRows, "售后表"));

// ③ & ④ Live Overview Rendering
function renderFunnelQueueAction(f) {
  const uid = escapeHtml(f.userId);
  if (f.stage === "apply_entry") {
    return `<button class="btn-primary" data-fq-action="passPortfolio" data-uid="${uid}">通过作品集</button>`;
  }
  if (f.stage === "trial_make") {
    return `<button class="btn-primary" data-fq-action="passTrial" data-uid="${uid}">通过试钩照</button>`;
  }
  if (f.stage === "sample_inspect") {
    return `<button class="btn-primary" data-fq-action="passSample" data-uid="${uid}">实物终验通过</button>`;
  }
  if (f.stage === "wait_capacity") {
    return `<button class="btn-primary" data-fq-action="releaseCapacity" data-uid="${uid}">开闸放行签约</button>`;
  }
  return `<span class="badge badge-live">待签约 (${uid})</span>`;
}

function renderOverviewError(message) {
  const errHtml = `<div class="list-item"><span class="list-error">⛔ ${escapeHtml(message)}</span></div>`;
  for (const el of [readyShipGroupsEl, manualHoldListEl, starterKitListEl, arbitrateListEl, funnelQueueListEl, afterSaleListEl]) {
    if (el) {
      pagedStore.delete(el.id);
      setHtmlIfChanged(el, errHtml);
    }
  }
}

async function refreshOverview(opts = {}) {
  if (autoRefreshTimer) {
    clearTimeout(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  const force = Boolean(opts.force);
  const url = endpointInput.value.trim();
  const token = jwtInput.value.trim();
  if (!url) return;
  const reqKey = `${url}|${token}`;

  if (!force) {
    if (overviewInFlight && overviewInFlightKey === reqKey) {
      return overviewInFlight;
    }
    if (lastOverviewKey === reqKey && Date.now() - lastOverviewAt < OVERVIEW_TTL_MS) {
      return;
    }
  }

  const seq = ++overviewSeq;
  if (overviewAbort) overviewAbort.abort();
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  overviewAbort = controller;

  const task = (async () => {
    try {
      const data = await callAdmin("admin.overview", {}, { signal: controller?.signal });
      if (seq !== overviewSeq || !data || !Array.isArray(data.readyPackages)) return;
      lastOverviewAt = Date.now();
      lastOverviewKey = reqKey;

      if (typeof data.currentMonthSalesFen === "number") {
        const yuan = data.currentMonthSalesFen / 100;
        if (taxCurrentText) {
          taxCurrentText.textContent = `¥${yuan.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        }
        if (taxBarFill) {
          taxBarFill.style.width = `${Math.min(100, Math.max(0, Math.round((data.currentMonthSalesFen / 10_000_000) * 100)))}%`;
        }
      }

      const riskBadge = (lvl) => {
        if (lvl === "collision_high_risk") return `<span class="badge badge-demo">🔴同城异款高危</span>`;
        if (lvl === "mixed_sku") return `<span class="badge badge-demo">🟡异款扫面单</span>`;
        if (lvl === "same_sku") return `<span class="badge badge-live">🟢全同款免核</span>`;
        return `<span class="badge badge-live">单包直发</span>`;
      };

      if (Array.isArray(data.doudianDispatchGroups) && data.doudianDispatchGroups.length > 0) {
        renderPagedList(
          readyShipGroupsEl,
          data.doudianDispatchGroups,
          (g) =>
            `<div class="list-item"><div><strong>${escapeHtml(g.doudianAddressAlias)}</strong> ${riskBadge(g.riskLevel)}<div class="muted" style="margin:2px 0 0">待发 ${escapeHtml(g.packageCount)} 包（已出单号待揽 ${escapeHtml(g.pickupScheduledCount)}） · 短码 ${escapeHtml(g.weaverNo)}</div></div><div class="btn-group"><button class="btn-ghost" type="button" data-copy-text="${escapeHtml(g.commaOrderIds)}">复制单号串</button><button class="btn-ghost" type="button" data-copy-text="${escapeHtml(g.weaverNo)}">复制短码</button></div></div>`,
          `<div class="list-item"><span class="muted">当前暂无待发抖店包裹</span></div>`,
        );
      } else {
        renderPagedList(
          readyShipGroupsEl,
          data.readyPackages,
          (p) =>
            `<div class="list-item"><div><strong>包裹 ${escapeHtml(p._id)}</strong><div class="muted" style="margin:2px 0 0">织女 ${escapeHtml(p.assignedWeaverId || "-")}</div></div><span class="badge badge-live">待打单</span></div>`,
          `<div class="list-item"><span class="muted">当前暂无待打单包裹</span></div>`,
        );
      }

      renderPagedList(
        doudianAddressTodoListEl,
        data.doudianAddressTodos || [],
        (w) => {
          const uid = escapeHtml(w.userId);
          return `<div class="list-item"><div><strong>${escapeHtml(w.doudianAddressAlias)}</strong><div class="muted" style="margin:2px 0 0">状态：${escapeHtml(w.doudianAddrSyncState)} · 短码 ${escapeHtml(w.weaverNo)}</div></div><div class="btn-group"><button class="btn-primary" type="button" data-addr-sync="synced" data-addr-uid="${uid}">标为已同步</button><button class="btn-ghost" type="button" data-addr-sync="cold_evicted" data-addr-uid="${uid}">冷降级</button></div></div>`;
        },
        `<div class="list-item"><span class="muted">当前 500 抖店地址库无待同步/改址熔断织女</span></div>`,
      );

      renderPagedList(
        manualHoldListEl,
        data.manualHoldPackages || [],
        (p) => {
          const id = escapeHtml(p._id);
          return `<div class="list-item" data-hold-pkg="${id}"><div><strong>包裹 ${id}</strong> · 人工挂起</div><div class="btn-group"><input data-hold-target="${id}" placeholder="目标织女ID(可空)" style="width:140px" /><button class="btn-primary" data-reassign-pkg="${id}">改派</button></div></div>`;
        },
        `<div class="list-item"><span class="muted">当前暂无人工挂起包裹</span></div>`,
      );

      renderPagedList(
        starterKitListEl,
        data.pendingStarterKits || [],
        (f) => {
          const uid = escapeHtml(f.userId);
          return `<div class="list-item" data-kit-uid="${uid}"><div><strong>${uid}</strong><div class="muted" style="margin:2px 0 0">已签约 · 待寄发开工套装</div></div><div class="btn-group"><input data-kit-track="${uid}" placeholder="填写寄出单号" style="width:150px" /><button class="btn-primary" data-ship-kit="${uid}">标记已寄出</button></div></div>`;
        },
        `<div class="list-item"><span class="muted">当前暂无待发开工套装</span></div>`,
      );

      renderPagedList(
        arbitrateListEl,
        data.escalatedReviews || [],
        (r) => {
          const id = escapeHtml(r._id);
          return `<div class="list-item" data-review-id="${id}"><div><strong>${id}</strong> · 超时升级待仲裁</div><div class="btn-group"><button class="btn-primary" data-approve="true" data-rev="${id}">10秒通过</button><button class="btn-ghost" data-approve="false" data-rev="${id}">打回返修</button></div></div>`;
        },
        `<div class="list-item"><span class="muted">当前暂无超时待仲裁审照单</span></div>`,
      );

      renderPagedList(
        funnelQueueListEl,
        data.funnelCandidates || [],
        (f) =>
          `<div class="list-item"><div><strong>${escapeHtml(f.userId)}</strong><div class="muted" style="margin:2px 0 0">阶段 ${escapeHtml(f.stage)} · 池位 ${escapeHtml(f.silentPool || "priority")}</div></div><div class="btn-group">${renderFunnelQueueAction(f)}</div></div>`,
        `<div class="list-item"><span class="muted">当前暂无待审漏斗候选人</span></div>`,
      );

      const afterSaleItems = [
        ...(data.pendingRefunds || []).map((r) => ({ kind: "refund", r })),
        ...(data.returnStationItems || []).map((r) => ({ kind: "return", r })),
        ...(data.pendingCourierClaims || []).map((r) => ({ kind: "claim", r })),
      ];
      renderPagedList(
        afterSaleListEl,
        afterSaleItems,
        ({ kind, r }) => {
          const id = escapeHtml(r._id);
          if (kind === "refund") {
            return `<div class="list-item"><div><strong>待审退款 ${id}</strong><div class="muted" style="margin:2px 0 0">类型 ${escapeHtml(r.trigger)} · ¥${formatFenToYuan(r.amountFen)}</div></div><div class="btn-group"><button class="btn-primary" data-ref-approve="true" data-ref-id="${id}">同意退款</button><button class="btn-ghost" data-ref-approve="false" data-ref-id="${id}">驳回</button></div></div>`;
          }
          if (kind === "return") {
            return `<div class="list-item"><div><strong>退货站点在库 ${id}</strong><div class="muted" style="margin:2px 0 0">包 ${escapeHtml(r.packageId)} · 待重售尾款 ¥${formatFenToYuan(r.returnBalanceFen || 0)}</div></div><div class="btn-group"><input data-resale-ord="${id}" placeholder="重售新订单号" style="width:130px" /><button class="btn-primary" data-resale-id="${id}">重售补尾款</button></div></div>`;
          }
          return `<div class="list-item"><div><strong>待理赔丢件 ${id}</strong><div class="muted" style="margin:2px 0 0">包 ${escapeHtml(r.packageId)} · 已先结织女</div></div><div class="btn-group"><input data-claim-fen="${id}" type="number" placeholder="赔付(分)" style="width:95px" /><button class="btn-primary" data-claim-id="${id}">登记理赔到账</button></div></div>`;
        },
        `<div class="list-item"><span class="muted">当前暂无待处理退款、退货在库件或丢件理赔</span></div>`,
      );
    } catch (err) {
      if (seq !== overviewSeq || err?.name === "AbortError") return;
      renderOverviewError(`加载后台概览失败：${err instanceof Error ? err.message : String(err)}`);
      throw err;
    } finally {
      if (overviewInFlight === task) {
        overviewInFlight = null;
        overviewInFlightKey = "";
      }
      if (overviewAbort === controller) {
        overviewAbort = null;
      }
    }
  })();

  overviewInFlight = task;
  overviewInFlightKey = reqKey;
  return task;
}

// Initial local sandbox demo rows
setHtmlIfChanged(
  readyShipGroupsEl,
  [
    { alias: "D1-ZJ26108-林巧手", weaverNo: "ZJ26108", count: 5, orders: "69190001,69190002", tag: "🟢全同款免核" },
    { alias: "D1-JS26115-周织娘", weaverNo: "JS26115", count: 3, orders: "69190003,69190004", tag: "🟡异款扫面单" },
  ]
    .map(
      (g) =>
        `<div class="list-item"><div><strong>${escapeHtml(g.alias)}</strong> <span class="badge badge-live">${escapeHtml(g.tag)}</span><div class="muted" style="margin:2px 0 0">待发 ${escapeHtml(g.count)} 包 · 短码 ${escapeHtml(g.weaverNo)}</div></div><div class="btn-group"><button class="btn-ghost" type="button" data-copy-text="${escapeHtml(g.orders)}">复制单号串</button><button class="btn-ghost" type="button" data-copy-text="${escapeHtml(g.weaverNo)}">复制短码</button></div></div>`,
    )
    .join(""),
);

setHtmlIfChanged(
  doudianAddressTodoListEl,
  `<div class="list-item"><div><strong>D1-ZJ26109-王秀英</strong><div class="muted" style="margin:2px 0 0">状态：pending_sync · 短码 ZJ26109</div></div><div class="btn-group"><button class="btn-primary" type="button" data-addr-sync="synced" data-addr-uid="usr_demo_09">标为已同步</button></div></div>`,
);

setHtmlIfChanged(
  manualHoldListEl,
  `<div class="list-item"><div><strong>包裹 pkg_hold_demo_01</strong> · 连续 3 次邀约未接</div><span class="badge badge-demo">待人工指派</span></div>`,
);

setHtmlIfChanged(
  arbitrateListEl,
  `<div class="list-item" id="arbRow1"><div><strong>rev_pkg_092_1 (TZ-SASA-01)</strong> · 满2h仅1票(5分)自动升级</div><div class="btn-group"><button class="btn-primary" data-approve="true">10秒通过</button><button class="btn-ghost" data-approve="false">打回返修</button></div></div>`,
);

manualHoldListEl.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-reassign-pkg]");
  if (!btn) return;
  withBusyButton(btn, async () => {
    const packageId = btn.dataset.reassignPkg;
    const targetInput = btn.closest(".list-item")?.querySelector("input[data-hold-target]");
    const targetWeaverId = targetInput?.value?.trim() || undefined;
    try {
      const res = await callAdmin("admin.reassignManualHold", { packageId, targetWeaverId });
      const pkgObj = res.package || res;
      if (manualHoldResultEl) {
        manualHoldResultEl.textContent = `✅ 已重派包裹 ${pkgObj._id || packageId} -> 状态 ${pkgObj.status || "waiting_dispatch"}`;
      }
      invalidateOverviewCache();
      await refreshOverview({ force: true });
    } catch (err) {
      if (manualHoldResultEl) manualHoldResultEl.textContent = `⛔ 改派失败：${err.message}`;
    }
  });
});

starterKitListEl?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-ship-kit]");
  if (!btn) return;
  withBusyButton(btn, async () => {
    const userId = btn.dataset.shipKit;
    const trackInput = btn.closest(".list-item")?.querySelector("input[data-kit-track]");
    const trackingNo = trackInput?.value?.trim() || "";
    try {
      const res = await callAdmin("admin.shipStarterKit", { userId, trackingNo });
      if (starterKitResultEl) {
        starterKitResultEl.textContent = `✅ 已寄发开工套装给 ${res.userId || userId}（单号 ${res.starterKitTrackingNo || trackingNo}）`;
      }
      invalidateOverviewCache();
      await refreshOverview({ force: true });
    } catch (err) {
      if (starterKitResultEl) starterKitResultEl.textContent = `⛔ 寄发失败：${err.message}`;
    }
  });
});

document.addEventListener("click", (e) => {
  const copyBtn = e.target.closest("button[data-copy-text]");
  if (!copyBtn) return;
  const text = copyBtn.dataset.copyText || "";
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).catch(() => {});
  }
  const orig = copyBtn.textContent;
  copyBtn.textContent = "已复制";
  setTimeout(() => {
    copyBtn.textContent = orig;
  }, 1200);
});

doudianAddressTodoListEl?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-addr-sync]");
  if (!btn) return;
  withBusyButton(btn, async () => {
    const userId = btn.dataset.addrUid;
    const state = btn.dataset.addrSync;
    try {
      const res = await callAdmin("admin.syncWeaverDoudianAddress", { userId, state });
      if (doudianAddressTodoResultEl) {
        doudianAddressTodoResultEl.textContent = `✅ 已更新 ${res._id || userId} 抖店地址态 -> ${res.doudianAddrSyncState || state}`;
      }
      invalidateOverviewCache();
      await refreshOverview({ force: true });
    } catch (err) {
      if (doudianAddressTodoResultEl) doudianAddressTodoResultEl.textContent = `⛔ 更新失败：${err.message}`;
    }
  });
});

douyinParcelFileEl?.addEventListener("change", async () => {
  const file = douyinParcelFileEl.files?.[0];
  if (!file) return;
  if (file.size > MAX_CSV_FILE_BYTES) {
    if (douyinLogisticsFileHintEl) douyinLogisticsFileHintEl.textContent = "⛔ 文件超过 20MB 限制";
    return;
  }
  try {
    const table = await parseSpreadsheetBytes(await file.arrayBuffer());
    const mapped = mapDouyinParcelCenterRows(table);
    if (mapped.errors.length) {
      if (douyinLogisticsFileHintEl) douyinLogisticsFileHintEl.textContent = `⛔ 解析失败：${mapped.errors.join("；")}`;
      return;
    }
    douyinLogisticsJsonEl.value = JSON.stringify(mapped.rows, null, 2);
    const pickupOnly = mapped.rows.filter((r) => r.trackingNo && !r.pickedUpAtMs && !r.signedAtMs).length;
    const picked = mapped.rows.filter((r) => Boolean(r.pickedUpAtMs)).length;
    const signed = mapped.rows.filter((r) => Boolean(r.signedAtMs)).length;
    if (douyinLogisticsFileHintEl) {
      douyinLogisticsFileHintEl.textContent = `✅ 已解析「${file.name}」：共 ${mapped.rows.length} 单（去重多异常 ${mapped.mergedDuplicatesCount} 行；仅单号待揽 ${pickupOnly} / 实揽 ${picked} / 签收 ${signed}）。`;
    }
  } catch (err) {
    if (douyinLogisticsFileHintEl) douyinLogisticsFileHintEl.textContent = `⛔ 解析失败：${err.message}`;
  }
});

douyinBillFileEl?.addEventListener("change", async () => {
  const file = douyinBillFileEl.files?.[0];
  if (!file) return;
  if (file.size > MAX_CSV_FILE_BYTES) {
    if (douyinLogisticsFileHintEl) douyinLogisticsFileHintEl.textContent = "⛔ 账单文件超过 20MB 限制";
    return;
  }
  try {
    const table = await parseSpreadsheetBytes(await file.arrayBuffer());
    const mapped = mapDouyinShippingBillRows(table);
    if (mapped.errors.length) {
      if (douyinLogisticsFileHintEl) douyinLogisticsFileHintEl.textContent = `⛔ 账单解析失败：${mapped.errors.join("；")}`;
      return;
    }
    parsedShippingBills = mapped.bills;
    const totalYuan = (mapped.bills.reduce((a, b) => a + b.totalCostFen, 0) / 100).toFixed(2);
    if (douyinLogisticsFileHintEl) {
      douyinLogisticsFileHintEl.textContent = `✅ 已聚合账单「${file.name}」：${mapped.bills.length} 笔运单，预扣+尾差合计 ¥${totalYuan}，请点击「回填在线寄件两笔运费账单」。`;
    }
  } catch (err) {
    if (douyinLogisticsFileHintEl) douyinLogisticsFileHintEl.textContent = `⛔ 账单解析失败：${err.message}`;
  }
});

const btnReconcileBills = document.getElementById("btnReconcileBills");
btnReconcileBills?.addEventListener("click", () =>
  withBusyButton(btnReconcileBills, async () => {
    try {
      if (!parsedShippingBills.length) {
        if (douyinLogisticsResultEl) douyinLogisticsResultEl.textContent = "⛔ 请先上传在线寄件账单文件（.xlsx/.csv）";
        return;
      }
      const res = await callAdmin("admin.reconcileDouyinShippingBills", {
        bills: parsedShippingBills.map((b) => ({ trackingNo: b.trackingNo, totalCostFen: b.totalCostFen })),
      });
      if (douyinLogisticsResultEl) {
        douyinLogisticsResultEl.textContent = `✅ 运费对账完成：已更新 ${res.updatedCount} 笔运单运费，未命中 ${res.notFoundTrackingNos?.length ?? 0} 笔。`;
      }
    } catch (err) {
      if (douyinLogisticsResultEl) douyinLogisticsResultEl.textContent = `⛔ 运费回填失败：${err.message}`;
    }
  }),
);

const btnImportDouyinLogistics = document.getElementById("btnImportDouyinLogistics");
btnImportDouyinLogistics?.addEventListener("click", () =>
  withBusyButton(btnImportDouyinLogistics, async () => {
    try {
      const rows = JSON.parse(douyinLogisticsJsonEl.value || "[]");
      const res = await callAdmin("admin.importDouyinLogistics", { rows });
      const sched = res.pickupScheduledUpdated ?? 0;
      const shipped = res.shippedUpdated ?? res.shippedCount ?? 0;
      const signed = res.signedUpdated ?? res.signedCount ?? 0;
      const dedup = res.mergedDuplicatesCount ?? 0;
      const skipped = Array.isArray(res.notFoundIds) ? res.notFoundIds.length : (res.skippedCount ?? 0);
      if (douyinLogisticsResultEl) {
        douyinLogisticsResultEl.textContent = `✅ 回导完成：待揽收单号 ${sched} 单，实揽发货 ${shipped} 单，已签收 ${signed} 单，去重 ${dedup} 行，跳过 ${skipped} 单。`;
      }
      invalidateOverviewCache();
      await refreshOverview({ force: true });
    } catch (err) {
      if (douyinLogisticsResultEl) douyinLogisticsResultEl.textContent = `⛔ 回导失败：${err.message}`;
    }
  }),
);

funnelQueueListEl?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-fq-action]");
  if (!btn) return;
  withBusyButton(btn, async () => {
    const act = btn.dataset.fqAction;
    const userId = btn.dataset.uid;
    try {
      let res;
      if (act === "passPortfolio") res = await callAdmin("admin.funnelPassPortfolio", { userId });
      else if (act === "passTrial") res = await callAdmin("admin.funnelPassTrialPhotos", { userId });
      else if (act === "passSample") {
        res = await callAdmin("admin.funnelSampleInspect", {
          userId,
          trackingNo: `SAMPLE_${Date.now()}`,
          passed: true,
          shippingModeConfirmed: "auto_pickup",
        });
      } else if (act === "releaseCapacity") {
        res = await callAdmin("admin.funnelReleaseWaitCapacity", { userId });
      }
      if (funnelQueueResultEl) {
        if (act === "passPortfolio") {
          funnelQueueResultEl.textContent = `✅ 候选人 ${userId} 作品集已审核通过（${res?.approvedCount ?? 0} 份），等待织女端解锁试钩小样`;
        } else {
          funnelQueueResultEl.textContent = `✅ 候选人 ${userId} 已推进至阶段 ${res?.stage || "done"}`;
        }
      }
      invalidateOverviewCache();
      await refreshOverview({ force: true });
    } catch (err) {
      if (funnelQueueResultEl) funnelQueueResultEl.textContent = `⛔ 操作失败：${err.message}`;
    }
  });
});

const btnRecordDouyinReturn = document.getElementById("btnRecordDouyinReturn");
btnRecordDouyinReturn?.addEventListener("click", () =>
  withBusyButton(btnRecordDouyinReturn, async () => {
    try {
      const packageId = document.getElementById("retPkgId").value.trim();
      const advanceRatioBp = Number(document.getElementById("retAdvanceBp").value || 5000);
      const res = await callAdmin("admin.recordDouyinReturnAtStation", { packageId, advanceRatioBp });
      if (afterSaleResultEl) {
        afterSaleResultEl.textContent = `✅ 已入退货站点 (${res.refund?._id || packageId})：先付织女 ¥${formatFenToYuan(res.advanceFen)}，待重售尾款 ¥${formatFenToYuan(res.remainingBalanceFen)}。`;
      }
      invalidateOverviewCache();
      await refreshOverview({ force: true });
    } catch (err) {
      if (afterSaleResultEl) afterSaleResultEl.textContent = `⛔ 登记失败：${err.message}`;
    }
  }),
);

afterSaleListEl?.addEventListener("click", (e) => {
  const refBtn = e.target.closest("button[data-ref-approve]");
  if (refBtn) {
    withBusyButton(refBtn, async () => {
      try {
        const res = await callAdmin("admin.resolveRefund", {
          refundId: refBtn.dataset.refId,
          approve: refBtn.dataset.refApprove === "true",
        });
        if (afterSaleResultEl) afterSaleResultEl.textContent = `✅ 退款单 ${res._id || refBtn.dataset.refId} 已处理 -> ${res.status}`;
        invalidateOverviewCache();
        await refreshOverview({ force: true });
      } catch (err) {
        if (afterSaleResultEl) afterSaleResultEl.textContent = `⛔ 处理失败：${err.message}`;
      }
    });
    return;
  }

  const resaleBtn = e.target.closest("button[data-resale-id]");
  if (resaleBtn) {
    withBusyButton(resaleBtn, async () => {
      const refundId = resaleBtn.dataset.resaleId;
      const ordInput = resaleBtn.closest(".list-item")?.querySelector("input[data-resale-ord]");
      try {
        const res = await callAdmin("admin.completeReturnStationResale", {
          refundId,
          resaleOrderId: ordInput?.value?.trim() || "",
        });
        if (afterSaleResultEl) afterSaleResultEl.textContent = `✅ 退货件已重售，补付织女尾款 ¥${formatFenToYuan(res.paidBalanceFen)}。`;
        invalidateOverviewCache();
        await refreshOverview({ force: true });
      } catch (err) {
        if (afterSaleResultEl) afterSaleResultEl.textContent = `⛔ 补付失败：${err.message}`;
      }
    });
    return;
  }

  const claimBtn = e.target.closest("button[data-claim-id]");
  if (claimBtn) {
    withBusyButton(claimBtn, async () => {
      const refundId = claimBtn.dataset.claimId;
      const fenInput = claimBtn.closest(".list-item")?.querySelector("input[data-claim-fen]");
      try {
        const res = await callAdmin("admin.recordCourierClaimRecovery", {
          refundId,
          claimedFen: Number(fenInput?.value || 0),
          claimRefNo: `CLAIM_${Date.now()}`,
        });
        if (afterSaleResultEl) {
          afterSaleResultEl.textContent = `✅ 快递理赔已到账 ¥${formatFenToYuan(res.courierClaimedFen || 0)}，已冲减平台垫付。`;
        }
        invalidateOverviewCache();
        await refreshOverview({ force: true });
      } catch (err) {
        if (afterSaleResultEl) afterSaleResultEl.textContent = `⛔ 理赔登记失败：${err.message}`;
      }
    });
  }
});

arbitrateListEl.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-approve]");
  if (!btn) return;
  const row = btn.closest(".list-item") || document.getElementById("arbRow1");
  const rowButtons = row ? [...row.querySelectorAll("button[data-approve]")] : [btn];
  if (rowButtons.some((b) => b.disabled)) return;
  rowButtons.forEach((b) => {
    b.disabled = true;
  });
  const approve = btn.dataset.approve === "true";
  const reviewId = btn.dataset.rev || "rev_pkg_092_1";

  (async () => {
    try {
      await callAdmin("admin.arbitratePhotoReview", { reviewId, approve });
      // Invalidate any in-flight overview fetch so it cannot overwrite the arbitration confirmation row
      invalidateOverviewCache();
      if (row) {
        const span = document.createElement("span");
        span.textContent = `✅ 已完成 10 秒仲裁 (${reviewId})：${approve ? "通过并解锁扫码装袋" : "已退回返修"}`;
        row.replaceChildren(span);
        lastRenderedHtml.delete(arbitrateListEl.id);
      }
    } catch (err) {
      rowButtons.forEach((b) => {
        b.disabled = false;
      });
      if (row) {
        let errNode = row.querySelector(".list-error");
        if (!errNode) {
          errNode = document.createElement("div");
          errNode.className = "list-error";
          row.appendChild(errNode);
        }
        errNode.textContent = `⛔ 仲裁失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }
  })();
});

// ④ Funnel Contract Approval (Zero Deposit)
const btnApproveWeaver = document.getElementById("btnApproveWeaver");
btnApproveWeaver.addEventListener("click", () =>
  withBusyButton(btnApproveWeaver, async () => {
    try {
      const res = await callAdmin("admin.funnelApproveContract", {
        userId: document.getElementById("funnelUserId").value.trim(),
        weaverNo: document.getElementById("funnelWeaverNo").value.trim(),
        contractVersion: document.getElementById("funnelContractVer")?.value.trim() || "v2026.11",
      });
      funnelResultEl.textContent = `🎉 已确认协议 (${res.contractVersion || "v2026.11"}) 签署并正式开通织女 ${res.weaverNo}（零押金 · 初始排产池：${res.pool}）！`;
      invalidateOverviewCache();
      await refreshOverview({ force: true });
    } catch (err) {
      funnelResultEl.textContent = err.message;
    }
  }),
);

// ⑤ Weekly Supplier Yarn CSV Export
const btnExportYarnCsv = document.getElementById("btnExportYarnCsv");
btnExportYarnCsv.addEventListener("click", () =>
  withBusyButton(btnExportYarnCsv, async () => {
    try {
      const weekKey = document.getElementById("yarnWeekKey").value.trim();
      const res = await callAdmin("admin.exportSupplierYarnCsv", { weekKey });
      yarnCsvPreviewEl.textContent = res.csvContent;
      downloadTextFile(`jzh-supplier-yarn-${weekKey}.csv`, res.csvContent);
    } catch (err) {
      yarnCsvPreviewEl.textContent = `⛔ 导出失败：${err.message}`;
    }
  }),
);

// ⑥ 14-Day Corporate Bank Batch Payout CSV
let latestBatchId = loadLatestBatchId();
const btnExportBankCsv = document.getElementById("btnExportBankCsv");
btnExportBankCsv.addEventListener("click", () =>
  withBusyButton(btnExportBankCsv, async () => {
    try {
      const res = await callAdmin("admin.exportBankPayoutCsv");
      latestBatchId = res.batchId;
      saveLatestBatchId(latestBatchId);
      bankCsvPreviewEl.textContent = res.csvContent;
      downloadTextFile(`bank-payout-${res.batchId}.csv`, res.csvContent);
    } catch (err) {
      bankCsvPreviewEl.textContent = `⛔ 导出失败：${err.message}`;
    }
  }),
);

const btnConfirmBankPaid = document.getElementById("btnConfirmBankPaid");
btnConfirmBankPaid.addEventListener("click", () =>
  withBusyButton(btnConfirmBankPaid, async () => {
    try {
      const batchId = latestBatchId || loadLatestBatchId();
      const res = await callAdmin("admin.confirmBankPayoutPaid", { batchId });
      bankCsvPreviewEl.textContent = `✅ 批次 ${batchId} 已核销：共完成 ${res.paidPayees} 位织女汇款（结清 ${res.settledPackages} 个订单包）。`;
      saveLatestBatchId("");
    } catch (err) {
      bankCsvPreviewEl.textContent = `⛔ 核销失败：${err.message}`;
    }
  }),
);

// Passcode login -> exchanges WXTZ_ADMIN_PASSCODE for a 12h short-lived HMAC-SHA256 JWT
const btnAdminLogin = document.getElementById("btnAdminLogin");
btnAdminLogin?.addEventListener("click", () =>
  withBusyButton(btnAdminLogin, async () => {
    const url = endpointInput.value.trim();
    const passcode = jwtInput.value.trim();
    if (!url) {
      alert("请先填写 CloudBase HTTP 触发地址");
      return;
    }
    if (!passcode) {
      alert("请在输入框中填入运营口令");
      return;
    }
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "admin.login", payload: { passcode } }),
      });
      const json = await parseResponseJson(res);
      if (!json.ok || !json.data?.token) {
        throw new Error(`[${json.code || "LOGIN_FAIL"}] ${json.message || "登录失败"}`);
      }
      jwtInput.value = json.data.token;
      try {
        sessionStorage.setItem(JWT_SESSION_KEY, json.data.token);
      } catch {
        // ignore
      }
      latestBatchId = loadLatestBatchId();
      updateModeBadge({ autoRefresh: false });
      invalidateOverviewCache();
      await refreshOverview({ force: true });
    } catch (err) {
      alert(`登录失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }),
);

// Auto-bind to local persistent dev server when opened from `npm run dev`,
// or to the matching CloudBase HTTP Gateway when hosted on `*.tcloudbaseapp.com`
(async function bootstrapEndpoint() {
  if (endpointInput.value.trim()) return;
  if (location.hostname.endsWith(".tcloudbaseapp.com")) {
    const hostPrefix = location.hostname.replace(/\.tcloudbaseapp\.com$/, "");
    endpointInput.value = `https://${hostPrefix}.ap-shanghai.app.tcloudbase.com/wxtz-api`;
    try {
      const cached = sessionStorage.getItem(JWT_SESSION_KEY);
      if (cached && !jwtInput.value.trim()) jwtInput.value = cached;
    } catch {
      // ignore
    }
    latestBatchId = loadLatestBatchId();
    updateModeBadge();
    return;
  }
  if (location.protocol !== "http:") return;
  try {
    const res = await fetch("/__dev/bootstrap");
    if (!res.ok) return;
    const info = await res.json();
    // Re-check after await so manual/test inputs filled mid-flight are never overwritten
    if (endpointInput.value.trim() || jwtInput.value.trim()) return;
    if (info?.mode === "local-dev" && info.apiUrl && info.adminToken) {
      endpointInput.value = info.apiUrl;
      jwtInput.value = info.adminToken;
      latestBatchId = loadLatestBatchId();
      updateModeBadge();
    }
  } catch {
    // Ignore when running standalone static HTML
  }
})();
