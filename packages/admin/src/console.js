import { mapDouyinOrderRows, mapDouyinParcelCenterRows, mapDouyinRefundRows, mapDouyinShippingBillRows, parseSpreadsheetBytes } from "./douyinCsvParse.js";
import { html, setDictEntry, setHtml } from "./safeHtml.js";
import {
  CLOUD_JWT_SESSION_KEY, DB_MODE_META, DB_MODE_STORAGE_KEY, DEFAULT_STAGING_API_URL, ENDPOINT_SESSION_KEY,
  HHMM_RE, JWT_SESSION_KEY, NAV_TABS, PROD_JWT_SESSION_KEY, STAGING_JWT_SESSION_KEY, STATE, WORKSTATION_HTTP,
  WS_TOKEN_STORAGE_KEY, addLog, bootstrapEndpoint, calcProductEconomics, callAdmin, callWorkstation,
  computeDispatchWaveTimeoutMs, computeDualEnvState, connectWorkstationWs, copyTextSafe, downloadBlobFile, downloadTextFile, encodePairingCode,
  errMsg, fenToYuan, formatWorkstationError, getActiveDbMode, getStoredStageJwt, isAdminAuthed,
  isLoopbackOriginPage, isValidHttpUrl, loadCatalogStudio, loadRecruitState, loadSettings, loadStyleIntoStudio,
  loadSystemHealth, loadTabData, loadTickets, loadWeaversAndReviewers, loadWorkstationRiskIncidents,
  localStorageGet, localStorageSet, parseBoundedInt, parseHHMMMinutes,
  refreshLoopbackWorkstationToken, refreshOverview, resetSensitiveAdminState, runWorkstationSelfCheckApi,
  storageSet, syncAdminUserFromToken, syncCredentialsToWorkstation, workstationHeaders, yuanToFenInt,
} from "./f3b3Core.js";
import {
  getActivePart, patchProductDerivedUI, readyStats, renderAll, renderAuthModalBody, renderBagStickerQrModalBody,
  renderCoolingModalBody, renderLightboxContent, renderOfflineShipModalBody, renderPhonePreviewModalBody,
  renderReviewerModalBody, renderSafeStockModalBody, renderSelfCheckModalBody, renderSettlementModalBody,
  renderSpotlightBody, renderVideoPickerModalBody, renderWeaverDrawerBody, renderWorkstationRailOnly,
  renderYarnModalBody,
} from "./f3b3Views.js";
import {
  CSV_UPLOAD_CHUNK_SIZE, buildCourierClaimPayload, buildMatchingRefundSubset, chunkBillsByTrackingNo,
  chunkOrdersByParent, chunkRows, indexRefundsByOrderKeys, partitionRefundsForFirstChunk,
} from "./controllers/csvChunking.js";
import {
  buildProductXlsxSpec, buildStockXlsxTargets, buildUnifiedCatalogPayload, clearProductDraftLocally,
  initFreshProductDraft, restoreProductDraftLocally, saveProductDraftLocally,
} from "./controllers/productDraft.js";
export {
  buildCourierClaimPayload, buildProductXlsxSpec, buildStockXlsxTargets, chunkBillsByTrackingNo,
  chunkOrdersByParent, chunkRows, restoreProductDraftLocally,
};
const VALID_TABS = new Set(NAV_TABS.map((x) => x.key));
/** @typedef {import("./adminTypes.d.ts").AdminInboxTask} AdminInboxTask */
/** @typedef {HTMLElement & { disabled?: boolean }} ClickTargetEl */
/** @template R @typedef {{ close?: string; log?: string | false | ((res: R) => string); toast?: string | ((res: R) => string); reload?: (res: R) => unknown; refresh?: boolean; after?: (res: R) => unknown; requireContent?: boolean }} AdminActionOpts */
/** @typedef {"admin.exportSupplierYarnCsv" | "admin.redownloadSupplierYarnCsv" | "admin.exportBankPayoutCsv" | "admin.redownloadBankPayoutCsv" | "admin.generateBagStickers" | "admin.recordBagStickerReplenish"} CsvAdminAction */
/** @type {Record<string, string>} */
const TAB_ALIASES = { orders: "inbox", dispatch: "inbox", qc: "inbox", catalog: "product", studio: "product", weavers: "people" };
/** @type {Record<string, "assist_fill" | "confirm_once" | "full_auto">} */
const MODE_TO_WS = { assist: "assist_fill", confirm: "confirm_once", full: "full_auto" };
/** @type {(id: string) => (HTMLElement & import("./adminTypes.d.ts").AdminControlFields) | null} */
const $ = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);
const val = (/** @type {string} */ id, fb = "") => String($(id)?.value ?? fb).trim();
/** @template V @param {Record<string, V>} dict @param {string} key @returns {Record<string, V>} */
const omitKey = (dict, key) => Object.fromEntries(Object.entries(dict).filter(([k]) => k !== key));
const warnCatch = (/** @type {string} */ tag) => (/** @type {unknown} */ err) => { console.warn(`[admin] ${tag}:`, errMsg(err)); };
const safeRenderAll = () => { if ($("appRoot")) renderAll(); };
const refreshDrawerIfOpen = () => { if ($("weaverDrawerModal")?.open) renderWeaverDrawerBody(); };
let toastTimer = /** @type {ReturnType<typeof setTimeout> | null} */ (null), toastRemainingMs = 0, toastStartedAt = 0, manualStopSeq = 0;
let pendingConfirmAction = /** @type {(() => unknown) | null} */ (null), lastDialogTrigger = /** @type {HTMLElement | null} */ (null), tabLoadSeq = 0;

function hideToast() { if (toastTimer !== null) clearTimeout(toastTimer); toastTimer = null; toastRemainingMs = 0; $("toast")?.classList.remove("show"); }
function scheduleToastHide(/** @type {number} */ ms) { if (toastTimer !== null) clearTimeout(toastTimer); toastRemainingMs = Math.max(800, ms); toastStartedAt = Date.now(); toastTimer = setTimeout(hideToast, toastRemainingMs); }
const pauseToastTimer = () => { if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; toastRemainingMs = Math.max(1200, toastRemainingMs - (Date.now() - toastStartedAt)); } };
const resumeToastTimer = () => { if (!toastTimer && toastRemainingMs > 0 && $("toast")?.classList.contains("show")) scheduleToastHide(toastRemainingMs); };
function showToast(/** @type {string} */ msg, ms = 3600, /** @type {{ canUndo?: boolean }} */ opts = {}) {
  const el = $("toast"), txt = $("toastText");
  if (!el || !txt) return;
  const canUndo = Boolean(opts?.canUndo && STATE.lastUndo);
  txt.textContent = String(msg ?? "");
  for (const id of ["toastUndo", "toastCloseBtn"]) { const b = $(id); if (b) b.style.display = canUndo ? "" : "none"; }
  el.classList.add("show"); scheduleToastHide(canUndo ? Math.max(ms, 5200) : ms);
}
function undoLastAction() {
  const u = STATE.lastUndo, pt = u?.kind === "round_delete" ? STATE.prod.parts?.[u.partIdx] : null;
  if (!u) return;
  STATE.lastUndo = null;
  if (pt && Array.isArray(pt.rounds)) { pt.rounds.splice(Math.min(u.idx, pt.rounds.length), 0, u.round); return commitProd("已恢复刚才删除的那一圈", 2600); }
  hideToast();
}

const commitProd = (/** @type {string} */ msg = "", /** @type {number | undefined} */ ms = undefined) => { saveProductDraftLocally(); renderAll(); if (msg) showToast(msg, ms); };

function maybeAutoRetryBlockedWeaver(/** @type {string | undefined} */ userId, /** @type {string | undefined} */ weaverNo) {
  if (!STATE.wsOnline || STATE.wsSnapshot?.config?.autoResumeAfterVerify === false) return;
  const ds = STATE.wsSnapshot?.lastDispatch?.details;
  if (!Array.isArray(ds) || !ds.some((d) => d.outcome === "blocked" && (d.weaverId === userId || (weaverNo && d.weaverNo === weaverNo)))) return;
  showToast(`地址已同步，正在自动重发 ${weaverNo || userId} 的待发包…`, 4500);
  void callWorkstation("/api/workstation/dispatch", { singleWeaverId: userId, mode: MODE_TO_WS[STATE.mode] || "confirm_once", humanConfirmed: true }, { timeoutMs: 120_000 })
    .then(async () => { await refreshOverview(); safeRenderAll(); }).catch(warnCatch("autoRetryBlockedWeaver"));
}

let authCloseBoundEl = /** @type {HTMLElement | null} */ (null);
function resetAuthModalTransientState() {
  STATE.pendingProdSwitchAfterLogin = false;
  STATE.authInlineError = "";
}
function openDialog(/** @type {string} */ id) {
  const dlg = $(id);
  if (!dlg) return;
  if (id === "authModal" && authCloseBoundEl !== dlg) {
    authCloseBoundEl = dlg;
    dlg.addEventListener?.("close", resetAuthModalTransientState);
  }
  lastDialogTrigger = typeof HTMLElement !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (!dlg.open) dlg.showModal?.();
}
function closeDialog(/** @type {string} */ id) {
  const dlg = $(id);
  if (id === "authModal") resetAuthModalTransientState();
  if (!dlg?.open) return;
  dlg.close?.();
  if (lastDialogTrigger && document.contains(lastDialogTrigger)) lastDialogTrigger.focus();
  lastDialogTrigger = null;
}
const openModal = (/** @type {string} */ id, /** @type {(() => unknown) | undefined} */ renderFn) => { renderFn?.(); openDialog(id); };
const openDrawer = (/** @type {string} */ id) => { STATE.activeDrawerWeaverId = id; openModal("weaverDrawerModal", renderWeaverDrawerBody); };
function openSpotlight() {
  STATE.spotlightQuery = ""; STATE.spotlightLookupCard = null;
  openModal("spotlightModal", renderSpotlightBody);
  const inp = $("spotlightInput");
  if (inp) { inp.value = ""; inp.focus(); }
}
function openConfirmDialog(/** @type {{ title: string; desc: string; details?: Array<{ k: string; v: string }>; okLabel?: string; danger?: boolean; onConfirm: () => unknown }} */ { title, desc, details = [], okLabel = "确认执行", danger = false, onConfirm }) {
  const cfmTitle = $("cfmTitle"), cfmDesc = $("cfmDesc"), btnCfmOk = $("btnCfmOk");
  if (cfmTitle) cfmTitle.textContent = title; if (cfmDesc) cfmDesc.textContent = desc;
  setHtml($("cfmDetails"), html`${details.map((d) => html`<div class="row-item sm"><span>${d.k}</span><strong>${d.v}</strong></div>`)}`);
  if (btnCfmOk) Object.assign(btnCfmOk, { textContent: okLabel, className: `btn ${danger ? "btn-danger" : "btn-primary"} btn-sm` });
  pendingConfirmAction = onConfirm;
  openDialog("confirmModal");
}

function syncUrlFromState() {
  if (typeof location === "undefined" || typeof history === "undefined") return;
  try {
    const u = new URL(location.href);
    u.searchParams.set("t", STATE.tab);
    if (STATE.tab === "inbox" && STATE.selectedId) u.searchParams.set("id", STATE.selectedId); else u.searchParams.delete("id");
    history.replaceState(null, "", u.toString());
  } catch (err) { console.warn("[admin] syncUrlFromState failed:", errMsg(err)); }
}
function readInitialUrlState() {
  const sp = new URLSearchParams(location.search), raw = sp.get("t"), t = raw ? (TAB_ALIASES[raw] || raw) : "";
  if (t && VALID_TABS.has(t)) STATE.tab = t;
  const idParam = sp.get("id"); if (idParam) STATE.selectedId = idParam;
}

