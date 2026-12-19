import {
  NAV_TABS, STATE, WORKSTATION_HTTP, addLog, callAdmin, callWorkstation, downloadBlobFile, downloadTextFile,
  errMsg, formatWorkstationError, isAdminAuthed, loadSettings, loadTabData, refreshOverview, workstationHeaders,
} from "../f3b3Core.js";
import {
  renderAll, renderAuthModalBody, renderSpotlightBody, renderWeaverDrawerBody, renderWorkstationRailOnly,
} from "../f3b3Views.js";
import { html, setHtml } from "../safeHtml.js";
import { saveProductDraftLocally, restoreProductDraftLocally } from "./productDraft.js";

/** @typedef {import("../adminTypes.d.ts").AdminInboxTask} AdminInboxTask */
/** @typedef {import("../adminTypes.d.ts").AdminControlFields} AdminControlFields */
/** @template R @typedef {{ close?: string; log?: string | false | ((res: R) => string); toast?: string | ((res: R) => string); reload?: (res: R) => unknown; refresh?: boolean; after?: (res: R) => unknown; requireContent?: boolean }} AdminActionOpts */
/** @typedef {"admin.exportSupplierYarnCsv" | "admin.redownloadSupplierYarnCsv" | "admin.exportBankPayoutCsv" | "admin.redownloadBankPayoutCsv" | "admin.generateBagStickers" | "admin.recordBagStickerReplenish"} CsvAdminAction */

export const VALID_TABS = new Set(NAV_TABS.map((x) => x.key));
/** @type {Record<string, string>} */
export const TAB_ALIASES = { orders: "inbox", dispatch: "inbox", qc: "inbox", catalog: "product", studio: "product", weavers: "people" };

/** @type {(id: string) => (HTMLElement & AdminControlFields) | null} */
export const $ = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);
/** @param {string} id @param {string} [fb] @returns {string} */
export const val = (id, fb = "") => String($(id)?.value ?? fb).trim();
/** @template V @param {Record<string, V>} dict @param {string} key @returns {Record<string, V>} */
export const omitKey = (dict, key) => Object.fromEntries(Object.entries(dict).filter(([k]) => k !== key));
/** @param {string} tag @returns {(err: unknown) => void} */
export const warnCatch = (tag) => (err) => { console.warn(`[admin] ${tag}:`, errMsg(err)); };
export const safeRenderAll = () => { if ($("appRoot")) renderAll(); };
export const refreshDrawerIfOpen = () => { if ($("weaverDrawerModal")?.open) renderWeaverDrawerBody(); };

let toastTimer = /** @type {ReturnType<typeof setTimeout> | null} */ (null);
let toastRemainingMs = 0;
let toastStartedAt = 0;
let pendingConfirmAction = /** @type {(() => unknown) | null} */ (null);
let lastDialogTrigger = /** @type {HTMLElement | null} */ (null);
let authCloseBoundEl = /** @type {HTMLElement | null} */ (null);
let tabLoadSeq = 0;

export function bumpAuthSessionEpoch() {
  STATE.authEpoch++;
  tabLoadSeq++;
}

export function hideToast() {
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = null;
  toastRemainingMs = 0;
  $("toast")?.classList.remove("show");
}

/** @param {number} ms */
function scheduleToastHide(ms) {
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastRemainingMs = Math.max(800, ms);
  toastStartedAt = Date.now();
  toastTimer = setTimeout(hideToast, toastRemainingMs);
}

export const pauseToastTimer = () => {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
    toastRemainingMs = Math.max(1200, toastRemainingMs - (Date.now() - toastStartedAt));
  }
};

export const resumeToastTimer = () => {
  if (!toastTimer && toastRemainingMs > 0 && $("toast")?.classList.contains("show")) {
    scheduleToastHide(toastRemainingMs);
  }
};

/** @param {string} msg @param {number} [ms] @param {{ canUndo?: boolean }} [opts] */
export function showToast(msg, ms = 3600, opts = {}) {
  const el = $("toast"), txt = $("toastText");
  if (!el || !txt) return;
  const canUndo = Boolean(opts?.canUndo && STATE.lastUndo);
  txt.textContent = String(msg ?? "");
  for (const id of ["toastUndo", "toastCloseBtn"]) {
    const b = $(id);
    if (b) b.style.display = canUndo ? "" : "none";
  }
  el.classList.add("show");
  scheduleToastHide(canUndo ? Math.max(ms, 5200) : ms);
}

/** @param {string} [msg] @param {number} [ms] */
export const commitProd = (msg = "", ms = undefined) => {
  saveProductDraftLocally();
  renderAll();
  if (msg) showToast(msg, ms);
};

export function undoLastAction() {
  const u = STATE.lastUndo, pt = u?.kind === "round_delete" ? STATE.prod.parts?.[u.partIdx] : null;
  if (!u) return;
  STATE.lastUndo = null;
  if (pt && Array.isArray(pt.rounds)) {
    pt.rounds.splice(Math.min(u.idx, pt.rounds.length), 0, u.round);
    return commitProd("已恢复刚才删除的那一圈", 2600);
  }
  hideToast();
}

export function resetAuthModalTransientState() {
  STATE.pendingProdSwitchAfterLogin = false;
  STATE.authInlineError = "";
}

/** @param {string} id */
export function openDialog(id) {
  const dlg = $(id);
  if (!dlg) return;
  if (id === "authModal" && authCloseBoundEl !== dlg) {
    authCloseBoundEl = dlg;
    dlg.addEventListener?.("close", resetAuthModalTransientState);
  }
  lastDialogTrigger = typeof HTMLElement !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (!dlg.open) dlg.showModal?.();
}

/** @param {string} id */
export function closeDialog(id) {
  const dlg = $(id);
  if (id === "authModal") resetAuthModalTransientState();
  if (!dlg?.open) return;
  dlg.close?.();
  if (lastDialogTrigger && document.contains(lastDialogTrigger)) lastDialogTrigger.focus();
  lastDialogTrigger = null;
}

/** @param {string} id @param {(() => unknown) | undefined} [renderFn] */
export const openModal = (id, renderFn) => {
  renderFn?.();
  openDialog(id);
};

/** @param {string} id */
export const openDrawer = (id) => {
  STATE.activeDrawerWeaverId = id;
  openModal("weaverDrawerModal", renderWeaverDrawerBody);
};

export function openSpotlight() {
  STATE.spotlightQuery = "";
  STATE.spotlightLookupCard = null;
  openModal("spotlightModal", renderSpotlightBody);
  const inp = $("spotlightInput");
  if (inp) {
    inp.value = "";
    inp.focus();
  }
}

/** @param {{ title: string; desc: string; details?: Array<{ k: string; v: string }>; okLabel?: string; danger?: boolean; onConfirm: () => unknown }} opts */
export function openConfirmDialog({ title, desc, details = [], okLabel = "确认执行", danger = false, onConfirm }) {
  const cfmTitle = $("cfmTitle"), cfmDesc = $("cfmDesc"), btnCfmOk = $("btnCfmOk");
  if (cfmTitle) cfmTitle.textContent = title;
  if (cfmDesc) cfmDesc.textContent = desc;
  setHtml($("cfmDetails"), html`${details.map((d) => html`<div class="row-item sm"><span>${d.k}</span><strong>${d.v}</strong></div>`)}`);
  if (btnCfmOk) Object.assign(btnCfmOk, { textContent: okLabel, className: `btn ${danger ? "btn-danger" : "btn-primary"} btn-sm` });
  pendingConfirmAction = onConfirm;
  openDialog("confirmModal");
}

export const closeConfirm = () => {
  pendingConfirmAction = null;
  closeDialog("confirmModal");
};

export async function runPendingConfirmAction() {
  const fn = pendingConfirmAction;
  closeConfirm();
  if (typeof fn === "function") await fn();
}