function handleActionError(/** @type {unknown} */ err, /** @type {string} */ label) {
  const msg = errMsg(err);
  showToast(`${label ? `${label}失败：` : ""}${msg}`, 5000);
  addLog(`⚠️ ${label || "操作"}失败：${msg}`);
  if (!isAdminAuthed()) { renderAll(); openModal("authModal", renderAuthModalBody); }
}
async function runAction(/** @type {() => unknown} */ fn, label = "") {
  if (STATE.busy) return;
  STATE.busy = true;
  try { await fn(); } catch (err) { handleActionError(err, label); } finally { STATE.busy = false; }
}
/** @template R @param {string | ((res: R) => string) | false | undefined} m @param {R} res */
const evalMsg = (m, res) => (typeof m === "function" ? m(res) : m);
/** @template {import("@wxtz/shared").AdminCloudAction} A @param {string} label @param {A} action @param {import("@wxtz/shared").CloudActionInput<A>} payload @param {string | ((res: import("@wxtz/shared").CloudActionOutput<A>) => string)} msg @param {AdminActionOpts<import("@wxtz/shared").CloudActionOutput<A>>} [opts] */
async function runAdminAction(label, action, payload, msg, opts = {}) {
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
async function applySettingsPatch(/** @type {Record<string, unknown>} */ patch, /** @type {string} */ log, /** @type {string} */ toast, /** @type {{ reloadOnMiss?: boolean; extra?: (res: Record<string, unknown>) => unknown }} */ opts = {}) {
  const res = await callAdmin("admin.updateSettings", patch);
  if (res?.snapshot) STATE.settings = res.snapshot; else if (opts.reloadOnMiss) await loadSettings();
  if (opts.extra) await opts.extra(res);
  if (log) addLog(log);
  if (toast) showToast(toast);
  renderAll();
}
const saveSettingsPatch = (/** @type {string} */ label, /** @type {Record<string, unknown>} */ patch, /** @type {string} */ log, /** @type {string} */ toast, /** @type {{ reloadOnMiss?: boolean; extra?: (res: Record<string, unknown>) => unknown }} */ opts = {}) =>
  runAction(() => applySettingsPatch(patch, log, toast, opts), label);

async function callWsSnap(/** @type {string} */ route, /** @type {unknown} */ body = undefined, /** @type {{ timeoutMs?: number; signal?: AbortSignal }} */ opts = {}) {
  const res = await callWorkstation(route, body, opts);
  const snap = res?.snapshot && typeof res.snapshot === "object" ? res.snapshot : (res && typeof res === "object" && "running" in res ? res : null);
  if (snap) STATE.wsSnapshot = snap;
  return res;
}
const wsCfgPatch = (/** @type {string} */ label, /** @type {Record<string, unknown>} */ patch, /** @type {string} */ log, /** @type {string} */ toast, railOnly = false, /** @type {number | undefined} */ ms = undefined) => runAction(async () => {
  await callWsSnap("/api/workstation/config", patch);
  if (log) addLog(log);
  if (toast) showToast(toast, ms);
  (railOnly ? renderWorkstationRailOnly : renderAll)();
}, label);
async function fetchSpotlightCard(/** @type {string} */ id) {
  const ext = String(id || "").trim();
  if (!ext) return;
  STATE.spotlightLookupCard = await callAdmin("admin.lookupOrderFulfillmentCard", { externalOrderId: ext });
  renderSpotlightBody();
}
const lookupSpotlightOrder = (/** @type {string} */ id) => String(id || "").trim() && runAction(() => fetchSpotlightCard(id), "查订单进度");
async function refreshOpenLookupCardsForPackage(/** @type {string} */ packageId) {
  const spot = STATE.spotlightLookupCard, cs = STATE.csLookupCard;
  if (spot && spot.packageId === packageId && spot.externalOrderId) await fetchSpotlightCard(spot.externalOrderId).catch(warnCatch("refreshSpotlight"));
  if (cs && cs.packageId === packageId && cs.externalOrderId) STATE.csLookupCard = await callAdmin("admin.lookupOrderFulfillmentCard", { externalOrderId: cs.externalOrderId }).catch(() => STATE.csLookupCard);
}

async function switchTab(/** @type {string} */ nextTab) {
  if (!VALID_TABS.has(nextTab)) return;
  STATE.tab = nextTab;
  if ((nextTab === "product" || nextTab === "media") && !STATE.activeProdKey && !STATE.prodDraftRestored) restoreProductDraftLocally({ onlyUnsavedNew: true });
  syncUrlFromState(); renderAll();
  if (!isAdminAuthed()) return;
  const seq = ++tabLoadSeq;
  try { await loadTabData(nextTab); if (seq === tabLoadSeq) renderAll(); }
  catch (err) { if (seq === tabLoadSeq) handleActionError(err, `加载${nextTab}`); }
}
const findTaskById = (/** @type {string} */ id) => [...STATE.tasks, ...STATE.resolvedToday].find((t) => t.id === id) || null;
async function finishInboxTask(/** @type {AdminInboxTask} */ task, /** @type {string} */ doneText, /** @type {string} */ logMsg, /** @type {string} */ toastMsg, syncSel = true) {
  STATE.tasks = STATE.tasks.filter((t) => t.id !== task.id);
  STATE.rejectChips.clear(); STATE.kitTrackingById = omitKey(STATE.kitTrackingById, task.id); STATE.kitTrackErrorById = omitKey(STATE.kitTrackErrorById, task.id);
  const resolved = { ...task, done: true, doneText };
  STATE.resolvedToday.unshift(resolved);
  if (STATE.resolvedToday.length > 30) STATE.resolvedToday.length = 30;
  STATE.selectedId = STATE.tasks[0]?.id || resolved.id;
  syncUrlFromState();
  if (logMsg) addLog(logMsg);
  if (toastMsg) showToast(toastMsg);
  await refreshOverview();
  if (syncSel && STATE.tasks.length && !STATE.tasks.some((t) => t.id === STATE.selectedId)) { STATE.selectedId = STATE.tasks[0].id; syncUrlFromState(); }
  renderAll();
}
/** @template {import("@wxtz/shared").AdminCloudAction} A @param {AdminInboxTask} task @param {A} action @param {import("@wxtz/shared").CloudActionInput<A>} payload @param {string} done @param {string} log @param {string} toast @param {boolean} [syncSel] */
const runInbox = async (task, action, payload, done, log, toast, syncSel = true) => { await callAdmin(action, payload); return finishInboxTask(task, done, log, toast, syncSel); };
/** @template {import("@wxtz/shared").AdminCloudAction} A @param {AdminInboxTask} task @param {A} action @param {import("@wxtz/shared").CloudActionInput<A>} payload @param {string} done @param {string} log @param {string} toast @param {boolean} [syncSel] @returns {() => Promise<void>} */
const inboxStep = (task, action, payload, done, log, toast, syncSel = true) => () => runInbox(task, action, payload, done, log, toast, syncSel);

async function executeInboxPrimary(/** @type {AdminInboxTask} */ task) {
  const r = task.raw, pkgId = String(r.packageId || ""), docId = String(r._id || ""), pid = pkgId || docId, uid = String(r.userId || "");
  /** @type {Record<string, (() => Promise<void>) | undefined>} */
  const asDirect = {
    pending_review: inboxStep(task, "admin.confirmPendingAftersaleRefund", { packageId: pkgId }, "已确认退单并按阶段流转止损", `确认待审退单：${r.externalOrderIds?.[0] || pkgId}`, "已确认退单并按阶段止损"),
    cancel_pickup_pending: inboxStep(task, "admin.confirmDouyinPickupCancelled", { packageId: pkgId, outcome: "cancelled" }, "已确认取消在线寄件，成品转入织女余货", `确认撤回在线寄件：${pkgId}`, `已确认撤件并转余货 ${pkgId}`),
    in_transit_intercept: inboxStep(task, "admin.resolveInTransitReturn", { packageId: pkgId, outcome: "return_to_weaver_stock" }, "已拦截退回织女余货（100%保留工价）", `在途拦截退回织女余货：${pkgId}`, `在途包裹 ${pkgId} 已转织女余货`),
    signed_return_pending: inboxStep(task, "admin.recordDouyinReturnAtStation", { packageId: pkgId }, "退货已到站，已预付 50% 工价并入待重售", `退货到站预付50%：${pkgId}`, `已登记退货到站 ${pkgId}`),
  };
  /** @type {Record<string, (() => Promise<void>) | undefined>} */
  const directMap = {
    aftersale: r.aftersaleState ? asDirect[r.aftersaleState] : undefined,
    mp_refund: inboxStep(task, "admin.resolveRefund", { refundId: docId, approve: true }, "已同意小程序退款并执行打款", `同意小程序退款：${docId}`, `已同意退款 ${docId}`),
    review: inboxStep(task, "admin.arbitratePhotoReview", { reviewId: docId, approve: true }, "已合格放行，进入待封袋/待发流转", `审照放行：${docId}`, `已合格放行审照单 ${docId}`),
    manual_hold: inboxStep(task, "admin.reassignManualHold", { packageId: docId }, "已重置回公共派单池改派", `异常包裹改派：${docId}`, `包裹 ${docId} 已重放回派单池`),
    ticket_alert: inboxStep(task, "admin.resolveTicket", { ticketId: docId, reply: "运营待办已确认处理", nextStatus: "resolved" }, "已标记工单办结", `办结异常工单：${docId}`, "异常工单已标记办结"),
    manual_sign: inboxStep(task, "admin.confirmPackageSigned", { packageId: pid }, "已手动确认签收并解冻织女工价", `手动确认签收：${pid}`, `已确认签收 ${pid}`),
  };
  const direct = directMap[task.kind];
  if (direct) return direct();
  if (task.kind === "address_sync") {
    await callAdmin("admin.syncWeaverDoudianAddress", { userId: uid, state: "synced" });
    maybeAutoRetryBlockedWeaver(r.userId, r.weaverNo);
    return finishInboxTask(task, "抖店地址态已标为 synced", `地址同步：${r.weaverNo || uid} -> synced`, "已确认地址同步，织女已恢复抖店派单");
  }
  if (task.kind === "funnel") {
    const { stage, sampleTrackingNo } = r, rawChoice = (uid && STATE.pickupChoices.get(uid)) || task.pickupChoice;
    const shipMode = /** @type {import("@wxtz/shared").ShippingMode} */ (rawChoice === "self_dropoff" ? "self_dropoff" : "auto_pickup");
    /** @type {Record<string, (() => Promise<void>) | undefined>} */
    const stepMap = {
      apply_entry: inboxStep(task, "admin.funnelPassPortfolio", { userId: uid }, "旧作初筛已通过，已下发试钩图解", `漏斗 1 通过：${uid}`, `已推进候选织女 ${uid}`),
      trial_make: inboxStep(task, "admin.funnelPassTrialPhotos", { userId: uid }, "试钩审照已通过，已下发寄样地址", `漏斗 2 通过：${uid}`, `已推进候选织女 ${uid}`),
      sample_inspect: inboxStep(task, "admin.funnelSampleInspect", { userId: uid, trackingNo: String(sampleTrackingNo || "") || `SAMPLE_${Date.now()}`, passed: true, shippingModeConfirmed: shipMode }, `实物终验合格（${shipMode}），已发送签约`, `漏斗 3 终验通过：${uid} (${shipMode})`, `已推进候选织女 ${uid}`),
      wait_capacity: inboxStep(task, "admin.funnelReleaseWaitCapacity", { userId: uid }, "已开闸放行至待签约", `等候池放行：${uid}`, `已推进候选织女 ${uid}`),
    };
    return ((stage && stepMap[stage]) || inboxStep(task, "admin.funnelApproveContract", { userId: uid }, "已正式开通织女资格", `正式开通织女：${uid}`, `已推进候选织女 ${uid}`))();
  }
  if (task.kind === "starter_kit") {
    const track = String(STATE.kitTrackingById[task.id] || "").trim();
    if (!track) { setDictEntry(STATE.kitTrackErrorById, task.id, "请先填写开工套装快递单号后再确认寄出"); renderAll(); $(`kitTrack_${task.id}`)?.focus(); return; }
    return runInbox(task, "admin.shipStarterKit", { userId: uid, trackingNo: track }, `开工套装已寄出（单号 ${track}）`, `寄出新手包：${uid} (${track})`, `已标记寄出开工套装 ${track}`);
  }
  if (task.kind === "payout") { STATE.activeSettleBatchId = task.batchId || ""; STATE.settleFailedMap.clear(); return openModal("settlementModal", renderSettlementModalBody); }
  await refreshOverview(); renderAll();
}

async function executeInboxSecondary(/** @type {AdminInboxTask} */ task, isRetakeOnly = false) {
  const r = task.raw, pkgId = String(r.packageId || ""), docId = String(r._id || ""), uid = String(r.userId || "");
  /** @type {Record<string, (() => Promise<void>) | undefined>} */
  const asDirect = {
    pending_review: inboxStep(task, "admin.releaseAftersaleHold", { packageId: pkgId, reason: "运营确认买家撤回/解除待审冻结" }, "已解除待审冻结，恢复派单与寄件", `解除待审冻结：${pkgId}`, `已解除冻结 ${pkgId}`, false),
    cancel_pickup_pending: inboxStep(task, "admin.confirmDouyinPickupCancelled", { packageId: pkgId, outcome: "already_picked_up" }, "已升格为在途拦截并冻结7天结算", `撤件升格在途拦截：${pkgId}`, `已升格在途拦截 ${pkgId}`, false),
    in_transit_intercept: inboxStep(task, "admin.resolveInTransitReturn", { packageId: pkgId, outcome: "failed_to_signed_return" }, "拦截失败转签收退货（7天结算继续冻结）", `在途拦截失败转签收退货：${pkgId}`, `已转签收退货跟进 ${pkgId}`, false),
  };
  /** @type {Record<string, (() => Promise<void>) | undefined>} */
  const directMap = {
    aftersale: r.aftersaleState ? asDirect[r.aftersaleState] : undefined,
    mp_refund: inboxStep(task, "admin.resolveRefund", { refundId: docId, approve: false }, "已驳回小程序退款申请", `驳回小程序退款：${docId}`, `已驳回退款 ${docId}`, false),
    address_sync: inboxStep(task, "admin.syncWeaverDoudianAddress", { userId: uid, state: "cold_evicted" }, "已冷降级 cold_evicted 腾出 500 槽位", `地址冷降级：${uid}`, "已将织女冷降级腾出槽位", true),
  };
  const direct = directMap[task.kind];
  if (direct) return direct();
  if (task.kind === "review") {
    const chips = STATE.selectedId === task.id ? [...STATE.rejectChips] : [];
    return runInbox(task, "admin.arbitratePhotoReview", {
      reviewId: docId, approve: false, rejectPartTags: isRetakeOnly ? ["重拍照片"] : (chips.length ? chips : ["细节返工"]),
      rejectReason: isRetakeOnly ? "照片模糊或角度不全，请补拍清晰正面+侧面成品照" : (chips.length ? `工艺待修整：${chips.join("、")}` : "工艺细节需修整重钩"),
    }, isRetakeOnly ? "已退回仅重拍照片" : `已退回重钩（${chips.join("、") || "常规返工"}）`, `审照退回：${docId} (${isRetakeOnly ? "重拍" : "重钩"})`, isRetakeOnly ? "已退回仅重拍照片" : "已退回织女重钩");
  }
  if (task.kind === "funnel" && r.stage === "sample_inspect") {
    return runInbox(task, "admin.funnelSampleInspect", { userId: uid, trackingNo: String(r.sampleTrackingNo || "") || `SAMPLE_${Date.now()}`, passed: false },
      "实物终验不通过", `漏斗 3 终验不通过：${uid}`, "已登记实物终验不通过");
  }
  if (task.kind === "payout") {
    const bid = String(task.batchId || ""), res = await callAdmin("admin.redownloadBankPayoutCsv", { batchId: bid });
    downloadTextFile(`bank_payout_${res.batchId || bid}.csv`, res.csvContent || "");
    addLog(`重下打款 CSV：${bid}`); return showToast(`已下载批次 ${bid} 打款 CSV`);
  }
  if (task.kind === "ticket_alert") { STATE.csSelectedId = r._id || ""; return switchTab("cs"); }
  const idx = STATE.tasks.findIndex((t) => t.id === task.id);
  if (STATE.tasks.length > 1) { STATE.selectedId = STATE.tasks[(idx + 1) % STATE.tasks.length].id; syncUrlFromState(); renderAll(); }
  showToast("已跳过当前条目，留在待办队列");
}

async function handlePublishProduct(/** @type {boolean} */ alsoPushDoudian) {
  if (!String(STATE.prod.title || "").trim()) { STATE.prodNameError = "请先填写商品名称再上架"; renderAll(); $("inpProdTitle")?.focus(); return; }
  const { patternPayload, publishPayload } = buildUnifiedCatalogPayload();
  await callAdmin("admin.upsertPattern", patternPayload);
  const res = await callAdmin("admin.publishUnifiedCatalogItem", publishPayload), stock = res.initialSafeStock ?? 0;
  clearProductDraftLocally(); STATE.activeProdKey = res.style?._id || publishPayload.skuCode || "";
  addLog(`建品落库：${res.style?._id}（安全初始库存 ${stock} 件）`);
  if (!alsoPushDoudian) showToast(`云端图解/款式/小程序商品已发布（安全库存 ${stock} 件）`);
  else if (!STATE.wsOnline) showToast("云端与小程序已发布！本机助手离线，请启动 npm run workstation 或下载 .xlsx 上架抖店", 5000);
  else {
    await callWorkstation("/api/workstation/create-product", { spec: res.doudianDraftSpec }, { timeoutMs: 120_000 });
    addLog(`已触发本机助手克隆抖店：${res.style?._id}`);
    showToast(`三端落库完成并已提交本机助手克隆抖店（初始安全库存 ${stock} 件）`);
  }
  await loadCatalogStudio(); renderAll();
}

async function downloadWorkstationXlsx(/** @type {string} */ route, /** @type {unknown} */ body, /** @type {string} */ filename, /** @type {string} */ errLabel, /** @type {string} */ toastMsg, logMsg = "") {
  let res;
  try { res = await fetch(`${WORKSTATION_HTTP}${route}`, { method: "POST", headers: workstationHeaders({ "Content-Type": "application/json" }), body: JSON.stringify(body) }); }
  catch (err) { throw new Error(formatWorkstationError(err)); }
  if (!res.ok) throw new Error(`${errLabel} (HTTP ${res.status})`);
  downloadBlobFile(filename, await res.blob());
  if (logMsg) addLog(logMsg);
  if (toastMsg) showToast(toastMsg);
}

export async function handleDownloadProductXlsx() {
  const eco = calcProductEconomics();
  if (eco.outOfStockYarns.length) throw new Error(`断色硬拦截：当前 BOM 包含已断色毛线（${eco.outOfStockYarns.join("、")}），禁止导出官方 .xlsx`);
  if (eco.yarnPoolDeficit) throw new Error(`防亏空硬拦截：毛线池划入低于含损实耗线材费（¥${eco.materialCostWithWaste.toFixed(2)}），禁止导出官方 .xlsx`);
  const { publishPayload } = buildUnifiedCatalogPayload();
  const plan = await callAdmin("admin.liveSafeStockPlan", { horizonDays: STATE.safeStock.horizonDays || STATE.settings?.dispatch?.douyinHorizonDays || 5 });
  STATE.safeStock.plan = plan;
  const spec = buildProductXlsxSpec(publishPayload, plan);
  await downloadWorkstationXlsx("/api/workstation/xlsx/product", { spec }, `doudian_product_${publishPayload.skuCode}.xlsx`, "下载官方 .xlsx 失败",
    `已下载 ${publishPayload.skuCode} 抖店官方 .xlsx 建品表`,
    `已下载抖店建品官方 .xlsx：${publishPayload.skuCode}（安全库存 ${spec.skus[0]?.initialSafeStock ?? 0} 件）`);
}

const WS_AUTO_CFG_IDS = [
  "cfgWsPrimaryCarrier", "cfgWsFallbackCarrier", "cfgWsMaxFreightYuan",
  "cfgWsReconcileTime", "cfgWsMorningDispatchTime", "cfgWsDispatchTime",
];
const hasWsAutoConfigInputs = () => WS_AUTO_CFG_IDS.some((id) => Boolean($(id)));

export function readWsAutoConfigPatch() {
  const patch = /** @type {Partial<import("./adminTypes.d.ts").WorkstationConfig>} */ ({});
  if ($("cfgWsPrimaryCarrier")) {
    const primaryCarrier = val("cfgWsPrimaryCarrier");
    if (!primaryCarrier) throw new Error("「主选快递」不能为空");
    patch.primaryCarrier = primaryCarrier;
  }
  if ($("cfgWsFallbackCarrier")) {
    const fallbackCarrier = val("cfgWsFallbackCarrier");
    if (!fallbackCarrier) throw new Error("「兜底快递」不能为空");
    patch.fallbackCarrier = fallbackCarrier;
  }
  if ($("cfgWsMaxFreightYuan")) {
    patch.maxFreightFen = yuanToFenInt($("cfgWsMaxFreightYuan")?.value, "单包运费上限", { minFen: 50, maxFen: 20_000 });
  }
  if ($("cfgWsReconcileTime")) {
    const reconcileTimeCst = val("cfgWsReconcileTime");
    if (!HHMM_RE.test(reconcileTimeCst)) throw new Error("「每日自动对账时间」格式须为 HH:MM");
    patch.reconcileTimeCst = reconcileTimeCst;
  }
  if ($("cfgWsMorningDispatchTime")) {
    const morningDispatchTimeCst = val("cfgWsMorningDispatchTime");
    if (!HHMM_RE.test(morningDispatchTimeCst)) throw new Error("「上午发件钟点」格式须为 HH:MM");
    patch.morningDispatchTimeCst = morningDispatchTimeCst;
  }
  if ($("cfgWsDispatchTime")) {
    const dispatchTimeCst = val("cfgWsDispatchTime");
    if (!HHMM_RE.test(dispatchTimeCst)) throw new Error("「下午发件钟点」格式须为 HH:MM");
    patch.dispatchTimeCst = dispatchTimeCst;
  }
  if (patch.morningDispatchTimeCst && patch.dispatchTimeCst && parseHHMMMinutes(patch.dispatchTimeCst) <= parseHHMMMinutes(patch.morningDispatchTimeCst)) {
    throw new Error("下午发件钟点必须晚于上午发件钟点");
  }
  return patch;
}

async function handleSaveWsAutoSettings() {
  if (!STATE.wsOnline) throw new Error("本机电脑助手未连接，无法保存本机快递与钟点配置");
  const patch = readWsAutoConfigPatch();
  if (Object.keys(patch).length === 0) throw new Error("未检测到可保存的快递或钟点字段");
  await callWsSnap("/api/workstation/config", patch);
  addLog(`已更新本机快递与钟点：${patch.primaryCarrier || "-"}/${patch.fallbackCarrier || "-"} · 上限 ¥${fenToYuan(patch.maxFreightFen ?? 600)} · ${patch.reconcileTimeCst || ""}/${patch.morningDispatchTimeCst || ""}/${patch.dispatchTimeCst || ""}`);
  showToast("快递规则与自动钟点已保存");
  renderAll();
}

function handleSaveAllScheduleSettings() {
  const dispatchStart = val("cfgDispStart"), dispatchEnd = val("cfgDispEnd");
  if (!HHMM_RE.test(dispatchStart)) throw new Error("「每日派单开始」格式须为 HH:MM");
  if (!HHMM_RE.test(dispatchEnd)) throw new Error("「每日派单截止」格式须为 HH:MM");
  if (parseHHMMMinutes(dispatchEnd) <= parseHHMMMinutes(dispatchStart)) throw new Error("每日派单截止时间必须晚于开始时间");
  const pI = (/** @type {string} */ id, /** @type {string} */ l, /** @type {number} */ lo, /** @type {number} */ hi) => parseBoundedInt($(id)?.value, l, lo, hi);
  const pF = (/** @type {string} */ id, /** @type {string} */ l, /** @type {number} */ minFen, /** @type {number} */ maxFen) => yuanToFenInt($(id)?.value, l, { minFen, maxFen });
  const retAddr = val("cfgRetAddr");
  if ($("cfgRetAddr") && !retAddr) throw new Error("退货收件地址不能为空");
  const wsAutoPatch = STATE.wsOnline && hasWsAutoConfigInputs() ? readWsAutoConfigPatch() : null;
  return applySettingsPatch({
    dispatch: {
      dispatchStart, dispatchEnd, reviewSlaHours: pI("cfgRevSla", "审照超时升运营", 1, 24),
      miniappHorizonDays: pI("cfgHorMini", "小程序排队上限", 1, 30), douyinHorizonDays: pI("cfgHorDy", "抖店预售排队上限", 1, 30),
      cancelFreeHours: pI("cfgCancelFree", "无责退单窗", 1, 72), stallPingHours: pI("cfgStallPing", "队首询问小时", 6, 96),
      stallReclaimHours: pI("cfgStallReclaim", "超时收回小时", 1, 48), stockClearDays: pI("cfgClearDays", "余货提醒天数", 1, 90),
    },
    yarn: {
      skeinRedeemUnitFen: pF("cfgSkeinVal", "每团毛线折算", 50, 50_000), minShipSkeins: pI("cfgMinSkein", "起发团数", 1, 100),
      shippingFeeInProvFen: pF("cfgYarnIn", "省内运费", 0, 20_000), shippingFeeCrossProvFen: pF("cfgYarnOut", "跨省运费", 0, 20_000),
    },
    settlementPolicy: { douyinReturnAdvanceBp: pI("cfgRetAdv", "退货先付比例", 1, 100) * 100 },
    ...(retAddr ? { warehouse: { returnAddr: retAddr } } : {}),
  }, "已保存自动规则、退货地址与排产参数", "已保存", {
    reloadOnMiss: true,
    extra: async () => {
      if (wsAutoPatch && Object.keys(wsAutoPatch).length > 0 && STATE.wsOnline) {
        await callWsSnap("/api/workstation/config", wsAutoPatch);
      }
      await syncWsSettingsIfOnline();
    },
  });
}

function handleSaveEntitySettings() {
  const legalEntityId = $("cfgLegalEntity")?.value === "ltd" ? "ltd" : "sole_prop";
  const selfShipReimbFen = yuanToFenInt($("cfgSelfShip")?.value, "村镇自寄补贴", { minFen: 0, maxFen: 10_000 });
  const monthlyRevenueTaxAlertFen = yuanToFenInt($("cfgTaxWarn")?.value, "免税提醒阈值", { minFen: 100_000, maxFen: 100_000_000 });
  const taxBrakeFen = yuanToFenInt($("cfgTaxBrake")?.value, "免税刹车线", { minFen: 100_000, maxFen: 100_000_000 });
  const ceiling = STATE.settings?.entity?.solePropMonthlyCeilingFen ?? 10_000_000;
  if (monthlyRevenueTaxAlertFen >= taxBrakeFen) throw new Error("免税提醒阈值必须低于免税刹车线");
  if (legalEntityId !== "ltd" && taxBrakeFen > ceiling) throw new Error(`免税刹车线不得超过月免税上限 ¥${fenToYuan(ceiling, 0)}`);
  const allowOpenidRebind = Boolean($("cfgOpenidRebind")?.checked), returnAddr = val("cfgRetAddr", STATE.settings?.warehouse?.returnAddr || "");
  if ($("cfgRetAddr") && !returnAddr) throw new Error("退货与考级收样地址不能为空");
  return applySettingsPatch({
    finance: { legalEntityId, monthlyRevenueTaxAlertFen, taxBrakeFen },
    payment: { oldMchId: val("cfgOldMch"), newMchId: val("cfgNewMch"), selfShipReimbFen },
    authMigration: { allowOpenidRebind, allowUnionidRebind: allowOpenidRebind },
    ...(returnAddr ? { warehouse: { returnAddr } } : {}),
  }, `已更新主体配置 (${legalEntityId}) 与免税刹车线 ¥${fenToYuan(taxBrakeFen, 0)}`, "主体迁移、免税阈值与退货址已保存并即时同步顶栏", { reloadOnMiss: true, extra: refreshOverview });
}

export async function handleDispatchWave(/** @type {string} */ waveKind, /** @type {string | undefined} */ singleWeaverId = undefined, /** @type {string[] | undefined} */ explicitWeaverIds = undefined) {
  const rs = readyStats(), T = { timeoutMs: 120_000 };
  if (["sync_all", "sync", "reconcile", "readonly"].includes(waveKind)) {
    if (waveKind === "readonly") {
      const res = await callWorkstation("/api/workstation/sync-readonly", {}, T);
      addLog(`6 页只读巡检完成：品 ${res?.products?.length ?? 0} / 址 ${res?.addressBook?.normalAddressCount ?? 0}`); showToast("本机工作站 6 页只读巡检完成");
    } else if (waveKind === "reconcile") {
      await callWorkstation("/api/workstation/reconcile", {}, T); await refreshOverview();
      addLog("本机工作站包裹与运费对账完成"); showToast("包裹与运费对账完成");
    } else {
      const res = await callWorkstation("/api/workstation/sync-orders", { pullOnly: true }, T), o = res?.orders;
      if (waveKind === "sync_all") await callWorkstation("/api/workstation/reconcile", {}, T);
      await refreshOverview();
      addLog(`${waveKind === "sync_all" ? "一键同步完成" : "进单滤退同步完成"}：订单 ${o?.ordersCount ?? 0}，售后 ${o?.aftersalesCount ?? 0}`);
      showToast(`同步完成：订单 ${o?.ordersCount ?? 0} / 售后 ${o?.aftersalesCount ?? 0}${waveKind === "sync_all" ? "，包裹与运费已更新" : ""}`);
    }
    return renderAll();
  }
  const isUrgent = waveKind === "dispatch_urgent", isRetry = waveKind === "dispatch_blocked_retry";
  const retryIds = isRetry && Array.isArray(explicitWeaverIds) ? explicitWeaverIds.map((s) => String(s || "").trim()).filter(Boolean) : [];
  const urgentIds = isUrgent ? rs.urgentWeaverIds : [];
  if (isUrgent && !urgentIds.length) return showToast("当前没有临期加急待发织女，无需发件");
  if (isRetry && !retryIds.length) return showToast("没有需要重发的被拦织女");
  if (!STATE.wsOnline) {
    if (singleWeaverId) { STATE.offlineShipWeaverId = singleWeaverId; return openModal("offlineShipModal", renderOfflineShipModalBody); }
    STATE.showWeaverRows = true; renderAll(); return showToast("本机助手离线：已展开每位织女的手工复制发件三件套");
  }
  const wsMode = MODE_TO_WS[STATE.mode] || "confirm_once";
  const basePayload = { ...(singleWeaverId ? { singleWeaverId } : {}), ...(isUrgent ? { urgentOnly: true, weaverIds: urgentIds } : {}), ...(isRetry ? { weaverIds: retryIds } : {}), mode: wsMode };
  const targetWeavers = singleWeaverId ? 1 : isUrgent ? urgentIds.length : isRetry ? retryIds.length : rs.weavers;
  const dispatchT = { timeoutMs: computeDispatchWaveTimeoutMs(targetWeavers) };
  const runNow = async (humanConfirmed = false) => {
    const stopSeqAtStart = manualStopSeq;
    const payload = humanConfirmed ? { ...basePayload, humanConfirmed: true } : basePayload;
    const res = await callWorkstation("/api/workstation/dispatch", payload, dispatchT);
    await refreshOverview();
    if (manualStopSeq !== stopSeqAtStart) return safeRenderAll();
    const blk = Number(res?.blockedExceptions || 0), done = Number(res?.dispatchedWeavers || 0), wb = Number(res?.capturedWaybills || 0);
    const reason = res?.details?.find((/** @type {{ outcome?: string; reason?: string }} */ d) => d.outcome === "blocked")?.reason;
    const summary = blk > 0 ? `发件波次完成：成功 ${done} 人 / 拦截 ${blk} 项${reason ? `（${reason}）` : ""}` : `发件波次完成：成功 ${done} 人，回读运单 ${wb} 笔`;
    addLog(summary); showToast(summary, blk > 0 ? 6000 : 3600); safeRenderAll();
  };
  if (STATE.mode === "full") return runNow(false);
  openConfirmDialog({
    title: singleWeaverId ? "确认单发该织女待发包" : isUrgent ? `确认先发临期加急（${rs.urgentPkgs} 包）` : `确认一键发全部（${rs.totalPkgs} 包）`,
    desc: "将通过本机电脑助手逐位切换抖店发件人并预约上门取件。",
    details: [
      { k: "本次范围", v: singleWeaverId ? `织女 ${singleWeaverId}` : isUrgent ? `${urgentIds.length} 位临期织女 · ${rs.urgentPkgs} 包` : `${rs.weavers} 位织女 · ${rs.totalPkgs} 包` },
      { k: "执行档位", v: STATE.mode === "assist" ? "只填单，停在提交前" : "确认后逐位自动提交并回传运单" },
    ],
    okLabel: "立即启动波次", onConfirm: () => runAction(() => runNow(STATE.mode === "confirm"), "发件波次"),
  });
}

async function handleCsvFileSelection(/** @type {HTMLInputElement} */ inputEl) {
  const file = inputEl.files?.[0];
  if (!file) return;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const ok = (/** @type {{ errors: string[] }} */ p) => { if (p.errors.length) throw new Error(p.errors.slice(0, 2).join("；")); };
    /** @type {Record<string, () => Promise<string>>} */
    const handlers = {
      csvOrderFile: async () => {
        const p = mapDouyinOrderRows(await parseSpreadsheetBytes(bytes)); ok(p);
        STATE.csvOrderRows = p.rows; STATE.csvOrderFileName = file.name;
        return `已解析订单表 ${p.rows.length} 行`;
      },
      csvRefundFile: async () => {
        const p = mapDouyinRefundRows(await parseSpreadsheetBytes(bytes)); ok(p);
        const closed = (STATE.csvClosedRefundExternalIds = p.closedRefundExternalIds || []);
        STATE.csvClosedRefundEntries = p.closedRefundEntries || [];
        STATE.csvRefundRows = p.rows; STATE.csvRefundFileName = file.name; STATE.csvZeroRefund = false;
        return `已解析退单表 ${p.rows.length} 行${closed.length ? `，关闭撤回 ${closed.length} 单` : ""}`;
      },
      csvLogFile: async () => {
        const p = mapDouyinParcelCenterRows(await parseSpreadsheetBytes(bytes)); ok(p);
        STATE.csvLogRows = p.rows; STATE.csvLogFileName = file.name;
        return `已解析包裹中心 ${p.rows.length} 单（合并重复 ${p.mergedDuplicatesCount} 行）`;
      },
      csvBillFile: async () => { const p = mapDouyinShippingBillRows(await parseSpreadsheetBytes(bytes)); ok(p); STATE.csvBills = p.bills; STATE.csvBillFileName = file.name; return `已解析在线寄件账单 ${p.bills.length} 笔明细`; },
    };
    const runHandler = handlers[inputEl.id];
    if (runHandler) showToast(await runHandler());
    renderAll();
  } catch (err) {
    inputEl.value = "";
    throw err;
  }
}

export async function performAdminLogout() {
  STATE.authEpoch++; tabLoadSeq++;
  storageSet(JWT_SESSION_KEY, ""); storageSet(CLOUD_JWT_SESSION_KEY, "");
  storageSet(STAGING_JWT_SESSION_KEY, ""); storageSet(PROD_JWT_SESSION_KEY, "");
  resetSensitiveAdminState(); syncAdminUserFromToken(); closeDialog("authModal");
  showToast("已锁屏退出运营后台"); safeRenderAll();
}

async function previewCsvChunk(/** @type {import("@wxtz/shared").CloudActionInput<"admin.previewDouyinCsv">} */ payload, /** @type {string} */ fallbackMsg) {
  const res = await callAdmin("admin.previewDouyinCsv", payload);
  if (!res || res.valid === false) throw new Error(Array.isArray(res?.blockingErrors) && res.blockingErrors.length ? res.blockingErrors.slice(0, 3).join("；") : fallbackMsg);
  return res;
}

export async function commitCsvStep12() {
  const orderRows = Array.isArray(STATE.csvOrderRows) ? STATE.csvOrderRows : [];
  const closedEntries = Array.isArray(STATE.csvClosedRefundEntries) && STATE.csvClosedRefundEntries.length > 0
    ? STATE.csvClosedRefundEntries
    : (Array.isArray(STATE.csvClosedRefundExternalIds) ? STATE.csvClosedRefundExternalIds.map((externalOrderId) => /** @type {import("./douyinCsvParse.d.ts").DouyinClosedRefundEntry} */ ({ externalOrderId })) : []);
  const hasClosed = closedEntries.length > 0;
  if (!orderRows.length && !(Array.isArray(STATE.csvRefundRows) && STATE.csvRefundRows.length) && !hasClosed) {
    throw new Error("请先上传抖店订单表或退单表 CSV（或载入测试订单）");
  }
  const refundPayload = STATE.csvRefundRows !== undefined ? STATE.csvRefundRows : (hasClosed ? [] : undefined);
  const allRefunds = Array.isArray(refundPayload) ? refundPayload : [];
  const activeDirectIds = new Set(allRefunds.map((r) => String(r?.externalOrderId ?? "").trim()).filter(Boolean));
  const activeParentIds = new Set(allRefunds.map((r) => String(r?.parentExternalOrderId ?? "").trim()).filter(Boolean));
  const prunedClosedEntries = closedEntries.filter((e) => {
    const ext = String(e?.externalOrderId ?? "").trim();
    const par = String(e?.parentExternalOrderId ?? "").trim();
    return Boolean(ext) && !activeDirectIds.has(ext) && !activeParentIds.has(ext) && !(par && activeDirectIds.has(par));
  });
  const orderChunks = chunkOrdersByParent(orderRows), orderedRefunds = partitionRefundsForFirstChunk(orderChunks[0] ?? [], allRefunds, CSV_UPLOAD_CHUNK_SIZE);
  const refundChunks = chunkRows(orderedRefunds), closedEntryChunks = chunkRows(prunedClosedEntries);
  const firstPayload = {
    orderRows: orderChunks[0] ?? [], ...(refundPayload !== undefined ? { refundRows: refundChunks[0] ?? [] } : {}),
    confirmZeroRefundsToday: refundPayload !== undefined ? allRefunds.length === 0 : Boolean(STATE.csvZeroRefund),
  };
  const preview = await previewCsvChunk(firstPayload, "CSV 预检未通过，请核对文件后重试");
  let totalValid = Number(preview.validOrderCount ?? preview.newOrderCount ?? (orderChunks[0]?.length ?? 0));
  for (let i = 1; i < orderChunks.length; i++) {
    const r = await previewCsvChunk({ orderRows: orderChunks[i], refundRows: [], confirmZeroRefundsToday: true }, `第 ${i + 1} 批订单 CSV 预检未通过，请核对文件后重试`);
    totalValid += Number(r.validOrderCount ?? r.newOrderCount ?? orderChunks[i].length);
  }
  for (let j = 1; j < refundChunks.length; j++) await previewCsvChunk({ orderRows: [], refundRows: refundChunks[j], confirmZeroRefundsToday: true }, `第 ${j + 1} 批退单 CSV 预检未通过，请核对文件后重试`);
  const byExtId = indexRefundsByOrderKeys(orderedRefunds);
  const KEYS = /** @type {const} */ (["createdPackages", "mergedOrders", "cancelledPreMake", "cancelledInMake", "autoUnfrozenCount", "autoDispatchedCount"]);
  /** @type {Record<string, number>} */
  const committed = Object.fromEntries(KEYS.map((k) => [k, 0]));
  const isMultiChunk = orderChunks.length > 1 || refundChunks.length > 1;
  const closedPayloadOf = (/** @type {import("./douyinCsvParse.d.ts").DouyinClosedRefundEntry[]} */ c) => {
    const matched = [];
    const seen = new Set();
    for (const e of c) {
      for (const key of [e?.externalOrderId, e?.parentExternalOrderId]) {
        const k = String(key ?? "").trim();
        if (!k) continue;
        for (const rr of byExtId.get(k) || []) {
          const sig = `${rr?.externalOrderId || ""}|${rr?.parentExternalOrderId || ""}|${rr?.refundStatus || ""}`;
          if (!seen.has(sig)) { seen.add(sig); matched.push(rr); }
        }
      }
    }
    return {
      orderRows: [],
      refundRows: matched,
      closedRefundExternalIds: c.map((e) => e.externalOrderId),
      closedRefundEntries: c,
      confirmZeroRefundsToday: matched.length === 0,
    };
  };
  const commitPayloads = !isMultiChunk
    ? [
        {
          ...firstPayload,
          ...(closedEntryChunks[0]?.length
            ? {
                closedRefundExternalIds: closedEntryChunks[0].map((e) => e.externalOrderId),
                closedRefundEntries: closedEntryChunks[0],
              }
            : {}),
          autoDispatchNow: STATE.csvAutoDispatchNow, skipCoolingOff: Boolean(STATE.csvAutoDispatchNow),
        },
        ...closedEntryChunks.slice(1).map(closedPayloadOf),
      ]
    : [
        ...refundChunks.map((c) => ({ orderRows: [], refundRows: c, confirmZeroRefundsToday: false })),
        ...orderChunks.map((c, idx) => {
          const matchedRefunds = buildMatchingRefundSubset(c, byExtId, 5000);
          const isLastOrderChunk = idx === orderChunks.length - 1;
          return {
            orderRows: c,
            ...(refundPayload !== undefined || matchedRefunds.length > 0 ? { refundRows: matchedRefunds } : {}),
            confirmZeroRefundsToday: matchedRefunds.length === 0 ? (refundPayload !== undefined ? true : Boolean(STATE.csvZeroRefund)) : false,
            autoDispatchNow: Boolean(STATE.csvAutoDispatchNow) && isLastOrderChunk, skipCoolingOff: Boolean(STATE.csvAutoDispatchNow),
          };
        }),
        ...closedEntryChunks.map(closedPayloadOf),
      ];
  let firstRes = /** @type {Record<string, unknown> | null} */ (null);
  for (const pl of commitPayloads) {
    const res = await callAdmin("admin.commitDouyinCsv", pl);
    if (!firstRes && res) { firstRes = res; Object.assign(committed, res); for (const k of KEYS) setDictEntry(committed, k, Number(res[k] ?? 0)); }
    else if (res) for (const k of KEYS) setDictEntry(committed, k, committed[k] + Number(res[k] ?? 0));
  }
  const extra = `${committed.autoUnfrozenCount ? ` · 解冻撤回 ${committed.autoUnfrozenCount} 笔` : ""}${committed.autoDispatchedCount ? ` · 即时派单 ${committed.autoDispatchedCount} 包` : ""}`;
  STATE.csvStep12Summary = `预检通过 ${totalValid} 行 · 正式建包 ${committed.createdPackages} 个 · 同买家合单 ${committed.mergedOrders} 笔 · 拦退 ${committed.cancelledPreMake} 笔${extra}`;
  addLog(`离线 CSV 导入：建包 ${committed.createdPackages} / 合单 ${committed.mergedOrders}`);
  showToast(STATE.csvStep12Summary); await refreshOverview(); safeRenderAll();
  return { preview: { ...preview, validOrderCount: totalValid }, committed };
}

/** @template R @template {Record<string, unknown>} T @template {object} Res @param {readonly R[] | undefined} list @param {string} emptyErr @param {(chunk: R[]) => Promise<Res>} sendChunk @param {T} total @param {readonly (keyof T & keyof Res & string)[]} sumKeys @param {readonly (keyof T & keyof Res & string)[]} arrKeys @param {"csvStep3Summary" | "csvStep4Summary"} summaryKey @param {(t: T) => string} makeSummary @param {(t: T) => string} makeLog @param {(rows: readonly R[]) => R[][]} [chunker] */
async function runChunkedStep(list, emptyErr, sendChunk, total, sumKeys, arrKeys, summaryKey, makeSummary, makeLog, chunker = /** @type {(rows: readonly R[]) => R[][]} */ (chunkRows)) {
  if (!Array.isArray(list) || !list.length) throw new Error(emptyErr);
  for (const chunk of chunker(list)) {
    const resMap = new Map(Object.entries((await sendChunk(chunk)) || {}));
    const dict = /** @type {Record<string, unknown>} */ (total);
    for (const k of sumKeys) setDictEntry(dict, k, Number(dict[k] ?? 0) + Number(resMap.get(k) ?? 0));
    for (const k of arrKeys) { const arr = dict[k], inc = resMap.get(k); if (Array.isArray(arr) && Array.isArray(inc)) arr.push(...inc); }
  }
  const summary = makeSummary(total);
  setDictEntry(STATE, summaryKey, summary);
  addLog(makeLog(total)); showToast(summary); await refreshOverview(); safeRenderAll();
  return total;
}
export const commitCsvStep3 = () => runChunkedStep(
  STATE.csvLogRows, "请先上传包裹中心导出表 (.xlsx / .csv)", (rows) => callAdmin("admin.importDouyinLogistics", { rows }),
  { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0, mergedDuplicatesCount: 0, notFoundIds: [] },
  ["pickupScheduledUpdated", "shippedUpdated", "signedUpdated", "mergedDuplicatesCount"], ["notFoundIds"], "csvStep3Summary",
  (t) => `待揽收 ${t.pickupScheduledUpdated} 单 · 实揽发货 ${t.shippedUpdated} 单 · 签收 ${t.signedUpdated} 单`,
  (t) => `包裹中心回导：实揽 ${t.shippedUpdated} / 签收 ${t.signedUpdated}`,
);
export const commitCsvStep4 = () => runChunkedStep(
  STATE.csvBills, "请先上传在线寄件运费账单 (.xlsx / .csv)", (bills) => callAdmin("admin.reconcileDouyinShippingBills", { bills }),
  { updatedCount: 0, skippedReversalCount: 0, notFoundTrackingNos: [], casConflictTrackingNos: [] },
  ["updatedCount", "skippedReversalCount"], ["notFoundTrackingNos", "casConflictTrackingNos"], "csvStep4Summary",
  (t) => `对账回填运费 ${t.updatedCount} 单 · 未命中 ${t.notFoundTrackingNos.length} 单${t.casConflictTrackingNos.length ? ` · 并发冲突未入账 ${t.casConflictTrackingNos.length} 单（请重试）` : ""}${t.skippedReversalCount ? ` · 延迟冲正跳过 ${t.skippedReversalCount} 单` : ""}`,
  (t) => `运费账单对账：更新 ${t.updatedCount} 单${t.casConflictTrackingNos.length ? ` / 冲突 ${t.casConflictTrackingNos.length} 单` : ""}`,
  chunkBillsByTrackingNo,
);

async function finishAuthedSession(/** @type {string} */ logMsg, /** @type {string} */ toastMsg, /** @type {{ skipWsSync?: boolean; skipAutoSelfCheck?: boolean }} */ opts = {}) {
  STATE.autoSelfCheckTriggered = true;
  await refreshLoopbackWorkstationToken(true);
  if (!opts.skipWsSync) await syncCredentialsToWorkstation();
  await loadTabData(STATE.tab);
  if (STATE.tab !== "settings" && !STATE.settings) await loadSettings();
  addLog(logMsg); showToast(toastMsg); renderAll();
  if (!opts.skipAutoSelfCheck && STATE.wsOnline) void triggerSelfCheck("light", false);
  else if (!STATE.wsOnline) STATE.autoSelfCheckTriggered = false;
}

function buildProdRecoveredBannerText(/** @type {{ purged?: { clearedExceptionsCount?: number; resetDailySlots?: boolean }; heartbeatOk?: boolean; selfCheck?: { summaryText?: string } } | null | undefined} */ res) {
  const cleared = Number(res?.purged?.clearedExceptionsCount || 0);
  const resetSlots = Boolean(res?.purged?.resetDailySlots);
  const parts = [
    cleared > 0 ? `已清扫 ${cleared} 条测试残留报错` : "",
    resetSlots ? "已重置今日对账停跑锁" : "",
    res?.heartbeatOk ? "正式云端心跳已恢复" : "",
    res?.selfCheck?.summaryText ? `自检：${res.selfCheck.summaryText}` : "",
  ].filter(Boolean);
  return `已切回线上正式云端并开启生产防劫持锁${parts.length ? `（${parts.join(" · ")}）` : ""}`;
}

async function probeLoopbackWorkstationStatus(timeoutMs = 1800, { markOnline = true } = {}) {
  if (!isLoopbackOriginPage()) return null;
  if (!STATE.workstationToken && (STATE.localDevAdminToken || isAdminAuthed())) {
    await refreshLoopbackWorkstationToken(true);
  }
  try {
    const snap = await callWorkstation("/api/workstation/status", undefined, { timeoutMs });
    if (snap && typeof snap === "object" && "running" in snap && snap.config && typeof snap.config === "object") {
      if (markOnline) STATE.wsOnline = true;
      STATE.wsSnapshot = snap;
      if (snap.lastSelfCheck) STATE.selfCheckReport = snap.lastSelfCheck;
      if (snap.config.autopilotMode === "assist_fill") STATE.mode = "assist";
      else if (snap.config.autopilotMode === "full_auto") STATE.mode = "full";
      else if (snap.config.autopilotMode === "confirm_once") STATE.mode = "confirm";
      return snap;
    }
  } catch (err) { console.warn("[admin] probeLoopbackWorkstationStatus failed:", errMsg(err)); }
  return null;
}

async function ensureLoopbackWorkstationOnline() {
  if (STATE.wsOnline) return true;
  if (!isLoopbackOriginPage()) return false;
  if (!STATE.localDevAdminToken) {
    try {
      const r = await fetch("/__dev/bootstrap");
      const i = r.ok ? await r.json() : null;
      if (i?.apiUrl) STATE.localDevApiUrl = i.apiUrl;
      if (i?.adminToken) STATE.localDevAdminToken = i.adminToken;
      if (typeof i?.prodApiUrl === "string" && isValidHttpUrl(i.prodApiUrl)) STATE.prodApiUrl = i.prodApiUrl;
    } catch (err) { console.warn("[admin] ensureLoopbackWorkstationOnline bootstrap failed:", errMsg(err)); }
  }
  if (await probeLoopbackWorkstationStatus(2000, { markOnline: true })) {
    connectWorkstationWs(handleWorkstationWsUpdate);
    return true;
  }
  const bearer = String(STATE.localDevAdminToken || STATE.adminToken || "").trim();
  try {
    const res = await fetch("/__dev/restart-workstation", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      body: "{}",
    });
    const json = await res.json().catch((err) => { console.warn("[admin] restart json parse failed:", errMsg(err)); return {}; });
    if (!res.ok || !json?.ok) return false;
  } catch (err) {
    console.warn("[admin] restart-workstation failed:", errMsg(err));
    return false;
  }
  await refreshLoopbackWorkstationToken(true);
  connectWorkstationWs(handleWorkstationWsUpdate, { forceReconnect: true });
  return Boolean(await probeLoopbackWorkstationStatus(5000, { markOnline: true }));
}

async function trySilentProdHydrateFromWorkstation({ runSelfCheck = false, ensureAutopilot = false, ignoreStoredJwt = false, snapOverride = /** @type {import("./adminTypes.d.ts").WorkstationSnapshot | null} */ (null) } = {}) {
  if (!isLoopbackOriginPage() || !STATE.prodApiUrl) return false;
  const snap = snapOverride || (STATE.wsOnline ? STATE.wsSnapshot : null);
  if (!snap) return false;
  const ps = snap.prodSwitchStatus;
  const hasProdCreds = Boolean(
    ps?.hasProdDeviceRefreshToken
    || ps?.hasProdToken
    || (snap.cloudEnvStage === "prod" && snap.config?.hasCloudToken),
  );
  if (!hasProdCreds) return false;
  try {
    if (ignoreStoredJwt) storageSet(PROD_JWT_SESSION_KEY, "");
    const storedProdJwt = ignoreStoredJwt ? "" : getStoredStageJwt("prod");
    const res = await callWorkstation("/api/workstation/switch-env", {
      target: "prod",
      cloudEndpointUrl: STATE.prodApiUrl,
      ...(storedProdJwt ? { cloudAdminToken: storedProdJwt } : {}),
      lockProdEndpoint: true,
      runSelfCheck,
      ...(ensureAutopilot ? { ensureAutopilot: true } : {}),
    }, { timeoutMs: 20_000 });
    const nextUrl = res?.cloudEndpointUrl || STATE.prodApiUrl;
    const nextTok = res?.cloudAdminToken || storedProdJwt || "";
    if (!isValidHttpUrl(nextUrl) || !nextTok) return false;
    STATE.authEpoch++; tabLoadSeq++;
    resetSensitiveAdminState();
    STATE.endpointUrl = nextUrl;
    STATE.adminToken = nextTok;
    storageSet(PROD_JWT_SESSION_KEY, nextTok);
    storageSet(ENDPOINT_SESSION_KEY, nextUrl);
    storageSet(JWT_SESSION_KEY, nextTok);
    localStorageSet(DB_MODE_STORAGE_KEY, "prod");
    syncAdminUserFromToken();
    if (res?.snapshot && typeof res.snapshot === "object") STATE.wsSnapshot = res.snapshot;
    if (res?.selfCheck) STATE.selfCheckReport = res.selfCheck;
    return isAdminAuthed();
  } catch (err) {
    console.warn("[admin] trySilentProdHydrateFromWorkstation failed:", errMsg(err));
    return false;
  }
}