export function syncUrlFromState() {
  if (typeof location === "undefined" || typeof history === "undefined") return;
  try {
    const u = new URL(location.href);
    u.searchParams.set("t", STATE.tab);
    if (STATE.tab === "inbox" && STATE.selectedId) u.searchParams.set("id", STATE.selectedId);
    else u.searchParams.delete("id");
    history.replaceState(null, "", u.toString());
  } catch (err) {
    console.warn("[admin] syncUrlFromState failed:", errMsg(err));
  }
}

export function readInitialUrlState() {
  const sp = new URLSearchParams(location.search), raw = sp.get("t"), t = raw ? (TAB_ALIASES[raw] || raw) : "";
  if (t && VALID_TABS.has(t)) STATE.tab = t;
  const idParam = sp.get("id");
  if (idParam) STATE.selectedId = idParam;
}

/** @param {unknown} err @param {string} label */
export function handleActionError(err, label) {
  const msg = errMsg(err);
  showToast(`${label ? `${label}失败：` : ""}${msg}`, 5000);
  addLog(`⚠️ ${label || "操作"}失败：${msg}`);
  if (!isAdminAuthed()) {
    renderAll();
    openModal("authModal", renderAuthModalBody);
  }
}

/** @param {() => unknown} fn @param {string} [label] */
export async function runAction(fn, label = "") {
  if (STATE.busy) return;
  STATE.busy = true;
  try {
    await fn();
  } catch (err) {
    handleActionError(err, label);
  } finally {
    STATE.busy = false;
  }
}

/** @template R @param {string | ((res: R) => string) | false | undefined} m @param {R} res */
const evalMsg = (m, res) => (typeof m === "function" ? m(res) : m);

/** @template {import("@wxtz/shared").AdminCloudAction} A @param {string} label @param {A} action @param {import("@wxtz/shared").CloudCallPayload<A>} payload @param {string | ((res: import("@wxtz/shared").CloudActionOutput<A>) => string)} msg @param {AdminActionOpts<import("@wxtz/shared").CloudActionOutput<A>>} [opts] */
export async function runAdminAction(label, action, payload, msg, opts = {}) {
  await runAction(async () => {
    const res = await callAdmin(action, payload);
    if (opts.close) closeDialog(opts.close);
    const logTxt = evalMsg(opts.log ?? msg, res), toastTxt = evalMsg(opts.toast ?? msg, res);
    if (logTxt && opts.log !== false) addLog(logTxt);
    if (toastTxt) showToast(toastTxt);
    if (opts.reload) await opts.reload(res);
    else if (opts.refresh !== false) await refreshOverview();
    if (opts.after) await opts.after(res);
    renderAll();
  }, label);
}

/** @param {import("@wxtz/shared").AdminUpdateSettingsInput} patch @param {string} log @param {string} toast @param {{ reloadOnMiss?: boolean; extra?: (res: Record<string, unknown>) => unknown }} [opts] */
export async function applySettingsPatch(patch, log, toast, opts = {}) {
  const res = await callAdmin("admin.updateSettings", patch);
  if (res?.snapshot) STATE.settings = res.snapshot;
  else if (opts.reloadOnMiss) await loadSettings();
  if (opts.extra) await opts.extra(res);
  if (log) addLog(log);
  if (toast) showToast(toast);
  renderAll();
}

/** @param {string} label @param {import("@wxtz/shared").AdminUpdateSettingsInput} patch @param {string} log @param {string} toast @param {{ reloadOnMiss?: boolean; extra?: (res: Record<string, unknown>) => unknown }} [opts] */
export const saveSettingsPatch = (label, patch, log, toast, opts = {}) =>
  runAction(() => applySettingsPatch(patch, log, toast, opts), label);

/** @param {string} route @param {unknown} [body] @param {{ timeoutMs?: number; signal?: AbortSignal }} [opts] */
export async function callWsSnap(route, body = undefined, opts = {}) {
  const res = await callWorkstation(route, body, opts);
  const snap = res?.snapshot && typeof res.snapshot === "object" ? res.snapshot : (res && typeof res === "object" && "running" in res ? res : null);
  if (snap) STATE.wsSnapshot = snap;
  return res;
}