/** @returns {Promise<void>} */
export async function handleOneClickSwitchToProd() {
  if (!STATE.prodApiUrl) {
    return showToast("正式云环境尚未配置（在 .env.prod.local 填入 WXTZ_PROD_API_URL 后启用）", 4500);
  }
  if (!STATE.wsOnline && isLoopbackOriginPage()) {
    STATE.envSwitching = true;
    STATE.envPopoverOpen = false;
    STATE.envSwitchStepText = "正在自动唤醒本机电脑助手…";
    renderAll();
    await ensureLoopbackWorkstationOnline();
    STATE.envSwitching = false;
    STATE.envSwitchStepText = "";
  }
  if (!STATE.wsOnline) {
    STATE.envPopoverOpen = false;
    if (isLoopbackOriginPage()) return handleSwitchDbMode("prod");
    renderAll();
    openModal("authModal", renderAuthModalBody);
    setTimeout(() => $("inpAuthPasscode")?.focus(), 40);
    return showToast("本机电脑助手未连接，请先在环境面板配对或直接登录正式后台");
  }
  await runAction(async () => {
    STATE.envSwitching = true;
    STATE.envPopoverOpen = false;
    STATE.envRecoveredBannerText = "";
    STATE.envSwitchStepText = "正在校验 30 天设备凭证、清理测试残留并执行自检…";
    renderAll();
    try {
      const storedProdJwt = getStoredStageJwt("prod");
      const res = await callWorkstation("/api/workstation/switch-env", {
        target: "prod",
        cloudEndpointUrl: STATE.prodApiUrl,
        ...(storedProdJwt ? { cloudAdminToken: storedProdJwt } : {}),
        lockProdEndpoint: true,
        ensureAutopilot: true,
        runSelfCheck: true,
      }, { timeoutMs: 45_000 });
      const nextUrl = res?.cloudEndpointUrl || STATE.prodApiUrl;
      const nextTok = res?.cloudAdminToken || storedProdJwt || (getActiveDbMode() === "prod" ? STATE.adminToken : "");
      STATE.envSwitching = false;
      STATE.envSwitchStepText = "";
      STATE.pendingProdSwitchAfterLogin = false;
      STATE.authInlineError = "";
      STATE.authEpoch++; tabLoadSeq++;
      resetSensitiveAdminState();
      STATE.endpointUrl = nextUrl;
      STATE.adminToken = nextTok;
      storageSet(PROD_JWT_SESSION_KEY, nextTok);
      storageSet(ENDPOINT_SESSION_KEY, nextUrl);
      storageSet(JWT_SESSION_KEY, nextTok);
      localStorageSet(DB_MODE_STORAGE_KEY, "prod");
      syncAdminUserFromToken();
      if (res?.snapshot && typeof res.snapshot === "object") STATE.wsSnapshot = res.snapshot;
      if (res?.selfCheck) STATE.selfCheckReport = res.selfCheck;
      STATE.envRecoveredBannerText = buildProdRecoveredBannerText(res);
      await finishAuthedSession(
        "已一键切回线上正式云端并开启生产防劫持锁",
        "已切回线上正式云端 · 生产防劫持锁已开启",
        { skipWsSync: true, skipAutoSelfCheck: Boolean(res?.selfCheck) },
      );
    } catch (err) {
      STATE.envSwitching = false;
      STATE.envSwitchStepText = "";
      if (err && typeof err === "object" && "code" in err && err.code === "PROD_AUTH_REQUIRED") {
        STATE.authEpoch++; tabLoadSeq++;
        resetSensitiveAdminState();
        storageSet(PROD_JWT_SESSION_KEY, "");
        STATE.endpointUrl = STATE.prodApiUrl;
        STATE.adminToken = "";
        storageSet(ENDPOINT_SESSION_KEY, STATE.prodApiUrl);
        storageSet(JWT_SESSION_KEY, "");
        syncAdminUserFromToken();
        STATE.pendingProdSwitchAfterLogin = true;
        STATE.authInlineError = "";
        renderAll();
        openModal("authModal", renderAuthModalBody);
        setTimeout(() => $("inpAuthPasscode")?.focus(), 40);
        showToast("正式凭证尚未授权或已过期，请输入运营口令完成切回", 4500);
        return;
      }
      renderAll();
      throw err;
    }
  }, "切回正式云端");
}

/** @returns {Promise<void>} */
async function handleSwitchDbMode(/** @type {string} */ targetMode) {
  STATE.envPopoverOpen = false;
  const nextMode = targetMode === "cloud" ? "staging" : targetMode;
  if (nextMode !== "local" && nextMode !== "staging" && nextMode !== "prod") return;
  if (nextMode === "prod" && !STATE.prodApiUrl) {
    return showToast("正式云环境尚未配置（在 .env.prod.local 填入 WXTZ_PROD_API_URL 后启用）", 4500);
  }
  if (!STATE.wsOnline && isLoopbackOriginPage() && (nextMode === "prod" || nextMode === "local")) {
    await ensureLoopbackWorkstationOnline();
  }
  if (nextMode === "prod" && STATE.wsOnline) {
    return handleOneClickSwitchToProd();
  }
  if (!isLoopbackOriginPage()) return;
  const curMode = getActiveDbMode();
  const dual = computeDualEnvState();
  const nextMeta = DB_MODE_META[nextMode] || DB_MODE_META.local;
  const splitNeedsResync = (nextMode === "local" && (dual.kind === "split_web_local_ws_prod" || dual.kind === "split_ws_on_local"))
    || (nextMode === "prod" && dual.wsOnline && dual.wsStage !== "prod");
  if (nextMode === curMode && isAdminAuthed() && !splitNeedsResync) {
    renderAll();
    return showToast(`当前已在「${nextMeta.shortLabel}」`);
  }
  await runAction(async () => {
    if (nextMode === "local" && (!STATE.localDevApiUrl || !STATE.localDevAdminToken)) {
      const r = await fetch("/__dev/bootstrap"), i = r.ok ? await r.json() : null;
      if (i?.apiUrl) STATE.localDevApiUrl = i.apiUrl;
      if (i?.adminToken) STATE.localDevAdminToken = i.adminToken;
      if (typeof i?.stagingApiUrl === "string" && isValidHttpUrl(i.stagingApiUrl)) { STATE.stagingApiUrl = i.stagingApiUrl; STATE.cloudApiUrl = i.stagingApiUrl; }
      if (typeof i?.prodApiUrl === "string" && isValidHttpUrl(i.prodApiUrl)) STATE.prodApiUrl = i.prodApiUrl;
    }
    const nextUrl = nextMode === "prod"
      ? STATE.prodApiUrl
      : nextMode === "staging"
        ? (STATE.stagingApiUrl || DEFAULT_STAGING_API_URL)
        : (STATE.localDevApiUrl || `${location.origin}/wxtz-api`);
    const nextTok = getStoredStageJwt(nextMode) || "";
    let switchedWsViaEndpoint = false;
    let nextWsSnapshot = null;
    if (nextMode === "local" && STATE.wsOnline) {
      const swRes = await callWorkstation("/api/workstation/switch-env", {
        target: "local",
        cloudEndpointUrl: nextUrl,
        ...(nextTok ? { cloudAdminToken: nextTok } : {}),
      });
      if (swRes?.snapshot && typeof swRes.snapshot === "object") nextWsSnapshot = swRes.snapshot;
      switchedWsViaEndpoint = true;
    }
    if (curMode === "staging" && STATE.adminToken) storageSet(STAGING_JWT_SESSION_KEY, STATE.adminToken);
    if (curMode === "prod" && STATE.adminToken) storageSet(PROD_JWT_SESSION_KEY, STATE.adminToken);
    STATE.authEpoch++; tabLoadSeq++;
    Object.assign(STATE, { selfCheckReport: null, selfCheckError: "", autoSelfCheckTriggered: false, envRecoveredBannerText: "" });
    localStorageSet(DB_MODE_STORAGE_KEY, nextMode);
    resetSensitiveAdminState(); STATE.endpointUrl = nextUrl; STATE.adminToken = nextTok;
    if (nextWsSnapshot) STATE.wsSnapshot = nextWsSnapshot;
    storageSet(ENDPOINT_SESSION_KEY, nextUrl); storageSet(JWT_SESSION_KEY, nextTok); syncAdminUserFromToken();
    if (isAdminAuthed()) {
      return finishAuthedSession(
        `已切换至「${nextMeta.label}」`,
        nextMode === "local" ? "已切换至「本机测试」（不影响真实店铺）" : `已切换至「${nextMeta.shortLabel}」`,
        { skipWsSync: switchedWsViaEndpoint },
      );
    }
    await refreshLoopbackWorkstationToken(true); renderAll(); openModal("authModal", renderAuthModalBody);
    setTimeout(() => $("inpAuthPasscode")?.focus(), 40); showToast(`请输入运营口令登录「${nextMeta.shortLabel}」`);
  }, "切换数据库");
}

function handleWsAction(/** @type {string} */ wsAction, /** @type {HTMLElement} */ btn) {
  if ((wsAction === "toggle-auto" || wsAction === "resume-risk-pause") && !STATE.wsOnline) return showToast("本机电脑助手未连接");
  if (wsAction === "toggle-auto") {
    const on = STATE.wsSnapshot?.config?.autopilotEnabled === false, msg = on ? "已恢复自动处理" : "已暂停自动处理";
    return wsCfgPatch("切换自动运行", { autopilotEnabled: on }, msg, msg, true);
  }
  /** @type {Record<string, [string, () => Promise<void>]>} */
  const acts = {
    "resume-risk-pause": ["检测并恢复自动运行", async () => {
      const isCloud = STATE.wsSnapshot?.riskPaused?.source === "cloud";
      if (isCloud && STATE.adminToken) await syncCredentialsToWorkstation(true).catch(warnCatch("syncCredentials"));
      const res = await callWsSnap("/api/workstation/risk-pause/probe", { humanConfirmed: true }, { timeoutMs: 60_000 });
      if (res?.recovered) {
        addLog(isCloud ? "后台登录已恢复，自动运行已恢复" : "抖店验证已通过，自动运行已恢复");
        showToast("已确认通过，自动运行已恢复");
      } else {
        const msg = res?.reason === "cloud_auth_expired"
          ? "运营后台登录凭证仍已过期，请在总控台重新登录管理员口令"
          : (res?.reason || "抖店页面仍待验证，请在抖店浏览器完成后重试");
        showToast(msg, 4500);
      }
      renderWorkstationRailOnly();
    }],
    "trigger-export": ["触发抖店导表", async () => {
      const raw = String(btn.getAttribute("data-report-kind") || "orders").trim();
      const reportKind = ["orders", "aftersales", "parcels", "shipping_bills"].includes(raw) ? raw : "orders";
      const res = await callWorkstation("/api/workstation/export/trigger", { reportKind }, { timeoutMs: 120_000 }), st = res?.status || "queued";
      const msg = st === "needs_human_verify" ? `触发导表需要人工验证：${res?.reason || res?.verifyType || "请前往抖店导出中心"}`
        : st === "cooldown" ? `抖店导出冷却中：${res?.reason || "请稍后再试"}`
          : `已触发抖店导表（${reportKind} · ${st}${res?.fileName ? ` · ${res.fileName}` : ""}）`;
      addLog(msg); showToast(msg, st === "needs_human_verify" ? 6000 : 3600); renderWorkstationRailOnly();
    }],
    "scan-hotfolder": ["扫描热文件夹", async () => {
      const res = await callWorkstation("/api/workstation/csv-hotfolder/scan", {}, { timeoutMs: 120_000 });
      const ing = Array.isArray(res?.ingestedFiles) ? res.ingestedFiles.length : 0, def = Array.isArray(res?.deferredUnpairedOrders) ? res.deferredUnpairedOrders.length : 0;
      const msg = `热文件夹扫描完成：入库 ${ing} 份（订单 ${res?.committedOrders ?? 0} / 售后 ${res?.committedRefunds ?? 0} / 物流 ${res?.committedLogistics ?? 0} / 运费 ${res?.committedBills ?? 0}）${def ? ` · 暂缓未配对订单表 ${def} 份` : ""}`;
      addLog(msg); showToast(msg, 4500); await refreshOverview(); safeRenderAll();
    }],
  };
  const act = acts[wsAction];
  if (act) return runAction(act[1], act[0]);
}
const CLOSE_DIALOGS = /** @type {Record<string, string>} */ ({
  btnCloseLb: "lightbox", btnLbBack: "lightbox", btnCloseCool: "coolingModal", btnCloseAuth: "authModal",
  btnCloseSafeStock: "safeStockModal", btnSsCancel: "safeStockModal", btnCloseOffShip: "offlineShipModal",
  btnOffShipCancel: "offlineShipModal", btnCloseSettle: "settlementModal", btnSettleCancel: "settlementModal",
  btnCloseRevModal: "reviewerModal", btnRevCancel: "reviewerModal", btnCloseVidPick: "videoPickerModal",
  btnVidPickDone: "videoPickerModal", btnCloseSelfCheck: "selfCheckModal", btnCloseSpotlight: "spotlightModal",
  btnCloseYarnModal: "yarnModal", btnClosePhonePreview: "phonePreviewModal", btnCloseWeaverDrawer: "weaverDrawerModal",
  btnCloseBagQrModal: "bagStickerQrModal",
});
const confirmVoidBatch = (/** @type {string} */ batchId) => openConfirmDialog({
  title: `作废未打款工资批次 ${batchId}`, desc: "作废后该批次所有织女金额将原路退回待结余额，不会写入已打款复式账本。", okLabel: "确认作废", danger: true,
  onConfirm: () => runAdminAction("作废批次", "admin.voidSettlementBatch", { batchId, reason: "运营后台作废未汇出批次" }, `批次 ${batchId} 已作废`, { close: "settlementModal", log: `已作废工资批次：${batchId}` }),
});
function reconnectWsWithToast() {
  const res = connectWorkstationWs(handleWorkstationWsUpdate);
  if (STATE.wsOnline) showToast("本机电脑助手当前在线");
  else if (res?.reason === "mixed_content") showToast("当前浏览器在 HTTPS 下拦截了本地 ws://127.0.0.1:3881，请使用本机统一入口 http://127.0.0.1:3880", 5000);
  else showToast("正在尝试连接本机电脑助手…");
}
const shiftLightbox = (/** @type {number} */ dir) => { const t = findTaskById(STATE.lbTaskId); if (t?.photos?.length) { STATE.lbPhotoIdx = (STATE.lbPhotoIdx + dir + t.photos.length) % t.photos.length; renderLightboxContent(); } };
const closeConfirm = () => { pendingConfirmAction = null; closeDialog("confirmModal"); };
const MODAL_BY_ID = /** @type {Record<string, [string, () => void]>} */ ({
  btnOpenYarnModal: ["yarnModal", renderYarnModalBody], btnOpenPhonePreview: ["phonePreviewModal", renderPhonePreviewModalBody],
  btnOpenAuth: ["authModal", renderAuthModalBody], btnOpenAuthInline: ["authModal", renderAuthModalBody],
});
const MODAL_BY_ATTR = /** @type {Record<string, [string, () => void]>} */ ({ "data-open-cooling": ["coolingModal", renderCoolingModalBody], "data-open-safestock": ["safeStockModal", renderSafeStockModalBody] });
const TOGGLE_STATE_ID = /** @type {Record<string, "showAllLowBagQueue" | "showLegalEditor">} */ ({ btnToggleLowBagQueue: "showAllLowBagQueue", btnToggleLegalEditor: "showLegalEditor" });
async function syncCloudAlertWebhook(/** @type {import("@wxtz/shared").CloudActionInput<"admin.setAlertWebhook">} */ patch) {
  if (!isAdminAuthed()) return null;
  const view = await callAdmin("admin.setAlertWebhook", patch);
  if (view && typeof view === "object" && "source" in view) {
    STATE.settings = { ...(STATE.settings || {}), alertWebhook: view };
  } else {
    await loadSettings().catch(warnCatch("reloadSettings"));
  }
  return view;
}

const RUN_ID_ACTIONS = /** @type {Record<string, [string, () => unknown]>} */ ({
  btnRefreshHealth: ["系统体检", async () => { await loadSystemHealth(); renderAll(); showToast(`健康巡检已刷新（${STATE.health?.status || "ok"}）`); }],
  btnSaveAlertWebhook: ["保存手机推送", async () => {
    const inp = $("inpWsAlertWebhook"), url = String(inp?.value ?? "").trim();
    if (!url) return showToast("请输入 https:// 机器人地址");
    if (!STATE.wsOnline && !isAdminAuthed()) return showToast("请先登录管理员或连接本机电脑助手");
    if (STATE.wsOnline) await callWsSnap("/api/workstation/config", { alertWebhookUrl: url, alertWebhookEnabled: true });
    if (isAdminAuthed()) await syncCloudAlertWebhook({ url, enabled: true });
    if (inp) inp.value = "";
    const scope = STATE.wsOnline && isAdminAuthed() ? "本机 + 云端" : STATE.wsOnline ? "本机" : "云端";
    addLog(`已保存并同步手机推送机器人地址（${scope}）`); safeRenderAll(); showToast(`已保存手机推送地址（${scope}）`);
  }],
  btnClearAlertWebhook: ["清空手机推送", async () => {
    if (!STATE.wsOnline && !isAdminAuthed()) return showToast("请先登录管理员或连接本机电脑助手");
    if (STATE.wsOnline) await callWsSnap("/api/workstation/config", { alertWebhookUrl: "" });
    if (isAdminAuthed()) await syncCloudAlertWebhook({ url: "" });
    const scope = STATE.wsOnline && isAdminAuthed() ? "本机 + 云端" : STATE.wsOnline ? "本机" : "云端";
    addLog(`已清空手机推送机器人地址（${scope}）`); safeRenderAll(); showToast(`已清空手机推送地址（${scope}）`);
  }],
  btnTestAlertWebhook: ["发送测试提醒", async () => {
    const url = String($("inpWsAlertWebhook")?.value ?? "").trim();
    const res = await callWorkstation("/api/workstation/alert/test", url ? { webhookUrl: url } : {});
    const provider = res?.provider || "webhook";
    if (res?.sent === false || res?.ok === false || res?.delivered === false || res?.skipped === true) {
      const detail = res?.error || res?.skippedReason || res?.reason || res?.message || "发送未成功";
      addLog(`测试提醒发送失败（${provider}）：${detail}`);
      return showToast(`测试提醒失败（${provider}）：${detail}`, 5000);
    }
    const msg = `已发送测试提醒（${provider}）`;
    addLog(msg); showToast(msg);
  }],
  btnSaveWsAutoCfg: ["保存快递与钟点", handleSaveWsAutoSettings],
  btnPruneOtherDevices: ["清理多余设备", async () => {
    const keepDeviceId = STATE.wsOnline ? String(STATE.wsSnapshot?.config?.deviceId || "").trim() : "";
    const res = await callAdmin("admin.revokeDeviceSession", { revokeAll: true, ...(keepDeviceId ? { keepDeviceId } : {}) });
    const count = Number(res?.revokedCount || 0);
    if (count > 0 && STATE.issuedDeviceBanner && STATE.issuedDeviceBanner.deviceId !== keepDeviceId) STATE.issuedDeviceBanner = null;
    await loadSettings();
    safeRenderAll();
    const msg = count > 0
      ? `已清理 ${count} 台多余授权设备${keepDeviceId ? "（已保留当前本机工作站）" : ""}`
      : "当前没有多余的授权设备";
    addLog(msg); showToast(msg);
  }],
  btnProdPubMini: ["发布云端与小程序", () => handlePublishProduct(false)], btnProdPubAll: ["发布三端并克隆抖店", () => handlePublishProduct(true)],
  btnProdDownloadXlsx: ["下载建品 .xlsx", () => handleDownloadProductXlsx()],
  btnSaveAllCfg: ["保存排产参数", handleSaveAllScheduleSettings], btnSaveEntityCfg: ["保存主体配置", handleSaveEntitySettings],
});
const STATE_ATTR_RENDER = /** @type {Record<string, (v: string) => void>} */ ({
  "data-inbox-filter": (v) => { STATE.inboxFilter = v || "all"; }, "data-as-filter": (v) => { STATE.aftersaleFilter = v || "all"; },
  "data-cs-f": (v) => { STATE.csFilter = v; }, "data-cs-mode": (v) => { STATE.csViewMode = v === "aftersales" ? "aftersales" : "tickets"; },
  "data-cs-pick": (v) => { STATE.csSelectedId = v; STATE.csDraft = ""; }, "data-load-prod": (v) => loadStyleIntoStudio(v),
  "data-toggle-weavers": () => { STATE.showWeaverRows = !STATE.showWeaverRows; },
  "data-prod-part": (v) => { STATE.prod.activePartIdx = Number(v || 0); STATE.prod.curPreviewRound = 0; if ($("phonePreviewModal")?.open) renderPhonePreviewModalBody(); },
  "data-people-page": (v) => { const n = Number(v || 1); if (Number.isFinite(n) && n >= 1) STATE.peoplePage = Math.floor(n); },
});
const runFullSelfCheck = () => { openModal("selfCheckModal", renderSelfCheckModalBody); return triggerSelfCheck("full", true); };
const safeStockPayload = () => {
  const horizonDays = parseBoundedInt($("inpSsHorizon")?.value, "制作窗口天数", 1, 30);
  const sasaPct = parseBoundedInt($("inpSsWeight")?.value, "主款占比", 0, 100);
  const activeStyles = (STATE.studioAssets?.styles || [])
    .filter((s) => !s?.status || s.status === "active")
    .map((s) => String(s._id || s.skuCode || "").trim())
    .filter(Boolean);
  const otherStyles = activeStyles.filter((code) => code !== "TZ-SASA-01");
  /** @type {Record<string, number>} */
  const shareWeights = { "TZ-SASA-01": sasaPct };
  const restPct = Math.max(0, 100 - sasaPct);
  if (otherStyles.length > 0) {
    const each = Math.floor(restPct / otherStyles.length);
    let rem = restPct - each * otherStyles.length;
    for (const code of otherStyles) {
      setDictEntry(shareWeights, code, each + (rem > 0 ? 1 : 0));
      if (rem > 0) rem--;
    }
  } else {
    setDictEntry(shareWeights, "TZ-PAPA-01", restPct);
  }
  return { horizonDays, sasaPct, payload: { horizonDays, shareWeights } };
};
/** @template {CsvAdminAction} A @param {string} label @param {A} action @param {import("@wxtz/shared").CloudActionInput<A>} payload @param {(res: import("@wxtz/shared").CloudActionOutput<A>) => string} fileFn @param {string | ((res: import("@wxtz/shared").CloudActionOutput<A>) => string)} msg @param {AdminActionOpts<import("@wxtz/shared").CloudActionOutput<A>>} [opts] */
const downloadCsvAdmin = (label, action, payload, fileFn, msg, opts = {}) =>
  runAdminAction(label, action, payload, msg, {
    ...opts,
    after: (r) => { const f = fileFn(r); if (f && (opts.requireContent ? r.csvContent : true)) downloadTextFile(f, String(r.csvContent || "")); opts.after?.(r); },
  });
const grantWorkstation30d = () => runAction(async () => {
  if (!STATE.wsOnline) throw new Error("请先连接本机电脑助手再授权");
  const d = await callAdmin("admin.issueDeviceSession", { deviceLabel: "本机自动值守工作站", deviceType: "win11_helper", replaceExisting: true });
  await callWorkstation("/api/workstation/config", { cloudEndpointUrl: STATE.endpointUrl, cloudAdminToken: d.token || STATE.adminToken, deviceId: d.deviceId, deviceRefreshToken: d.refreshToken });
  await loadSettings().catch(warnCatch("grantWorkstation30d.loadSettings"));
  addLog(`已为本机工作站签发 30 天无人值守凭证（${d.deviceId}）`); showToast("已授权本机 30 天无人值守，关掉网页也不会掉线", 4500);
  renderAll(); if ($("selfCheckModal")?.open) renderSelfCheckModalBody();
}, "授权 30 天值守");
const restartLocalDaemon = () => isLoopbackOriginPage() && runAction(async () => {
  const bearer = String(STATE.localDevAdminToken || STATE.adminToken || "").trim();
  const res = await fetch("/__dev/restart-workstation", { method: "POST", headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }, body: "{}" });
  const json = await res.json().catch((err) => { console.warn("[admin] restart json parse failed:", errMsg(err)); return {}; });
  if (!res.ok || !json.ok) throw new Error(json.message || "重启本机助手失败");
  showToast("本机助手已重启，正在重新连接…"); await refreshLoopbackWorkstationToken(true); STATE.autoSelfCheckTriggered = true;
  connectWorkstationWs(handleWorkstationWsUpdate, { forceReconnect: true });
  setTimeout(() => { if (STATE.wsOnline) void triggerSelfCheck("light", true); }, 1500);
}, "重启本机助手");
const CLICK_BY_ID = /** @type {Record<string, (btn?: HTMLElement) => unknown>} */ ({
  toastUndo: undoLastAction, toastCloseBtn: hideToast, btnCloseCfm: closeConfirm, btnCfmCancel: closeConfirm,
  btnCfmOk: async () => { const fn = pendingConfirmAction; closeConfirm(); if (typeof fn === "function") await fn(); },
  btnOpenSpotlight: openSpotlight, btnReconnectHelper: reconnectWsWithToast, btnModalReconnectWs: reconnectWsWithToast, btnDevReconnectWs: reconnectWsWithToast,
  btnWsStopNow: async () => {
    try {
      manualStopSeq++;
      await callWsSnap("/api/workstation/stop", {});
      addLog("已停止当前任务，并暂停自动运行");
      showToast("已停止当前任务，并暂停了自动运行。需要时点「恢复自动」。", 5000);
      renderWorkstationRailOnly();
    } catch (err) { handleActionError(err, "停止任务"); }
  },
  btnAdminLogout: performAdminLogout, btnRunFullSelfCheck: runFullSelfCheck, btnSelfCheckRerunFull: runFullSelfCheck,
  btnPrevRoleToggle: () => { STATE.previewRole = STATE.previewRole === "weaver" ? "buyer" : "weaver"; renderPhonePreviewModalBody(); },
  btnHelperStatus: () => { if (!STATE.wsOnline) connectWorkstationWs(handleWorkstationWsUpdate); openModal("selfCheckModal", renderSelfCheckModalBody); },
  btnGrantWorkstation30d: grantWorkstation30d, btnDevGrantWorkstation30d: grantWorkstation30d,
  btnRestartLocalDaemon: restartLocalDaemon, btnDevRestartLocalDaemon: restartLocalDaemon,
  btnAuthGoSettings: () => { closeDialog("authModal"); return switchTab("settings"); },
  btnAdminLoginSubmit: () => runAction(async () => {
    const ep = val("inpAuthEndpoint", STATE.endpointUrl || ""), passcode = val("inpAuthPasscode");
    if (!isValidHttpUrl(ep)) {
      STATE.authInlineError = "请输入合法的 http(s) 后台网关地址";
      renderAuthModalBody();
      $("inpAuthEndpoint")?.focus();
      return;
    }
    if (passcode.length < 8) {
      STATE.authInlineError = passcode ? "运营口令至少需要 8 位字符，请核对后重试" : "请输入运营口令（至少 8 位）";
      renderAuthModalBody();
      $("inpAuthPasscode")?.focus();
      return;
    }
    STATE.authInlineError = "";
    STATE.endpointUrl = ep; storageSet(ENDPOINT_SESSION_KEY, ep);
    const activeMode = getActiveDbMode(), chkEl = $("chkAuthPersist30d");
    const shouldSwitchWsProd = STATE.wsOnline && (STATE.pendingProdSwitchAfterLogin || activeMode === "prod");
    const persistDevice = Boolean(chkEl ? chkEl.checked : shouldSwitchWsProd);
    const shouldWriteWsSession = Boolean(persistDevice && shouldSwitchWsProd);
    let data;
    try {
      data = await callAdmin("admin.login", { passcode, deviceLabel: shouldWriteWsSession ? "workstation-host" : "admin-web", persistDevice, replaceExisting: shouldWriteWsSession }, { skipAuth: true });
    } catch (err) {
      STATE.authInlineError = errMsg(err);
      renderAuthModalBody();
      $("inpAuthPasscode")?.focus();
      showToast(`登录失败：${STATE.authInlineError}`, 4500);
      return;
    }
    STATE.authEpoch++; tabLoadSeq++; resetSensitiveAdminState();
    const tok = String(data.token || "");
    STATE.adminToken = tok; storageSet(JWT_SESSION_KEY, tok);
    if (activeMode === "staging") {
      storageSet(STAGING_JWT_SESSION_KEY, tok);
      if (isLoopbackOriginPage()) localStorageSet(DB_MODE_STORAGE_KEY, "staging");
    } else if (activeMode === "prod") {
      storageSet(PROD_JWT_SESSION_KEY, tok);
      if (isLoopbackOriginPage()) localStorageSet(DB_MODE_STORAGE_KEY, "prod");
    } else if (isLoopbackOriginPage()) {
      localStorageSet(DB_MODE_STORAGE_KEY, "local");
    }
    const modeLabel = (DB_MODE_META[activeMode] || DB_MODE_META.local).shortLabel;
    STATE.pendingProdSwitchAfterLogin = false;
    syncAdminUserFromToken(); closeDialog("authModal");
    if (shouldSwitchWsProd) {
      STATE.envSwitching = true;
      STATE.envSwitchStepText = "正在写入正式凭证、开启生产防劫持锁并执行自检…";
      renderAll();
      try {
        const swRes = await callWorkstation("/api/workstation/switch-env", {
          target: "prod",
          cloudEndpointUrl: STATE.endpointUrl,
          cloudAdminToken: tok,
          ...(data.deviceId ? { deviceId: data.deviceId } : {}),
          ...(data.refreshToken ? { deviceRefreshToken: data.refreshToken } : {}),
          lockProdEndpoint: true,
          runSelfCheck: true,
        }, { timeoutMs: 45_000 });
        if (swRes?.snapshot && typeof swRes.snapshot === "object") STATE.wsSnapshot = swRes.snapshot;
        if (swRes?.selfCheck) STATE.selfCheckReport = swRes.selfCheck;
        STATE.envRecoveredBannerText = buildProdRecoveredBannerText(swRes);
        STATE.envSwitching = false;
        STATE.envSwitchStepText = "";
        await finishAuthedSession(
          `运营口令登录并切回正式云端成功（${STATE.adminUser}）`,
          `欢迎回来，${STATE.adminUser} · 已切回正式云端`,
          { skipWsSync: true, skipAutoSelfCheck: Boolean(swRes?.selfCheck) },
        );
        return;
      } catch (swErr) {
        STATE.envSwitching = false; STATE.envSwitchStepText = "";
        addLog(`登录后同步切回助手失败：${errMsg(swErr)}`);
        if (shouldWriteWsSession && data.deviceId && data.refreshToken) await syncCredentialsToWorkstation({ force: true, deviceId: data.deviceId, deviceRefreshToken: data.refreshToken });
        showToast(`网页已登录，但切回助手失败：${errMsg(swErr)}`, 5000);
      }
    }
    await finishAuthedSession(`运营口令登录成功（${STATE.adminUser} · ${modeLabel}）`, `欢迎回来，${STATE.adminUser}`);
  }, "登录"),
  btnSsCalc: () => runAction(async () => {
    const { horizonDays, sasaPct, payload } = safeStockPayload();
    STATE.safeStock.horizonDays = horizonDays; STATE.safeStock.sasaWeightPct = sasaPct;
    const plan = await callAdmin("admin.liveSafeStockPlan", payload);
    STATE.safeStock.plan = plan;
    STATE.safeStock.pushedSummary = Object.entries(plan || {}).map(([k, v]) => `${k.replace("TZ-", "")}:${v.totalSafeQty}`).join(" ") || "已演算";
    renderSafeStockModalBody(); renderAll(); showToast("云端安全库存演算完成");
  }, "安全库存演算"),
  btnSsPush: () => runAction(async () => {
    const { horizonDays, payload } = safeStockPayload();
    await callWorkstation("/api/workstation/sync-stock", payload);
    addLog(`已通过助手推送安全库存至抖店（H=${horizonDays}天）`); showToast("安全库存已通过本机助手同步至抖店"); closeDialog("safeStockModal");
  }, "推送库存"),
  btnSsXlsx: () => runAction(async () => {
    if (!STATE.studioAssets?.styles?.length) await loadCatalogStudio();
    const { horizonDays, sasaPct, payload } = safeStockPayload();
    STATE.safeStock.horizonDays = horizonDays; STATE.safeStock.sasaWeightPct = sasaPct;
    const plan = await callAdmin("admin.liveSafeStockPlan", payload);
    STATE.safeStock.plan = plan;
    const targets = buildStockXlsxTargets(plan);
    await downloadWorkstationXlsx("/api/workstation/xlsx/stock", { targets }, `doudian_safe_stock_${Date.now()}.xlsx`, "下载库存表失败", "已下载抖店安全库存官方 .xlsx");
  }, "下载库存表"),
  btnLbToggleRef: () => { STATE.lbCompareRef = !STATE.lbCompareRef; renderLightboxContent(); },
  btnLbPrev: () => shiftLightbox(-1), btnLbNext: () => shiftLightbox(1),
  btnLbApprove: () => { const t = findTaskById(STATE.lbTaskId); if (t && !t.done) { closeDialog("lightbox"); return runAction(() => executeInboxPrimary(t), "审照放行"); } },
  btnCsSend: () => {
    const ticketId = STATE.csSelectedId, reply = val("csInputBox", STATE.csDraft);
    if (!ticketId || !reply) return handleActionError(new Error(ticketId ? "请输入回复内容" : "请先选择一条工单"), "工单结案");
    return runAdminAction("工单结案", "admin.resolveTicket", { ticketId, reply, nextStatus: "resolved" }, "回复已提交并结案", {
      log: `客服回复并结案工单：${ticketId}`, reload: () => { STATE.csDraft = ""; return Promise.all([loadTickets(), refreshOverview()]); },
    });
  },
  btnCsLookupOrder: () => runAction(async () => {
    const externalOrderId = val("inpCsLookupOrder", STATE.csLookupQuery);
    STATE.csLookupQuery = externalOrderId;
    if (!externalOrderId) throw new Error("请输入抖店订单号");
    STATE.csLookupCard = await callAdmin("admin.lookupOrderFulfillmentCard", { externalOrderId }); renderAll();
  }, "订单透视"),
  btnProdClone: () => {
    const s = String(Date.now());
    STATE.activeProdKey = ""; STATE.prod = JSON.parse(JSON.stringify(STATE.prod));
    Object.assign(STATE.prod, {
      skuCode: `${String(STATE.prod.skuCode || "TZ-NEW").replace(/-\d+$/, "")}-${s.slice(-3)}`,
      patternId: `pat_clone_${s.slice(-4)}`, title: `${String(STATE.prod.title || "新款手工挂件").slice(0, 22)}新款`,
    });
    STATE.prodNameError = ""; commitProd("已复制当前款为新草稿");
  },
  btnRevSave: () => {
    const displayName = val("inpRevName"), username = val("inpRevAcc"), password = val("inpRevPwd"), boundUserId = val("selRevBound");
    if (!displayName || !username) return handleActionError(new Error("请填写审核员姓名与登录账号"), "保存审核员");
    return runAdminAction("保存审核员", "admin.upsertReviewer", { username, displayName, ...(password ? { password } : {}), boundUserId }, `审核员 ${displayName} 已保存`,
      { close: "reviewerModal", log: `保存专职审核员：${username}`, reload: loadWeaversAndReviewers });
  },
  btnExportYarnCsv: () => {
    const weekKey = val("yarnWeekKey", STATE.yarnWeekKey);
    if (!weekKey) return handleActionError(new Error("请填写周次（如 2026W48）"), "导出毛线表");
    STATE.yarnWeekKey = weekKey;
    return downloadCsvAdmin("导出毛线表", "admin.exportSupplierYarnCsv", { weekKey }, (r) => `supplier_yarn_${r.exportBatchId || weekKey}.csv`,
      (r) => `已导出 ${weekKey} 供应商毛线发货表（${r.exportedClaimCount ?? 0} 笔）`,
      { refresh: false, log: (r) => `导出毛线发货 CSV：${weekKey}（${r.exportedClaimCount ?? 0} 笔）` });
  },
  btnRedownloadYarnCsv: () => {
    const exportBatchId = val("yarnWeekKey", STATE.yarnWeekKey);
    return downloadCsvAdmin("重下毛线表", "admin.redownloadSupplierYarnCsv", { exportBatchId }, (r) => `supplier_yarn_${r.exportBatchId || exportBatchId}.csv`,
      `已重下批次 ${exportBatchId} 毛线表`, { refresh: false, log: false });
  },
  btnExportBankPayout: () => downloadCsvAdmin("生成打款表", "admin.exportBankPayoutCsv", {}, (r) => `bank_payout_${r.batchId}.csv`,
    (r) => `已生成批次 ${r.batchId}（${r.payeeCount} 人 · ¥${fenToYuan(r.totalAmountFen || 0)}）`,
    { log: (r) => `生成 14 天工资打款表：${r.batchId}（¥${fenToYuan(r.totalAmountFen || 0)}）` }),
  btnSettleVoid: () => STATE.activeSettleBatchId && confirmVoidBatch(STATE.activeSettleBatchId),
  btnSettleConfirm: () => {
    const batchId = STATE.activeSettleBatchId, failedWeaverIds = [...STATE.settleFailedMap.keys()];
    return batchId && runAdminAction("工资核销", "admin.confirmBankPayoutPaid", { batchId, ...(failedWeaverIds.length ? { failedWeaverIds } : {}) },
      (r) => `已核销落复式账本：成功 ${r.paidPayees} 人，退票 ${r.failedPayees} 人`,
      { close: "settlementModal", log: (r) => `工资核销落账：${batchId}（成功 ${r.paidPayees} 人 / 退票 ${r.failedPayees} 人）` });
  },
  btnIssueDevice: () => runAction(async () => {
    const deviceType = "win11_helper";
    const deviceLabel = val("inpDevName") || "Win11 电脑助手";
    STATE.newDeviceType = deviceType; STATE.newDeviceName = "";
    const data = await callAdmin("admin.issueDeviceSession", { deviceLabel, deviceType, replaceExisting: true }), pairingCode = encodePairingCode(STATE.endpointUrl, data);
    STATE.issuedDeviceBanner = { deviceId: data.deviceId, pairingCode, label: deviceLabel };
    await loadSettings(); addLog(`签发 30 天免密设备凭证：${deviceLabel} (${data.deviceId})`); showToast("已签发 30 天免密配对码"); renderAll();
  }, "签发配对码"),
  btnSaveWorkstationToken: () => {
    const tok = val("inpWorkstationToken");
    STATE.workstationToken = tok; localStorageSet(WS_TOKEN_STORAGE_KEY, tok);
    addLog(tok ? "已更新本机工作站访问令牌" : "已清空本机工作站访问令牌");
    showToast(tok ? "已保存工作站访问令牌，正在重连助手…" : "已清空工作站访问令牌");
    connectWorkstationWs(handleWorkstationWsUpdate, { forceReconnect: true });
  },
  btnDismissIssuedBanner: () => { STATE.issuedDeviceBanner = null; renderAll(); },
  btnViewUnusedBagStickers: () => {
    const weaverId = val("selBagWeaver", STATE.bagBindWeaver);
    if (!weaverId) return handleActionError(new Error("请先选择织女"), "查看未用袋码");
    return runAction(async () => {
      const res = await callAdmin("admin.listWeaverUnusedBagStickers", { weaverId, limit: 50 });
      STATE.bagStickerModal = {
        ...res,
        selectedCode: Array.isArray(res?.items) && res.items[0]?.code ? res.items[0].code : "",
      };
      openModal("bagStickerQrModal", renderBagStickerQrModalBody);
    }, "查看未用袋码");
  },
  btnGenBagStickers: () => {
    const weaverId = val("selBagWeaver", STATE.bagBindWeaver);
    if (!weaverId) return handleActionError(new Error("请先选择织女"), "生成袋码");
    let qty;
    try { qty = parseBoundedInt($("selBagQty")?.value ?? STATE.bagBindQty, "袋码数量", 1, 500); }
    catch (err) { return handleActionError(err, "生成袋码"); }
    return downloadCsvAdmin("生成袋码", "admin.generateBagStickers", { weaverId, qty }, (r) => `bag_stickers_${r.batchId}.csv`,
      (r) => `已生成并下载 ${r.createdCount} 枚专属袋码 CSV`,
      { log: (r) => `生成织女专属袋码：${r.weaverNo || weaverId} × ${r.createdCount} 枚`, reload: loadSettings });
  },
  btnSaveLegalCfg: () => {
    const contractVersion = val("cfgLegalVersion"), contractTitle = val("cfgLegalTitle");
    if (!contractVersion || !contractTitle) return handleActionError(new Error("请填写协议版本号与标题"), "保存协议");
    return saveSettingsPatch("保存协议", {
      legal: { contractVersion, contractTitle, contractSummary: val("cfgLegalSummary"), contractBody: String($("cfgLegalBody")?.value ?? "") },
    }, `更新法务协议版本：${contractVersion}`, `法务协议版本 ${contractVersion} 已保存`, { extra: () => { STATE.showLegalEditor = false; } });
  },
});
/** @template {import("@wxtz/shared").AdminCloudAction} A @param {string} label @param {A} action @param {import("@wxtz/shared").CloudActionInput<A>} payload @param {string} log @param {string} toast @param {boolean} [alsoOv] @param {(() => unknown) | undefined} [extraAfter] */
const runWeaverAct = (label, action, payload, log, toast, alsoOv = false, extraAfter = undefined) => runAdminAction(label, action, payload, toast, {
  log, reload: alsoOv ? () => Promise.all([loadWeaversAndReviewers(), refreshOverview()]) : loadWeaversAndReviewers,
  after: () => { refreshDrawerIfOpen(); extraAfter?.(); },
});
const handleCourierClaim = (/** @type {string} */ refundId, /** @type {boolean} */ isBad) => runAction(async () => {
  const rawYuan = $(`inpClaim_${refundId}`)?.value, claimRefNo = val(`inpClaimRef_${refundId}`);
  await callAdmin("admin.recordCourierClaimRecovery", buildCourierClaimPayload({ refundId, isBad, rawYuan, claimRefNo }));
  addLog(`快递丢件理赔核销：${refundId} (${isBad ? "坏账" : `¥${rawYuan} · 单号 ${claimRefNo}`})`);
  showToast(isBad ? "已登记快递理赔坏账核销" : "快递赔付到账核销完成"); await refreshOverview(); renderAll();
}, "理赔核销");
const syncWsSettingsIfOnline = () => (STATE.wsOnline ? callWorkstation("/api/workstation/sync-settings", {}).catch(warnCatch("syncWsSettings")) : null);
const updateDoudianCool = (/** @type {string} */ field, /** @type {number} */ mins, /** @type {string} */ label) =>
  saveSettingsPatch(`保存${label}`, { doudian: { [field]: mins } }, `调整${label}：${mins} 分钟`, `${label}已保存为 ${mins} 分钟`, { extra: syncWsSettingsIfOnline });