/** @param {string} label @param {Record<string, unknown>} patch @param {string} log @param {string} toast @param {boolean} [railOnly] @param {number | undefined} [ms] */
export const wsCfgPatch = (label, patch, log, toast, railOnly = false, ms = undefined) => runAction(async () => {
  await callWsSnap("/api/workstation/config", patch);
  if (log) addLog(log);
  if (toast) showToast(toast, ms);
  (railOnly ? renderWorkstationRailOnly : renderAll)();
}, label);

export const syncWsSettingsIfOnline = () => (STATE.wsOnline ? callWorkstation("/api/workstation/sync-settings", {}).catch(warnCatch("syncWsSettings")) : null);

/** @param {string} id */
export async function fetchSpotlightCard(id) {
  const ext = String(id || "").trim();
  if (!ext) return;
  STATE.spotlightLookupCard = await callAdmin("admin.lookupOrderFulfillmentCard", { externalOrderId: ext });
  renderSpotlightBody();
}

/** @param {string} id */
export const lookupSpotlightOrder = (id) => String(id || "").trim() && runAction(() => fetchSpotlightCard(id), "查订单进度");

/** @param {string} packageId */
export async function refreshOpenLookupCardsForPackage(packageId) {
  const spot = STATE.spotlightLookupCard, cs = STATE.csLookupCard;
  if (spot && spot.packageId === packageId && spot.externalOrderId) await fetchSpotlightCard(spot.externalOrderId).catch(warnCatch("refreshSpotlight"));
  if (cs && cs.packageId === packageId && cs.externalOrderId) {
    STATE.csLookupCard = await callAdmin("admin.lookupOrderFulfillmentCard", { externalOrderId: cs.externalOrderId })
      .catch((err) => { console.warn("[admin] refresh csLookupCard failed:", errMsg(err)); return STATE.csLookupCard; });
  }
}

/** @param {string} nextTab */
export async function switchTab(nextTab) {
  if (!VALID_TABS.has(nextTab)) return;
  STATE.tab = nextTab;
  if ((nextTab === "product" || nextTab === "media") && !STATE.activeProdKey && !STATE.prodDraftRestored) restoreProductDraftLocally({ onlyUnsavedNew: true });
  syncUrlFromState();
  renderAll();
  if (!isAdminAuthed()) return;
  const seq = ++tabLoadSeq;
  try {
    await loadTabData(nextTab);
    if (seq === tabLoadSeq) renderAll();
  } catch (err) {
    if (seq === tabLoadSeq) handleActionError(err, `加载${nextTab}`);
  }
}

/** @param {string} id @returns {AdminInboxTask | null} */
export const findTaskById = (id) => [...STATE.tasks, ...STATE.resolvedToday].find((t) => t.id === id) || null;

/** @param {string} route @param {unknown} body @param {string} filename @param {string} errLabel @param {string} toastMsg @param {string} [logMsg] */
export async function downloadWorkstationXlsx(route, body, filename, errLabel, toastMsg, logMsg = "") {
  let res;
  try {
    res = await fetch(`${WORKSTATION_HTTP}${route}`, {
      method: "POST",
      headers: workstationHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(formatWorkstationError(err));
  }
  if (!res.ok) throw new Error(`${errLabel} (HTTP ${res.status})`);
  downloadBlobFile(filename, await res.blob());
  if (logMsg) addLog(logMsg);
  if (toastMsg) showToast(toastMsg);
}

/** @template {CsvAdminAction} A @param {string} label @param {A} action @param {import("@wxtz/shared").CloudCallPayload<A>} payload @param {(res: import("@wxtz/shared").CloudActionOutput<A>) => string} fileFn @param {string | ((res: import("@wxtz/shared").CloudActionOutput<A>) => string)} msg @param {AdminActionOpts<import("@wxtz/shared").CloudActionOutput<A>>} [opts] */
export const downloadCsvAdmin = (label, action, payload, fileFn, msg, opts = {}) =>
  runAdminAction(label, action, payload, msg, {
    ...opts,
    after: (r) => {
      const f = fileFn(r);
      if (f && (opts.requireContent ? r.csvContent : true)) downloadTextFile(f, String(r.csvContent || ""));
      opts.after?.(r);
    },
  });