async function dispatchSingleFromExceptionCard(/** @type {{ excId: string; payload: Record<string, unknown>; toastMsg: string }} */ { excId, payload, toastMsg }) {
  const timeoutMs = payload?.singleWeaverId ? 120_000 : computeDispatchWaveTimeoutMs(readyStats().weavers);
  const res = await callWorkstation("/api/workstation/dispatch", payload, { timeoutMs });
  const dispatched = Number(res?.dispatchedWeavers || 0);
  const blocked = Number(res?.blockedExceptions || 0);
  if (dispatched > 0 && blocked === 0) {
    if (excId) {
      await callWsSnap("/api/workstation/resolve-exception", { id: excId }).catch(warnCatch("resolveException"));
      if (Array.isArray(STATE.wsSnapshot?.exceptions)) {
        STATE.wsSnapshot.exceptions = STATE.wsSnapshot.exceptions.filter((e) => e.id !== excId);
      }
    }
    await refreshOverview();
    safeRenderAll();
    showToast(toastMsg);
    return;
  }
  await callWsSnap("/api/workstation/status").catch(warnCatch("wsStatus"));
  const details = Array.isArray(res?.details) ? /** @type {Array<{ outcome?: string; reason?: string; weaverId?: string; suggestedFreightFen?: number }>} */ (res.details) : [];
  const detail = details.find((d) => d?.outcome === "blocked") || details.find((d) => d?.reason) || details[0] || null;
  if (excId && detail && Array.isArray(STATE.wsSnapshot?.exceptions)) {
    const targetExc = STATE.wsSnapshot.exceptions.find((e) => e.id === excId);
    if (targetExc && (!detail.weaverId || !targetExc.weaverId || detail.weaverId === targetExc.weaverId)) {
      if (detail.reason) targetExc.detail = detail.reason;
      if (Number.isFinite(Number(detail.suggestedFreightFen)) && Number(detail.suggestedFreightFen) > 0) {
        targetExc.suggestedFreightFen = Number(detail.suggestedFreightFen);
      }
    }
  }
  await refreshOverview();
  safeRenderAll();
  const reason = detail?.reason || (blocked > 0 ? `仍有 ${blocked} 项拦截未放行，已保留异常卡片` : "未能发出包裹，已保留异常卡片，请核对最新状态");
  addLog(`放行发件未完成：${reason}`);
  showToast(`未能发出：${reason}`, 5000);
}
const runRecruitCfg = (/** @type {string} */ label, /** @type {Partial<import("./adminTypes.d.ts").RecruitAdminState>} */ patch, /** @type {string} */ log, /** @type {string} */ toast) => runAdminAction(label, "admin.setConfig", {
  key: "recruitPolicy", value: { passPercentile: STATE.recruitState.passPercentile, regionGates: STATE.recruitState.regionGates, quizBank: STATE.recruitState.quizBank, ...patch },
}, toast, { refresh: false, log, after: () => { Object.assign(STATE.recruitState, patch); } });
/** @template {import("@wxtz/shared").AdminCloudAction} A @param {string} attr @param {string} label @param {A} action @param {(packageId: string) => import("@wxtz/shared").CloudActionInput<A>} makePayload @param {string} toastPre @param {string} logPre @returns {[string, (id: string) => Promise<void>]} */
const pkgDirect = (attr, label, action, makePayload, toastPre, logPre) => [
  attr, (id) => runAdminAction(label, action, makePayload(id), `${attr === "data-confirm-signed" ? `包裹 ${id} ` : ""}${toastPre}${attr === "data-confirm-signed" ? "" : ` ${id}`}`, { log: `${logPre}：${id}` }),
];
const PKG_DIRECT_ATTRS = Object.fromEntries([
  pkgDirect("data-as-station-inbox", "在途改退平台站点", "admin.resolveInTransitReturn", (packageId) => ({ packageId, outcome: "return_to_station" }), "已改退平台站点并预付50%工价", "在途改退平台站点(50%预付)"),
  pkgDirect("data-as-release", "解除售后冻结", "admin.releaseAftersaleHold", (packageId) => ({ packageId }), "已解除售后冻结", "解除售后冻结"),
  pkgDirect("data-as-confirm-refund", "确认待审退单", "admin.confirmPendingAftersaleRefund", (packageId) => ({ packageId }), "已确认退单并止损", "确认待审退单"),
  pkgDirect("data-as-return-station", "登记退货到站", "admin.recordDouyinReturnAtStation", (packageId) => ({ packageId }), "已登记到站并预付 50% 工价", "登记退货到站"),
  pkgDirect("data-as-loss", "快递丢件立项", "admin.recordPackageLogisticsLoss", (packageId) => ({ packageId, reason: "运营售后看板确认快递丢件立项" }), "已立项快递丢件赔付", "快递丢件立项"),
  pkgDirect("data-confirm-signed", "确认签收", "admin.confirmPackageSigned", (packageId) => ({ packageId }), "已确认签收，7 天后解冻入账", "手动确认签收"),
]);
const CLICK_BY_ATTR = /** @type {Record<string, (v: string, btn: HTMLElement) => unknown>} */ ({
  ...PKG_DIRECT_ATTRS,
  "data-spot-lookup": lookupSpotlightOrder,
  "data-open-weaver-drawer": async (v) => {
    if (!(STATE.weavers || []).some((x) => x.userId === v)) await runAction(loadWeaversAndReviewers, "加载织女");
    openDrawer(v);
  },
  "data-say": (v) => showToast(v),
  "data-switch-db": handleSwitchDbMode, "data-tab": switchTab, "data-ws-action": handleWsAction,
  "data-toggle-env-popover": () => { STATE.envPopoverOpen = !STATE.envPopoverOpen; renderAll(); },
  "data-one-click-prod": () => handleOneClickSwitchToProd(),
  "data-dismiss-env-recovered": () => { STATE.envRecoveredBannerText = ""; renderAll(); },
  "data-save-pair-ws-token": () => {
    const tok = val("inpPairWsToken");
    STATE.workstationToken = tok; localStorageSet(WS_TOKEN_STORAGE_KEY, tok);
    addLog(tok ? "已通过环境面板保存本机工作站令牌" : "已清空本机工作站令牌");
    showToast(tok ? "已保存配对令牌，正在连接本机助手…" : "已清空工作站令牌");
    connectWorkstationWs(handleWorkstationWsUpdate, { forceReconnect: true });
    renderAll();
  },
  "data-toggle-manual-menu": () => { STATE.manualMenuOpen = !STATE.manualMenuOpen; renderWorkstationRailOnly(); },
  "data-open-ticket": (v) => { STATE.csSelectedId = v; STATE.csViewMode = "tickets"; return switchTab("cs"); },
  "data-open-aftersales": () => { STATE.csViewMode = "aftersales"; return switchTab("cs"); },
  "data-cs-quick": (v) => { STATE.csDraft = v; const box = $("csInputBox"); if (box) { box.value = v; box.focus(); } },
  "data-prev-round": (v) => { STATE.prod.curPreviewRound = Number(v || 0); patchProductDerivedUI(); },
  "data-next-round": () => { const pt = getActivePart(); if (pt.rounds.length) { STATE.prod.curPreviewRound = (STATE.prod.curPreviewRound + 1) % pt.rounds.length; patchProductDerivedUI(); } },
  "data-open-reviewer": (id) => { STATE.editingReviewerId = id === "new" ? null : id; openModal("reviewerModal", renderReviewerModalBody); },
  "data-open-settle": (bid) => { STATE.activeSettleBatchId = bid; STATE.settleFailedMap.clear(); openModal("settlementModal", renderSettlementModalBody); },
  "data-void-batch": (bid) => bid && confirmVoidBatch(bid),
  "data-open-vid-pick": (v) => { STATE.vidPickTarget = { partIdx: STATE.prod.activePartIdx, roundIdx: Number(v || 0) }; openModal("videoPickerModal", renderVideoPickerModalBody); },
  "data-spot-nav": (v) => { const [t, s] = v.split(":"); closeDialog("spotlightModal"); if (s) STATE.settingsSection = s; if (t) return switchTab(t); },
  "data-spot-task": (v) => { closeDialog("spotlightModal"); STATE.inboxFilter = "all"; if (v) STATE.selectedId = v; return switchTab("inbox"); },
  "data-spot-weaver": async (v) => { closeDialog("spotlightModal"); if (!STATE.weavers?.length) await runAction(loadWeaversAndReviewers, "加载织女"); openDrawer(v); },
  "data-copy-inline": async (v, btn) => {
    if (!await copyTextSafe(v)) return showToast("复制失败，请手动选中复制");
    const orig = btn.dataset.origLabel || btn.textContent || "复制";
    btn.dataset.origLabel = orig; btn.textContent = "✓ 已复制";
    setTimeout(() => { if (typeof document !== "undefined" && document.contains(btn)) btn.textContent = orig; }, 1200);
  },
  "data-settings-sec": async (v) => {
    STATE.settingsSection = v || "auto"; STATE.tab = "settings"; syncUrlFromState(); renderAll();
    if (isAdminAuthed()) await runAction(async () => { await loadTabData("settings"); renderAll(); }, "加载设置");
    else if (STATE.settingsSection === "device" && STATE.wsOnline) { await loadWorkstationRiskIncidents(); renderAll(); }
  },
  "data-refresh-risk-incidents": async () => {
    if (!STATE.wsOnline) return showToast("连接本地电脑助手后可查看历史验证记录");
    const p = loadWorkstationRiskIncidents(); renderAll(); await p; renderAll();
  },
  "data-copy-risk-incident": async (v) => {
    const inc = (STATE.wsRiskIncidents || []).find((x) => x.incidentId === v);
    showToast(!inc ? "未找到该条风控诊断记录，请先刷新" : await copyTextSafe(JSON.stringify(inc, null, 2)) ? "已复制风控诊断记录，可直接发给技术排查" : "复制失败，请手动选中复制");
  },
  "data-ws-bool": (k, btn) => {
    if (!k) return;
    const nextVal = btn.getAttribute("aria-checked") !== "true";
    if (k === "alertWebhookEnabled") {
      if (!STATE.wsOnline && !isAdminAuthed()) return showToast("请先登录管理员或连接本机电脑助手");
      return runAction(async () => {
        if (STATE.wsOnline) await callWsSnap("/api/workstation/config", { alertWebhookEnabled: nextVal });
        if (isAdminAuthed()) await syncCloudAlertWebhook({ enabled: nextVal });
        showToast(nextVal ? "已开启" : "已关闭", 2200);
        renderAll();
      }, "保存手机推送开关");
    }
    if (!STATE.wsOnline) return showToast("本机电脑助手未连接，无法修改自动开关");
    const toastMsg = k === "prodEndpointLocked"
      ? (nextVal ? "已开启生产防劫持锁：本地测试页不会静默改写助手" : "已关闭生产防劫持锁（仅建议临时排查时关闭）")
      : (nextVal ? "已开启" : "已关闭");
    return wsCfgPatch("保存开关", { [k]: nextVal }, "", toastMsg, false, 2600);
  },
  "data-copy-txt": async (v, btn) => showToast(await copyTextSafe(v) ? `已复制${btn.getAttribute("data-copy-lbl") || "内容"}` : "复制失败，请手动选中复制"),
  "data-jump-health": async () => {
    closeDialog("selfCheckModal"); STATE.settingsSection = "more"; await switchTab("settings");
    setTimeout(() => $("cfgHealthCard")?.scrollIntoView({ behavior: "smooth", block: "center" }), 60);
  },
  "data-resolve-dlq": (id) => runAdminAction("归档死信", "admin.resolveDeadLetter", { id, note: "admin_console_resolved" }, "死信记录已归档", { log: `已归档死信记录：${id}`, reload: loadSystemHealth }),
  "data-inbox-autofill-addr": (uid) => {
    const t = STATE.tasks.find((x) => x.kind === "address_sync" && x.raw?.userId === uid);
    return t && runAction(async () => {
      if (!STATE.wsOnline) throw new Error("本机助手未在线，无法自动打开抖店填表");
      const w = t.raw, a = w.address || {};
      const res = await callWorkstation("/api/workstation/address-sync", {
        kind: "prefill_new", weaverId: w.userId, weaverNo: w.weaverNo, alias: w.doudianAddressAlias || w.weaverNo,
        contactPhone: a.contactPhone || "", province: a.province || "", city: a.city || "", district: a.district || "", detail: a.detail || "", smartFillLine: w.smartFillLine || "",
        ...(w?.doudianAddrSyncState === "dirty_addr_changed" ? { allowDirtyAddressReplace: true } : {}),
      }, { timeoutMs: 60_000 });
      if (!res?.readyForSmsInput && !res?.syncedDirectly) throw new Error(res?.blockReason || "抖店新址弹窗预填未就绪，请先核查地址库或老地址");
      if (res?.syncedDirectly) { await callAdmin("admin.syncWeaverDoudianAddress", { userId: uid, state: "synced" }); addLog(`已通过接口直建并同步织女地址：${w.doudianAddressAlias || w.weaverNo}`); showToast("已直接同步到抖店地址库并标记就绪", 5000); await refreshOverview(); return; }
      addLog(`已在抖店预填新织女地址：${w.doudianAddressAlias || w.weaverNo}`); showToast(res?.detail || "已在抖店填好地址，请切到浏览器收短信验证码保存后回这里点确认", 6000);
    }, "抖店自动填址");
  },
  "data-mode": async (m) => {
    if (m === "pause") {
      if (!STATE.wsOnline && isLoopbackOriginPage()) await ensureLoopbackWorkstationOnline();
      if (!STATE.wsOnline) return showToast("本机电脑助手未连接");
      return wsCfgPatch("暂停自动运行", { autopilotEnabled: false }, "已暂停自动处理", "已暂停自动运行");
    }
    const lbl = /** @type {Record<string, string>} */ ({ assist: "只填单", confirm: "确认后发", full: "全自动" })[m] || m;
    STATE.mode = m; renderAll();
    if (!STATE.wsOnline && isLoopbackOriginPage()) await ensureLoopbackWorkstationOnline();
    if (STATE.wsOnline) {
      const wasPaused = STATE.wsSnapshot?.config?.autopilotEnabled === false;
      const shouldWake = wasPaused && getActiveDbMode() !== "local";
      const patch = { autopilotMode: MODE_TO_WS[m] || "confirm_once", ...(shouldWake ? { autopilotEnabled: true } : {}) };
      const toast = shouldWake
        ? `已启动自动运行并切至：${lbl}`
        : (wasPaused && getActiveDbMode() === "local" ? `已切换发件档位：${lbl}（本机测试期间暂停抓真店订单）` : `已切换自动发件档位：${lbl}`);
      return wsCfgPatch("同步档位", patch, "", toast);
    }
  },
  "data-resolve-ws-exc": (id) => runAction(async () => {
    await callWsSnap("/api/workstation/resolve-exception", { id });
    if (Array.isArray(STATE.wsSnapshot?.exceptions)) {
      STATE.wsSnapshot.exceptions = STATE.wsSnapshot.exceptions.filter((e) => e.id !== id);
    }
    renderAll();
  }, "清除异常提示"),
  "data-confirm-ready-wave": (_v, btn) => runAction(async () => {
    if (!STATE.wsOnline) return handleDispatchWave("dispatch_all");
    const excId = btn.getAttribute("data-ws-exc-id")
      || (STATE.wsSnapshot?.exceptions || []).find((e) => e.kind === "dispatch_ready")?.id
      || "";
    await dispatchSingleFromExceptionCard({
      excId,
      payload: { mode: "confirm_once", humanConfirmed: true },
      toastMsg: "已确认并启动本波自动发件",
    });
  }, "确认发件波次"),
  "data-ws-retry-weaver": (weaverId, btn) => runAction(async () => {
    if (!weaverId) throw new Error("没找到这位织女的发件记录，请刷新后重试");
    if (!STATE.wsOnline) return handleDispatchWave("dispatch_single", weaverId);
    const excId = btn.getAttribute("data-ws-exc-id") || "";
    await dispatchSingleFromExceptionCard({
      excId,
      payload: { singleWeaverId: weaverId, mode: MODE_TO_WS[STATE.mode] || "confirm_once", humanConfirmed: true },
      toastMsg: "已重新发起该织女发件",
    });
  }, "重试发件"),
  "data-ws-lookup-order": (orderId) => {
    if (!orderId) return;
    openSpotlight();
    STATE.spotlightQuery = orderId;
    const inp = $("spotlightInput");
    if (inp) inp.value = orderId;
    return lookupSpotlightOrder(orderId);
  },
  "data-ws-download-xlsx": (kind, btn) => runAction(async () => {
    if (kind === "product") {
      const targetSku = String(btn?.getAttribute?.("data-ws-sku") || "").trim();
      if (targetSku && targetSku !== String(STATE.prod?.skuCode || "").trim()) {
        if (!(STATE.studioAssets?.styles?.length)) await loadCatalogStudio();
        loadStyleIntoStudio(targetSku);
      }
      return handleDownloadProductXlsx();
    }
    if (!STATE.studioAssets?.styles?.length) await loadCatalogStudio();
    const plan = STATE.safeStock.plan || await callAdmin("admin.liveSafeStockPlan", { horizonDays: STATE.safeStock.horizonDays });
    const targets = buildStockXlsxTargets(plan);
    await downloadWorkstationXlsx("/api/workstation/xlsx/stock", { targets }, `doudian_safe_stock_${Date.now()}.xlsx`, "下载库存表失败", "已下载抖店安全库存官方 .xlsx");
  }, kind === "product" ? "下载建品 .xlsx" : "下载库存 .xlsx"),
  "data-ws-run-selfcheck": (mode) => {
    openModal("selfCheckModal", renderSelfCheckModalBody);
    return triggerSelfCheck(mode === "light" ? "light" : "full", true);
  },
  "data-hold-pkg": (packageId, btn) => {
    if (!packageId) return;
    const reason = String(btn?.getAttribute?.("data-hold-reason") || "").trim() || "运营后台手动暂挂防自动发件";
    const execHold = () => runAdminAction("暂挂防自动发件", "admin.holdPackage", { packageId, reason }, `包裹 ${packageId} 已暂挂防自动发件（转入人工改派）`,
      { log: `手动暂挂包裹防自动发件：${packageId}`, after: async () => { if ($("coolingModal")?.open) renderCoolingModalBody(); await refreshOpenLookupCardsForPackage(packageId); } });
    if ($("confirmModal") && $("cfmTitle") && $("btnCfmOk")) {
      return openConfirmDialog({
        title: `暂挂包裹 ${packageId} 防自动发件`, desc: "暂挂后将立即从自动发件波次和派单队列移出，转入人工改派（manual_hold），不会自动预约快递。",
        details: [{ k: "包裹编号", v: packageId }, { k: "暂挂原因", v: reason }], okLabel: "确认暂挂", danger: true, onConfirm: execHold,
      });
    }
    return execHold();
  },
  "data-release-hold-pkg": (packageId, btn) => {
    if (!packageId) return;
    const reason = String(btn?.getAttribute?.("data-release-reason") || "").trim() || "运营后台确认恢复原状态";
    return runAdminAction("解除暂挂", "admin.releaseManualHold", { packageId, reason }, `包裹 ${packageId} 已解除暂挂，恢复原状态`,
      { log: `解除包裹人工暂挂：${packageId}`, after: () => refreshOpenLookupCardsForPackage(packageId) });
  },
  "data-reassign-hold-pkg": (packageId) => packageId && runAdminAction("改派其他人", "admin.reassignManualHold", { packageId },
    `包裹 ${packageId} 已重置回公共派单池改派`, { log: `暂挂包裹改派他人：${packageId}`, after: () => refreshOpenLookupCardsForPackage(packageId) }),
  "data-reset-cancelled-pickup": (packageId, btn) => {
    if (!packageId) return;
    const trackingNo = String(btn?.getAttribute?.("data-tracking-no") || "").trim();
    const execReset = () => runAdminAction("重置已取消运单", "admin.resetCancelledDouyinPickup",
      { packageId, ...(trackingNo ? { trackingNo } : {}), reason: "运营确认抖店已手动取消寄件，重置待重发" },
      (r) => r?.alreadyReset ? `包裹 ${packageId} 已是待重发状态` : `已解绑作废运单 ${trackingNo || r?.voidedTrackingNo || ""}，包裹重回待发队列`,
      { log: `重置抖店已取消运单：${packageId}${trackingNo ? ` (${trackingNo})` : ""}`, after: () => refreshOpenLookupCardsForPackage(packageId) });
    if ($("confirmModal") && $("cfmTitle") && $("btnCfmOk")) {
      return openConfirmDialog({
        title: `确认重置已取消运单（${packageId}）`, desc: "仅在确认该运单已在抖店手动取消寄件后执行。重置后旧运单号将记入作废列表，包裹重新回到待发队列，可重新自动预约取件。",
        details: [{ k: "包裹编号", v: packageId }, ...(trackingNo ? [{ k: "已取消运单号", v: trackingNo }] : [])], okLabel: "确认重置待重发", danger: true, onConfirm: execReset,
      });
    }
    return execReset();
  },
  "data-pick-bag-qr": (code) => { if (code && STATE.bagStickerModal) { STATE.bagStickerModal.selectedCode = code; renderBagStickerQrModalBody(); } },
  "data-ws-confirm-weaver": (weaverId, btn) => runAction(async () => {
    if (!weaverId) throw new Error("没找到这位织女的发件记录，请刷新后重试");
    const excId = btn.getAttribute("data-ws-exc-id") || (STATE.wsSnapshot?.exceptions || []).find((e) => e.kind === "awaiting_confirm" && (!e.weaverId || e.weaverId === weaverId))?.id || "";
    await dispatchSingleFromExceptionCard({ excId, payload: { singleWeaverId: weaverId, mode: "confirm_once", humanConfirmed: true }, toastMsg: "已确认发出，正在更新发件状态" });
  }, "确认发出"),
  "data-ws-freight-weaver": (weaverId, btn) => runAction(async () => {
    const fen = Number(btn.getAttribute("data-ws-freight-fen") || 0), excId = btn.getAttribute("data-ws-exc-id") || "";
    if (!weaverId || !Number.isFinite(fen) || fen <= 0) throw new Error("运费放行参数不完整，请刷新后重试");
    await dispatchSingleFromExceptionCard({ excId, payload: { singleWeaverId: weaverId, mode: "confirm_once", humanConfirmed: true, overrideMaxFreightFen: fen }, toastMsg: `已按 ¥${(fen / 100).toFixed(2)} 放行发出` });
  }, "放行发出"),
  "data-ws-wal-resolve": (weaverId, btn) => {
    const excId = btn.getAttribute("data-ws-exc-id") || "";
    if (!weaverId) return handleActionError(new Error("没找到这位织女的记录，请刷新后重试"), "解除发件锁定");
    const exceptions = STATE.wsSnapshot?.exceptions || [];
    const ex = (excId ? exceptions.find((e) => e.id === excId) : undefined) || exceptions.find((e) => e.kind === "dispatch_wal_stuck" && e.weaverId === weaverId);
    const details = [{ k: "织女编号", v: ex?.weaverNo || weaverId }, ...(Array.isArray(ex?.orderIds) && ex.orderIds.length ? [{ k: "涉及单号", v: ex.orderIds.join("、") }] : [])];
    return openConfirmDialog({
      title: "确认解除发件锁定", desc: "请先在抖店「在线寄件」里核对，确认这笔单确实还没有发出后再解除锁定。",
      details, okLabel: "确认未发出，解除锁定", danger: true,
      onConfirm: () => runAction(async () => {
        const payload = { weaverId, ...(ex?.checkpointKey ? { checkpointKey: ex.checkpointKey } : {}), ...(Array.isArray(ex?.orderIds) && ex.orderIds.length ? { orderIds: ex.orderIds } : {}) };
        if (weaverId !== "wal_corrupt" && !payload.checkpointKey && !payload.orderIds) throw new Error("该锁定记录缺少检查点单号信息，请先刷新工作站状态后再试");
        const res = await callWsSnap("/api/workstation/dispatch-wal/resolve", payload);
        const stillHas = excId && Array.isArray(STATE.wsSnapshot?.exceptions) && STATE.wsSnapshot.exceptions.some((e) => e.id === excId);
        if (excId && (!res?.snapshot || stillHas)) {
          await callWsSnap("/api/workstation/resolve-exception", { id: excId }).catch(warnCatch("resolveException"));
          if (Array.isArray(STATE.wsSnapshot?.exceptions)) STATE.wsSnapshot.exceptions = STATE.wsSnapshot.exceptions.filter((e) => e.id !== excId);
        }
        await refreshOverview(); safeRenderAll(); showToast("已解除发件锁定，可重新发件");
      }, "解除发件锁定"),
    });
  },
  "data-release-cooling": (packageId) => packageId && runAdminAction("放行冷静期包裹", "admin.releaseCoolingPackage", { packageId },
    "已放行，等待马上派给织女", { log: `放行冷静期包裹：${packageId}`, after: () => { if ($("coolingModal")?.open) renderCoolingModalBody(); } }),
  "data-wave": (v, btn) => {
    const raw = btn.getAttribute("data-blocked-weavers") || "";
    return runAction(() => handleDispatchWave(v, undefined, raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : undefined), "工作站波次");
  },
  "data-ship-weaver": (v) => runAction(() => handleDispatchWave("dispatch_single", v), "单发波次"),
  "data-refresh-overview": () => runAction(async () => { await refreshOverview(); renderAll(); showToast("待办队列已刷新"); }, "刷新队列"),
  "data-zoom-idx": (v, btn) => { STATE.lbTaskId = btn.getAttribute("data-zoom-task") || STATE.selectedId; STATE.lbPhotoIdx = Number(v || 0); openModal("lightbox", renderLightboxContent); },
  "data-chip": (c, btn) => {
    const tid = btn.getAttribute("data-chip-task") || "";
    if (tid && STATE.selectedId !== tid) { STATE.selectedId = tid; STATE.rejectChips.clear(); syncUrlFromState(); }
    if (STATE.rejectChips.has(c)) STATE.rejectChips.delete(c); else STATE.rejectChips.add(c);
    renderAll();
  },
  "data-resolve": (id) => { const t = findTaskById(id); return t && runAction(() => executeInboxPrimary(t), "拍板执行"); },
  "data-secondary": (id) => { const t = findTaskById(id); return t && runAction(() => executeInboxSecondary(t, false), "退回处理"); },
  "data-retake": (id) => { const t = findTaskById(id); return t && runAction(() => executeInboxSecondary(t, true), "退回重拍"); },
  "data-as-save-track": (id) => {
    const returnTrackingNo = val(`asTrack_${id}`);
    if (!returnTrackingNo) return handleActionError(new Error("请先输入买家退回快递单号"), "保存退回单号");
    return runAdminAction("保存退回单号", "admin.updateAftersaleReturnTracking", { packageId: id, returnTrackingNo }, `已保存退回单号 ${returnTrackingNo}`, { log: `登记退回运单号：${id} (${returnTrackingNo})` });
  },
  "data-as-pickup-outcome": (o, btn) => {
    const id = btn.getAttribute("data-as-pkg") || "", outcome = o === "cancelled" || o === "already_picked_up" || o === "cancel_failed" ? o : null;
    return id && outcome && runAdminAction("撤回在线寄件", "admin.confirmDouyinPickupCancelled", { packageId: id, outcome }, outcome === "cancelled" ? `已确认撤件并转余货 ${id}` : `已升格在途拦截 ${id}`, { log: `撤件处理(${outcome})：${id}` });
  },
  "data-as-transit-outcome": (o, btn) => {
    const id = btn.getAttribute("data-as-pkg") || "", trk = val(`asTrack_${id}`), outcome = o === "return_to_weaver_stock" || o === "return_to_station" || o === "failed_to_signed_return" ? o : null;
    return id && outcome && runAdminAction("在途拦截收口", "admin.resolveInTransitReturn", { packageId: id, outcome, ...(trk ? { returnTrackingNo: trk } : {}) }, `已完成在途拦截处理 ${id}`, { log: `在途拦截收口(${outcome})：${id}` });
  },
  "data-mp-refund-act": (v, btn) => { const id = btn.getAttribute("data-mp-refund-id") || "", ok = v === "approve"; return id && runAdminAction("处理小程序退款", "admin.resolveRefund", { refundId: id, approve: ok }, `${ok ? "已同意" : "已驳回"}退款 ${id}`, { log: `${ok ? "同意" : "驳回"}小程序退款：${id}` }); },
  "data-csv-op": (op) => {
    if (op === "demo_seed") {
      const ts = Date.now().toString().slice(-6);
      STATE.csvOrderRows = [
        { externalOrderId: `DY${ts}01`, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0001" },
        { externalOrderId: `DY${ts}02`, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "江苏省", city: "苏州市", maskedName: "周*", maskedPhone: "139****0002" },
      ];
      STATE.csvOrderFileName = "测试订单样例(2笔)"; STATE.csvZeroRefund = true;
      STATE.csvRefundRows = undefined; STATE.csvRefundFileName = "";
      STATE.csvClosedRefundExternalIds = []; STATE.csvClosedRefundEntries = [];
      renderAll(); showToast("已载入 2 笔测试抖店订单（已勾今日零退单）");
    } else if (op === "step12") return runAction(commitCsvStep12, "导入订单/退单");
    else if (op === "step3") return runAction(commitCsvStep3, "回导包裹物流");
    else if (op === "step4") return runAction(commitCsvStep4, "运费账单对账");
  },
  "data-toggle-yarn-stock": (code) => {
    const y = (STATE.studioAssets.yarns || []).find((x) => x._id === code);
    if (!y) return;
    const next = /** @type {"active" | "out_of_stock"} */ (y.status === "active" ? "out_of_stock" : "active"), itemType = y.itemType === "accessory_kit" || y.itemType === "material_pack" ? y.itemType : "yarn";
    return runAdminAction("切换毛线状态", "admin.upsertYarn", {
      _id: y._id, name: y.name || y._id, itemType, unitWeightG: Number(y.unitWeightG ?? 50), unitCostFen: Number(y.unitCostFen ?? 400), supplierSkuCode: y.supplierSkuCode || y._id,
      ...(y.brand !== undefined ? { brand: y.brand } : {}), ...(y.isBase12 !== undefined ? { isBase12: y.isBase12 } : {}), ...(y.isMaterialPack !== undefined ? { isMaterialPack: y.isMaterialPack } : {}),
      ...(y.packItems !== undefined ? { packItems: y.packItems } : {}), ...(y.supplierId !== undefined ? { supplierId: y.supplierId } : {}), status: next,
    }, `${y.name} 已切为${next === "active" ? "有货" : "断色"}`, { log: `毛线库存切换：${code} -> ${next}`, reload: loadCatalogStudio, after: () => { if ($("yarnModal")?.open) renderYarnModalBody(); } });
  },
  "data-prod-switch": (tid) => {
    if (tid === "chkProdZeroProfit") STATE.prod.isZeroProfitSku = !STATE.prod.isZeroProfitSku; else if (tid === "chkProdAutoSyncStock") STATE.prod.autoSyncDoudianStock = STATE.prod.autoSyncDoudianStock === false;
    else if (tid === "chkProdCustom") STATE.prod.enableCustom = !STATE.prod.enableCustom;
    commitProd();
  },
  "data-new-prod": () => {
    if ((STATE.activeProdKey || !STATE.prodDraftRestored) && restoreProductDraftLocally({ onlyUnsavedNew: true })) { renderAll(); return showToast("已恢复上次未发布的新商品草稿"); }
    clearProductDraftLocally(); initFreshProductDraft(); renderAll(); showToast("已初始化新款式草稿");
  },
  "data-reset-prod-draft": () => { clearProductDraftLocally(); initFreshProductDraft(); renderAll(); showToast("已清空本地草稿并重置"); },
  "data-toggle-yarn": (code) => {
    if (code in STATE.prod.selectedYarns) { if (Object.keys(STATE.prod.selectedYarns).length <= 1) return showToast("至少保留 1 种毛线色号"); STATE.prod.selectedYarns = omitKey(STATE.prod.selectedYarns, code); }
    else setDictEntry(STATE.prod.selectedYarns, code, 15);
    commitProd();
  },
  "data-add-module": () => {
    STATE.prod.parts.push({ name: "标准圆头", rounds: [
      { r: "R1", text: "环形起针 6X", sts: 6, note: "拉紧收口", videoId: "vid_magic_ring" },
      { r: "R2", text: "6V 加针", sts: 12, note: "均匀紧实", videoId: "" },
      { r: "R3", text: "6(X,V)", sts: 18, note: "", videoId: "" },
    ] });
    STATE.prod.activePartIdx = STATE.prod.parts.length - 1; commitProd("已插入「标准圆头」复用部件");
  },
  "data-add-part": () => {
    STATE.prod.parts.push({ name: `部件 ${STATE.prod.parts.length + 1}`, rounds: [{ r: "R1", text: "环形起针 6X", sts: 6, note: "", videoId: "" }] });
    STATE.prod.activePartIdx = STATE.prod.parts.length - 1; commitProd();
  },
  "data-add-round": () => { const pt = getActivePart(); pt.rounds.push({ r: `R${pt.rounds.length + 1}`, text: "不加不减短针", sts: 12, note: "", videoId: "" }); commitProd(); },
  "data-rd-op": (v) => {
    const [op, idxStr] = v.split(":"), idx = Number(idxStr), rds = getActivePart().rounds;
    if (op === "up" && idx > 0 && idx < rds.length) rds.splice(idx - 1, 2, rds[idx], rds[idx - 1]);
    else if (op === "down" && idx >= 0 && idx < rds.length - 1) rds.splice(idx, 2, rds[idx + 1], rds[idx]);
    else if (op === "ins") rds.splice(idx + 1, 0, { r: `R${idx + 2}`, text: "不加不减短针", sts: rds[idx]?.sts || 12, note: "", videoId: "" });
    else if (op === "del" && rds.length > 1) {
      const [removed] = rds.splice(idx, 1);
      STATE.lastUndo = { kind: "round_delete", partIdx: STATE.prod.activePartIdx, idx, round: removed };
      saveProductDraftLocally(); renderAll(); return showToast(`已删除 ${removed?.r || `第 ${idx + 1} 圈`}`, 5200, { canUndo: true });
    }
    commitProd();
  },
  "data-pick-vid": (vid) => { const t = STATE.vidPickTarget, rd = t && STATE.prod.parts[t.partIdx]?.rounds?.[t.roundIdx]; if (rd) rd.videoId = vid; closeDialog("videoPickerModal"); commitProd(); },
  "data-pass-pct": (v) => { const pct = Number(v); return runRecruitCfg("保存分位线", { passPercentile: pct }, `调整招募分位放行线：前 ${pct}%`, `已保存分位放行线：前 ${pct}%`); },
  "data-toggle-region": (rkey) => runRecruitCfg("切换大区", { regionGates: (STATE.recruitState.regionGates || []).map((g) => (g.key === rkey ? { ...g, open: !g.open } : g)) }, `切换大区招募开关：${rkey}`, "大区开放状态已持久化保存"),
  "data-release-wait": (rkey) => {
    const uidObj = STATE.recruitState.waitingByRegion?.[rkey]?.[0];
    const uid = uidObj && typeof uidObj === "object" && "userId" in uidObj && typeof uidObj.userId === "string" ? uidObj.userId : String(uidObj ?? "");
    return uid && runAdminAction("开闸放行", "admin.funnelReleaseWaitCapacity", { userId: uid }, `已放行 ${uid} 进入待签约阶段`, { log: `大区 ${rkey} 开闸放行等候池织女：${uid}`, reload: () => Promise.all([loadRecruitState(), refreshOverview()]) });
  },
  "data-resync-addr": (v) => {
    const [userId, rawState] = v.split(":"), state = rawState === "pending_sync" || rawState === "synced" || rawState === "dirty_addr_changed" || rawState === "cold_evicted" || rawState === "retired" ? rawState : null;
    return userId && state && runWeaverAct("同步地址态", "admin.syncWeaverDoudianAddress", { userId, state }, `织女地址态变更：${userId} -> ${state}`,
      state === "synced" ? "已确认地址已同步" : "已更新地址状态", true, () => { if (state === "synced") maybeAutoRetryBlockedWeaver(userId, (STATE.weavers || []).find((x) => x.userId === userId)?.weaverNo); });
  },
  "data-preflight-del": (v) => {
    const [userId, weaverNo] = v.split(":"), w = STATE.weavers.find((x) => x.userId === userId);
    const dirtyFlag = w?.doudianAddrSyncState === "dirty_addr_changed" ? { allowDirtyAddressReplace: true } : {};
    return runAction(async () => {
      if (STATE.wsOnline) {
        const res = await callWorkstation("/api/workstation/address-sync", { kind: "verify_delete_3locks", weaverId: userId, weaverNo, senderAlias: w?.doudianAddressAlias || weaverNo, ...dirtyFlag });
        const locks = Array.isArray(res?.locks) ? res.locks.map((/** @type {{ passed?: boolean; label?: string }} */ l) => `${l.passed ? "✅" : "⛔"} ${l.label}`).join(" · ") : "";
        const summary = res?.blockReason || locks || (res?.safeToDelete ? "检查通过，可安全删址" : "存在阻塞项，暂不能删址");
        STATE.lastDeletePreflight = { weaverNo, ok: Boolean(res?.safeToDelete), summary }; showToast(`删址检查：${summary}`, 5000);
      } else {
        const res = await callAdmin("admin.checkWeaverAddressDeletePreflight", { userId, ...dirtyFlag }), ok = Boolean(res?.canDelete ?? false);
        const reason = res?.reason || (Array.isArray(res?.inFlightPackageIds) && res.inFlightPackageIds.length ? `存在 ${res.inFlightPackageIds.length} 个在途/待撤抖店包裹` : "") || (ok ? "云端检查通过（助手离线，删前请核对非默认退货址）" : "存在在途单或未结包裹，暂不能删址");
        STATE.lastDeletePreflight = { weaverNo, ok, summary: reason }; showToast(`删址检查：${reason}`);
      }
      renderAll(); refreshDrawerIfOpen();
    }, "删址检查");
  },
  "data-credit-delta": (v) => {
    const [userId, s] = v.split(":");
    return runWeaverAct("调整信用分", "admin.manageWeaverStatus", { userId, creditScore: Number(s) }, `调整织女信用分：${userId} -> ${s}`, `信用分已调整为 ${s}`);
  },
  "data-switch-pool": (v) => {
    const [userId, rawPool] = v.split(":"), pool = rawPool === "live" ? "live" : rawPool === "mp" ? "mp" : null;
    return userId && pool && runWeaverAct("切换渠道", "admin.promoteWeaverPool", { userId, pool }, `织女切池：${userId} -> ${pool}`, `已切换为${pool === "live" ? "可接抖店" : "仅小程序"}`, true);
  },
  "data-toggle-taking": (v) => {
    const [userId, f] = v.split(":"), on = f === "1";
    return runWeaverAct("切换接单开关", "admin.manageWeaverStatus", { userId, acceptingOrders: on }, `切换织女接单开关：${userId} -> ${on ? "开" : "关"}`, `已${on ? "开启" : "暂停"}该织女接单`);
  },
  "data-toggle-style": (v) => {
    const [weaverId, skuCode, f] = v.split(":"), cert = f === "1";
    return runWeaverAct("款式认证", "admin.toggleStyleEnrollment", { weaverId, skuCode, certified: cert }, `${cert ? "开通" : "撤销"}款式认证：${weaverId} · ${skuCode}`, `已${cert ? "认证" : "撤销"} ${skuCode}`);
  },
  "data-toggle-rev": (rid) => {
    const rev = STATE.reviewers.find((r) => r._id === rid);
    if (!rev) return;
    const next = /** @type {"active" | "disabled"} */ (rev.status === "active" ? "disabled" : "active");
    return runAdminAction("切换审核员", "admin.upsertReviewer", { username: rev.username, displayName: rev.displayName, status: next },
      `审核员 ${rev.displayName} 已${next === "active" ? "恢复启用" : "停用"}`, { log: `切换审核员状态：${rev.username} -> ${next}`, reload: loadWeaversAndReviewers });
  },
  "data-redownload-batch": (batchId) => downloadCsvAdmin("重下打款表", "admin.redownloadBankPayoutCsv", { batchId }, () => `bank_payout_${batchId}.csv`, `已重下打款批次 ${batchId}`, { refresh: false, log: false }),
  "data-resale-settle": (refundId) => {
    const resaleOrderId = val(`inpResale_${refundId}`);
    if (!resaleOrderId) return handleActionError(new Error("请填写二次售出新订单号"), "重售补尾款");
    return runAdminAction("重售补尾款", "admin.completeReturnStationResale", { refundId, resaleOrderId }, "已完成退货站点重售补尾款", { log: `退货站点重售补尾款：${refundId} -> ${resaleOrderId}` });
  },
  "data-claim-recover": (id) => handleCourierClaim(id, false), "data-claim-bad": (id) => handleCourierClaim(id, true),
  "data-rf-op": (v) => {
    const [op, refundId] = v.split(":");
    return runAdminAction("退款审批", "admin.resolveRefund", { refundId, approve: op === "approve" },
      op === "approve" ? "已同意原路退款" : "已驳回退款申请", { log: `退款单审批：${refundId} -> ${op}` });
  },
  "data-driver": (driver) => saveSettingsPatch("切换驱动", { doudian: { driver } }, `切换抖店通道驱动：${driver}`, `抖店自动化通道已切换为 ${driver}`,
    { extra: () => (STATE.wsOnline ? callWorkstation("/api/workstation/config", { channelDriver: driver }).catch(warnCatch("channelDriver")) : null) }),
  "data-revoke-dev": (deviceId) => openConfirmDialog({
    title: `吊销设备凭证 ${deviceId}`, desc: "吊销后该设备无法再使用免密 refreshToken 续期，需要重新签发配对码。", okLabel: "立即吊销", danger: true,
    onConfirm: () => runAdminAction("吊销设备", "admin.revokeDeviceSession", { deviceId }, `设备 ${deviceId} 凭证已吊销`, {
      log: `已吊销设备凭证：${deviceId}`, reload: loadSettings, after: () => { if (STATE.issuedDeviceBanner?.deviceId === deviceId) STATE.issuedDeviceBanner = null; },
    }),
  }),
  "data-cool": (v) => updateDoudianCool("presaleCoolMin", Number(v), "预售冷静期"),
  "data-spot-cool": (v) => updateDoudianCool("spotCoolMin", Number(v), "现货冷静期"),
  "data-bag-replenish": (v) => {
    const [weaverId, rawMode] = v.split(":"), mode = rawMode === "solo" ? "solo" : rawMode === "yarn" ? "yarn" : null;
    return weaverId && mode && downloadCsvAdmin("袋码补寄", "admin.recordBagStickerReplenish", { weaverId, mode }, (r) => `bag_replenish_${r.batchId}.csv`,
      (r) => `已登记补寄 ${r.createdCount} 枚并下载印刷 CSV`, { log: (r) => `登记织女袋码补寄：${r.weaverNo || weaverId} (${mode})`, reload: loadSettings, requireContent: true });
  },
});

export async function handleGlobalClick(/** @type {Event} */ e) {
  const targetEl = /** @type {HTMLElement | null} */ (e.target && typeof e.target === "object" && "closest" in e.target ? e.target : null);
  const btn = /** @type {ClickTargetEl | null} */ (targetEl?.closest?.("button, [data-tab]") ?? null);
  if (STATE.manualMenuOpen && !targetEl?.closest?.("#manualMenuPopover, [data-toggle-manual-menu]")) {
    STATE.manualMenuOpen = false;
    if (!btn) { renderWorkstationRailOnly(); return; }
    const mp = $("manualMenuPopover");
    if (mp) mp.hidden = true;
    $("btnManualMenu")?.setAttribute?.("aria-expanded", "false");
  }
  const clickedInEnv = Boolean(targetEl?.closest?.("#envCapsuleWrap"));
  const hadEnvPop = STATE.envPopoverOpen;
  if (hadEnvPop && !clickedInEnv) {
    STATE.envPopoverOpen = false;
    if (!btn) { renderAll(); return; }
    const pop = $("envCapsulePopover");
    if (pop) pop.hidden = true;
    $("btnEnvCapsule")?.setAttribute?.("aria-expanded", "false");
  }
  if (!btn) return;
  if (btn.disabled || btn.hasAttribute?.("disabled")) return;
  if (btn.closest("#manualMenuPopover") && !btn.hasAttribute("data-toggle-manual-menu")) STATE.manualMenuOpen = false;
  if (btn.id && CLOSE_DIALOGS[btn.id]) return closeDialog(CLOSE_DIALOGS[btn.id]);
  const modalSpec = btn.id ? MODAL_BY_ID[btn.id] : undefined;
  if (modalSpec) return openModal(modalSpec[0], modalSpec[1]);
  const toggleKey = btn.id ? TOGGLE_STATE_ID[btn.id] : undefined;
  if (toggleKey) { setDictEntry(STATE, toggleKey, !STATE[toggleKey]); return renderAll(); }
  const runAct = btn.id ? RUN_ID_ACTIONS[btn.id] : undefined;
  if (runAct) return void await runAction(runAct[1], runAct[0]);
  const clickFn = btn.id ? CLICK_BY_ID[btn.id] : undefined;
  if (clickFn) return void await clickFn(btn);
  for (const attr of btn.getAttributeNames()) {
    const attrModal = MODAL_BY_ATTR[attr];
    if (attrModal) return openModal(attrModal[0], attrModal[1]);
    const stateRender = STATE_ATTR_RENDER[attr];
    if (stateRender) { stateRender(btn.getAttribute(attr) || ""); return renderAll(); }
    const attrClick = CLICK_BY_ATTR[attr];
    if (attrClick) return void await attrClick(btn.getAttribute(attr) || "", btn);
  }
}
const DIRECT_STATE_INPUT = /** @type {Record<string, "csDraft" | "csLookupQuery" | "newDeviceName" | "yarnWeekKey">} */ ({ csInputBox: "csDraft", inpCsLookupOrder: "csLookupQuery", inpDevName: "newDeviceName", yarnWeekKey: "yarnWeekKey" });
/** @typedef {"skuCode" | "creatorName" | "douyinTemplateId" | "leafCategoryId"} ProdStrKey */
/** @typedef {"standardMin" | "accessoryYuan" | "priceYuan" | "craftFeeYuan" | "yarnPoolYuan" | "shipShareYuan" | "customExtraYuan" | "customCraftBonusYuan" | "royaltyYuan" | "trafficPct"} ProdNumKey */
const PROD_INPUT_BIND = /** @type {Record<string, [ProdStrKey, "str", boolean] | [ProdNumKey, "num", boolean]>} */ ({
  inpProdSku: ["skuCode", "str", true], inpProdCreatorName: ["creatorName", "str", true],
  inpProdDyTpl: ["douyinTemplateId", "str", false], inpProdLeafCid: ["leafCategoryId", "str", false],
  inpProdMin: ["standardMin", "num", true], inpProdAcc: ["accessoryYuan", "num", true],
  inpProdPrice: ["priceYuan", "num", true], inpProdCraft: ["craftFeeYuan", "num", true],
  inpProdYarnPool: ["yarnPoolYuan", "num", true], inpProdShipShare: ["shipShareYuan", "num", true],
  inpProdCustomExtra: ["customExtraYuan", "num", true], inpProdCustomBonus: ["customCraftBonusYuan", "num", true],
  inpProdRoyalty: ["royaltyYuan", "num", true], inpProdTraffic: ["trafficPct", "num", true],
});

export function handleGlobalInput(/** @type {Event} */ e) {
  const el = e.target;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) return;
  if (el.id === "spotlightInput") { STATE.spotlightQuery = el.value; STATE.spotlightLookupCard = null; return renderSpotlightBody(); }
  if (el.id === "inpAuthPasscode" && STATE.authInlineError) {
    STATE.authInlineError = "";
    const errEl = $("authInlineError");
    if (errEl) errEl.remove();
    el.classList?.remove?.("has-err");
    el.setAttribute?.("aria-invalid", "false");
    return;
  }
  if (el.hasAttribute("data-kit-track")) {
    const tid = el.getAttribute("data-kit-track") || "";
    if (tid) { setDictEntry(STATE.kitTrackingById, tid, el.value); if (STATE.kitTrackErrorById[tid]) { STATE.kitTrackErrorById = omitKey(STATE.kitTrackErrorById, tid); $(`kitTrackErr_${tid}`)?.remove(); } }
    return;
  }
  const directKey = DIRECT_STATE_INPUT[el.id];
  if (directKey) { setDictEntry(STATE, directKey, el.value); return; }
  if (el.id === "inpPeopleSearch") { if (!("isComposing" in e && e.isComposing)) { STATE.peopleSearch = el.value; STATE.peoplePage = 1; renderAll(); } return; }
  if (el.id === "inpProdTitle") {
    STATE.prod.title = el.value;
    if (STATE.prodNameError && el.value.trim()) { STATE.prodNameError = ""; const err = $("prodNameError"); if (err) { err.textContent = ""; err.hidden = true; } }
    saveProductDraftLocally(); return patchProductDerivedUI();
  }
  if (el.id === "inpProdWaste") { STATE.prod.wasteRateBp = Math.round(Number(el.value || 0) * 100); saveProductDraftLocally(); return patchProductDerivedUI(); }
  const prodBind = PROD_INPUT_BIND[el.id];
  if (prodBind) {
    const [k, kind, patch] = prodBind;
    if (kind === "num") setDictEntry(STATE.prod, k, Number(el.value || 0));
    else setDictEntry(STATE.prod, k, el.value);
    saveProductDraftLocally(); if (patch) patchProductDerivedUI(); return;
  }
  if (el.hasAttribute("data-yarn-g")) { const yc = el.getAttribute("data-yarn-g"); if (yc !== null) { setDictEntry(STATE.prod.selectedYarns, yc, Number(el.value || 0)); saveProductDraftLocally(); return patchProductDerivedUI(); } }
  if (el.hasAttribute("data-rd-f")) {
    const [idx, field] = String(el.getAttribute("data-rd-f") || "").split(":"), rd = getActivePart().rounds?.[Number(idx)];
    if (rd) {
      if (field === "sts") setDictEntry(rd, "sts", Number(el.value || 0));
      else if (field === "r" || field === "text" || field === "note" || field === "videoId") setDictEntry(rd, field, el.value);
      saveProductDraftLocally(); patchProductDerivedUI();
    }
  }
}
const isChk = (/** @type {HTMLInputElement | HTMLSelectElement} */ el) => el instanceof HTMLInputElement && el.checked;
const CHANGE_BY_ID = /** @type {Record<string, (el: HTMLInputElement | HTMLSelectElement) => void>} */ ({
  chkZeroRefund: (el) => { STATE.csvZeroRefund = isChk(el); renderAll(); }, chkAutoDispatchNow: (el) => { STATE.csvAutoDispatchNow = isChk(el); renderAll(); },
  selPeoplePool: (el) => { STATE.peoplePoolFilter = el.value; STATE.peoplePage = 1; renderAll(); }, selDevType: (el) => { STATE.newDeviceType = el.value; },
  selBagWeaver: (el) => { STATE.bagBindWeaver = el.value; renderAll(); }, selBagQty: (el) => { STATE.bagBindQty = Number(el.value || 50); renderAll(); },
  selProdShip: (el) => { STATE.prod.shipMode = el.value; saveProductDraftLocally(); patchProductDerivedUI(); }, selProdPubMode: (el) => { STATE.prod.publishMode = el.value; saveProductDraftLocally(); },
  chkProdZeroProfit: (el) => { STATE.prod.isZeroProfitSku = isChk(el); commitProd(); }, chkProdCustom: (el) => { STATE.prod.enableCustom = isChk(el); commitProd(); }, chkProdAutoSyncStock: (el) => { STATE.prod.autoSyncDoudianStock = isChk(el); commitProd(); },
  chkProdCreator: (el) => { STATE.prod.isCreatorCollab = isChk(el); commitProd(); },
  chkAuthPersist30d: (el) => { STATE.authIssue30dDevice = isChk(el); },
});
export async function handleGlobalChange(/** @type {Event} */ e) {
  const el = e.target;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) return;
  if (el.hasAttribute("data-policy-select")) {
    const shipPolicy = ["dual", "single", "manual"].includes(el.value) ? el.value : "dual";
    return saveSettingsPatch("保存发件时间", { doudian: { shipPolicy } }, `调整自动发件时间：${shipPolicy}`, "发件时间规则已保存", { extra: syncWsSettingsIfOnline });
  }
  if (el.hasAttribute("data-ws-sync-mode")) {
    const syncMode = ["auto", "page_json", "scheduled_csv"].includes(el.value) ? el.value : "auto";
    return wsCfgPatch("切换同步策略", { syncMode }, `工作站同步策略已切换：${syncMode}`, `同步策略已切换为 ${syncMode}`, true);
  }
  if (el.hasAttribute("data-task-pickup")) {
    const uid = el.getAttribute("data-task-pickup") || "", task = STATE.tasks.find((t) => t.raw?.userId === uid);
    if (uid) STATE.pickupChoices.set(uid, el.value); if (task) task.pickupChoice = el.value; return renderAll();
  }
  if (el.hasAttribute("data-settle-fail")) {
    const wid = el.getAttribute("data-settle-fail") || "";
    if (wid) { if (el instanceof HTMLInputElement && el.checked) STATE.settleFailedMap.set(wid, true); else STATE.settleFailedMap.delete(wid); }
    return renderSettlementModalBody();
  }
  if (["csvOrderFile", "csvRefundFile", "csvLogFile", "csvBillFile"].includes(el.id)) return runAction(() => handleCsvFileSelection(/** @type {HTMLInputElement} */ (el)), "解析文件");
  const changeFn = CHANGE_BY_ID[el.id];
  if (changeFn) changeFn(el);
}

async function triggerSelfCheck(mode = "light", force = false) {
  if (!STATE.wsOnline || STATE.selfCheckRunning) return;
  renderWorkstationRailOnly(); if ($("selfCheckModal")?.open) renderSelfCheckModalBody();
  try {
    const r = await runWorkstationSelfCheckApi({ mode, force });
    if (r) {
      addLog(`寄件自检（${mode === "full" ? "全量" : "轻量"}）：${r.summaryText}`);
      if (mode === "full") showToast(`寄件自检完成：${r.summaryText}`, r.status === "red" ? 5000 : 3200);
      else if (r.status === "red") showToast(`开屏寄件自检发现异常：${r.summaryText}（点右侧「详情」查看）`, 5000);
    }
  } catch (err) {
    const msg = formatWorkstationError(err);
    addLog(`寄件自检失败：${msg}`); if (mode === "full") showToast(`寄件自检失败：${msg}`, 5000);
  } finally { renderWorkstationRailOnly(); if ($("selfCheckModal")?.open) renderSelfCheckModalBody(); }
}
const maybeRunAutoLightSelfCheck = () => { if (!STATE.autoSelfCheckTriggered && STATE.wsOnline && isAdminAuthed()) { STATE.autoSelfCheckTriggered = true; void triggerSelfCheck("light", false); } };
let lastWsExcSig = "", lastWsOnline = /** @type {boolean | null} */ (null), lastWsCfgSig = "", lastWsDualSig = "";
function isEditingTextInput(/** @type {HTMLElement | null} */ root) {
  /** @type {(Element & import("./adminTypes.d.ts").AdminControlFields) | null} */
  const el = typeof document !== "undefined" ? document.activeElement : null;
  if (!el || !root?.contains?.(el)) return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return !el.disabled && !el.readOnly;
  if (tag !== "INPUT") return false;
  const type = String(el.type || "text").toLowerCase();
  return !el.disabled && !el.readOnly && !["checkbox", "radio", "button", "submit", "reset", "file", "range", "color"].includes(type);
}
function wsConfigSignature(/** @type {import("./adminTypes.d.ts").WorkstationSnapshot | null | undefined} */ snap) {
  const c = snap?.config;
  if (!c || typeof c !== "object") return "";
  return [
    c.autopilotEnabled, c.autopilotMode, c.syncMode,
    c.primaryCarrier, c.fallbackCarrier, c.maxFreightFen,
    c.reconcileTimeCst, c.morningDispatchTimeCst, c.dispatchTimeCst,
    c.enableAutoStockCruise,
    c.autoCancelUnpickedRefunds, c.autoSkipBadAddress, c.autoResumeAfterVerify,
    c.autoReconcileDaily, c.desktopNotifyEnabled,
    c.alertWebhookEnabled, c.hasAlertWebhook, c.alertWebhookMasked,
    c.hasDeviceRefreshToken, c.deviceId,
    snap?.cloudEnvStage, c.cloudEndpointUrl, c.prodEndpointLocked,
    snap?.prodSwitchStatus?.prodEndpointLocked, snap?.prodSwitchStatus?.hasProdDeviceRefreshToken,
  ].map((v) => String(v ?? "")).join("|");
}
const handleWorkstationWsUpdate = () => {
  const excSig = (STATE.wsSnapshot?.exceptions || [])
    .map((e) => `${e.id}:${e.kind ?? ""}:${e.suggestedFreightFen ?? ""}:${e.detail ?? ""}`)
    .join("|");
  const onlineNow = Boolean(STATE.wsOnline);
  const cfgSig = wsConfigSignature(STATE.wsSnapshot);
  const dual = computeDualEnvState();
  const dualSig = `${dual.kind}|${dual.wsEndpointShort}|${dual.prodLocked}|${dual.hasProdRefresh}`;
  const excChanged = excSig !== lastWsExcSig;
  const onlineChanged = lastWsOnline !== null ? onlineNow !== lastWsOnline : true;
  const cfgChanged = cfgSig !== lastWsCfgSig;
  const dualChanged = dualSig !== lastWsDualSig;
  const onWatchTab = STATE.tab === "inbox" || STATE.tab === "settings";
  const root = $("appRoot");
  const editing = isEditingTextInput(root);
  const needFullRender = (dualChanged && !editing) || (isAdminAuthed() && (
    (onlineChanged && onWatchTab)
    || (!editing && onWatchTab && (cfgChanged || (excChanged && STATE.tab === "inbox")))
  ));
  if (needFullRender) {
    lastWsOnline = onlineNow;
    lastWsCfgSig = cfgSig;
    lastWsExcSig = excSig;
    lastWsDualSig = dualSig;
    const webhookDraft = String($("inpWsAlertWebhook")?.value ?? "");
    /** @type {(Element & import("./adminTypes.d.ts").AdminControlFields) | null} */
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const activeDraft = activeEl && root?.contains?.(activeEl) && activeEl.id && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA")
      ? { id: activeEl.id, value: activeEl.value, start: activeEl.selectionStart, end: activeEl.selectionEnd }
      : null;
    safeRenderAll();
    if (webhookDraft) {
      const nextWebhook = $("inpWsAlertWebhook");
      if (nextWebhook && !nextWebhook.value) nextWebhook.value = webhookDraft;
    }
    if (activeDraft) {
      const nextEl = $(activeDraft.id);
      if (nextEl && !nextEl.disabled) {
        nextEl.value = activeDraft.value;
        if (typeof activeDraft.start === "number" && typeof nextEl.setSelectionRange === "function") {
          try { nextEl.setSelectionRange(activeDraft.start, activeDraft.end ?? activeDraft.start); } catch (err) { console.warn("[admin] setSelectionRange failed:", errMsg(err)); }
        }
      }
    }
  } else {
    lastWsOnline = onlineNow;
    if (!editing || !onWatchTab) {
      lastWsCfgSig = cfgSig;
      lastWsExcSig = excSig;
      lastWsDualSig = dualSig;
    }
    renderWorkstationRailOnly();
  }
  if ($("selfCheckModal")?.open) renderSelfCheckModalBody();
  if ($("safeStockModal")?.open) renderSafeStockModalBody();
  maybeRunAutoLightSelfCheck();
};

export function handleGlobalKeydown(/** @type {KeyboardEvent} */ e) {
  if (e.key === "Escape" && STATE.envPopoverOpen) {
    e.preventDefault?.();
    STATE.envPopoverOpen = false;
    renderAll();
    $("btnEnvCapsule")?.focus?.();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && String(e.key || "").toLowerCase() === "k") {
    e.preventDefault?.();
    if ($("spotlightModal")?.open) closeDialog("spotlightModal"); else openSpotlight();
    return;
  }
  if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement)) return;
  if (e.target.id === "spotlightInput" && e.target.value.trim().length >= 6) { e.preventDefault(); void lookupSpotlightOrder(e.target.value); }
  else if (e.target.getAttribute("data-rd-enter") === "1") {
    e.preventDefault();
    const pt = getActivePart(), n = pt.rounds.length;
    pt.rounds.push({ r: `R${n + 1}`, text: "", sts: pt.rounds[n - 1]?.sts || 12, note: "", videoId: "" }); commitProd();
    const inputs = document.querySelectorAll("[data-rd-enter='1']"), last = inputs[inputs.length - 1];
    if (last instanceof HTMLElement) last.focus();
  } else if (e.target.id === "inpAuthPasscode") { e.preventDefault(); $("btnAdminLoginSubmit")?.click(); }
  else if (e.target.id === "inpCsLookupOrder") { e.preventDefault(); void CLICK_BY_ID.btnCsLookupOrder(); }
}

async function boot() {
  readInitialUrlState();
  for (const dlg of document.querySelectorAll("dialog.modal-dialog")) dlg.addEventListener("click", (ev) => { if (ev.target === dlg) closeDialog(dlg.id); });
  /** @type {Array<[string, EventListener]>} */
  const toastEvs = [["mouseenter", pauseToastTimer], ["focusin", pauseToastTimer], ["mouseleave", resumeToastTimer], ["focusout", resumeToastTimer]];
  for (const [ev, fn] of toastEvs) $("toast")?.addEventListener(ev, fn);
  window.addEventListener("scroll", () => { $("topChromeHeader")?.classList.toggle("is-scrolled", window.scrollY > 4); }, { passive: true });
  document.addEventListener("click", (e) => { void handleGlobalClick(e); });
  document.addEventListener("input", handleGlobalInput);
  document.addEventListener("change", (e) => { void handleGlobalChange(e); });
  document.addEventListener("compositionend", (e) => { if (e.target instanceof HTMLInputElement && e.target.id === "inpPeopleSearch") { STATE.peopleSearch = e.target.value; STATE.peoplePage = 1; renderAll(); } });
  document.addEventListener("keydown", handleGlobalKeydown);
  renderAll(); await bootstrapEndpoint();
  let bootedWsSnap = /** @type {import("./adminTypes.d.ts").WorkstationSnapshot | null} */ (null);
  if (isLoopbackOriginPage()) {
    const savedBeforeProbe = localStorageGet(DB_MODE_STORAGE_KEY);
    bootedWsSnap = await probeLoopbackWorkstationStatus(1800, { markOnline: false });
    if (bootedWsSnap) {
      const shouldAlignFreshToProd = !savedBeforeProbe && bootedWsSnap.cloudEnvStage === "prod";
      const shouldHydrateMissingProd = getActiveDbMode() === "prod" && !isAdminAuthed();
      if (shouldAlignFreshToProd || shouldHydrateMissingProd) {
        await trySilentProdHydrateFromWorkstation({ runSelfCheck: false, ensureAutopilot: false, snapOverride: bootedWsSnap });
      }
    }
  }
  connectWorkstationWs(handleWorkstationWsUpdate);
  if (!isAdminAuthed()) { renderAll(); return openModal("authModal", renderAuthModalBody); }
  await runAction(async () => {
    if ((STATE.tab === "product" || STATE.tab === "media") && !STATE.activeProdKey && !STATE.prodDraftRestored) restoreProductDraftLocally({ onlyUnsavedNew: true });
    try {
      await loadTabData(STATE.tab);
    } catch (err) {
      if (
        isLoopbackOriginPage()
        && getActiveDbMode() === "prod"
        && !isAdminAuthed()
        && await trySilentProdHydrateFromWorkstation({ runSelfCheck: false, ensureAutopilot: false, ignoreStoredJwt: true, snapOverride: bootedWsSnap })
      ) {
        await loadTabData(STATE.tab);
      } else {
        throw err;
      }
    }
    if (STATE.tab !== "settings" && !STATE.settings) await loadSettings();
    addLog(`运营总控台已连上云端（${STATE.adminUser}）`); renderAll();
  }, "初始化加载");
  maybeRunAutoLightSelfCheck();
}
if (typeof document !== "undefined") void boot();
