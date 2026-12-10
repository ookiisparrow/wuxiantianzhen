import {
  decodeCsvBytes,
  mapDouyinOrderRows,
  mapDouyinParcelCenterRows,
  mapDouyinRefundRows,
  mapDouyinShippingBillRows,
  parseCsvText,
  parseSpreadsheetBytes,
} from "./douyinCsvParse.js";
import {
  CLOUD_JWT_SESSION_KEY,
  DB_MODE_STORAGE_KEY,
  DEFAULT_CLOUD_API_URL,
  ENDPOINT_SESSION_KEY,
  HHMM_RE,
  JWT_SESSION_KEY,
  NAV_TABS,
  STATE,
  WORKSTATION_HTTP,
  addLog,
  bootstrapEndpoint,
  calcProductEconomics,
  callAdmin,
  callWorkstation,
  connectWorkstationWs,
  copyTextSafe,
  defaultProdDraft,
  downloadBlobFile,
  downloadTextFile,
  encodePairingCode,
  errMsg,
  escHtml,
  fenToYuan,
  formatWorkstationError,
  getActiveDbMode,
  isAdminAuthed,
  isLoopbackOriginPage,
  isValidHttpUrl,
  loadCatalogStudio,
  loadRecruitState,
  loadSettings,
  loadStyleIntoStudio,
  loadSystemHealth,
  loadTabData,
  loadTickets,
  loadWeaversAndReviewers,
  loadWorkstationRiskIncidents,
  localStorageGet,
  localStorageSet,
  parseBoundedInt,
  parseHHMMMinutes,
  pushPairingCodeToExtension,
  refreshLoopbackWorkstationToken,
  refreshOverview,
  resetSensitiveAdminState,
  runWorkstationSelfCheckApi,
  storageGet,
  storageSet,
  syncAdminUserFromToken,
  syncCredentialsToWorkstation,
  WS_TOKEN_STORAGE_KEY,
  workstationHeaders,
  yuanToFenInt,
} from "./f3b3Core.js";
import {
  getActivePart,
  patchProductDerivedUI,
  readyStats,
  renderAll,
  renderAuthModalBody,
  renderCoolingModalBody,
  renderLightboxContent,
  renderOfflineShipModalBody,
  renderPhonePreviewModalBody,
  renderReviewerModalBody,
  renderSafeStockModalBody,
  renderSelfCheckModalBody,
  renderSettlementModalBody,
  renderSpotlightBody,
  renderVideoPickerModalBody,
  renderWeaverDrawerBody,
  renderWorkstationRailOnly,
  renderYarnModalBody,
} from "./f3b3Views.js";

const VALID_TABS = new Set(NAV_TABS.filter((x) => !x.sep).map((x) => x.key));
const TAB_ALIASES = {
  orders: "inbox",
  dispatch: "inbox",
  qc: "inbox",
  catalog: "product",
  studio: "product",
  weavers: "people",
};

let toastTimer = null;
let toastRemainingMs = 0;
let toastStartedAt = 0;
let pendingConfirmAction = null;
let lastDialogTrigger = null;

function hideToast() {
  if (typeof document === "undefined") return;
  clearTimeout(toastTimer);
  toastTimer = null;
  toastRemainingMs = 0;
  document.getElementById("toast")?.classList.remove("show");
}

function scheduleToastHide(ms) {
  clearTimeout(toastTimer);
  toastRemainingMs = Math.max(800, ms);
  toastStartedAt = Date.now();
  toastTimer = setTimeout(hideToast, toastRemainingMs);
}

function pauseToastTimer() {
  if (!toastTimer) return;
  clearTimeout(toastTimer);
  toastTimer = null;
  const elapsed = Date.now() - toastStartedAt;
  toastRemainingMs = Math.max(1200, toastRemainingMs - elapsed);
}

function resumeToastTimer() {
  if (toastTimer || toastRemainingMs <= 0) return;
  const el = document.getElementById("toast");
  if (!el || !el.classList.contains("show")) return;
  scheduleToastHide(toastRemainingMs);
}

function showToast(msg, ms = 3600, opts = {}) {
  if (typeof document === "undefined") return;
  const el = document.getElementById("toast");
  const txt = document.getElementById("toastText");
  if (!el || !txt) return;
  const undoBtn = document.getElementById("toastUndo");
  const closeBtn = document.getElementById("toastCloseBtn");
  const canUndo = Boolean(opts?.canUndo && STATE.lastUndo);
  txt.textContent = String(msg ?? "");
  if (undoBtn) undoBtn.style.display = canUndo ? "" : "none";
  if (closeBtn) closeBtn.style.display = canUndo ? "" : "none";
  el.classList.add("show");
  scheduleToastHide(canUndo ? Math.max(ms, 5200) : ms);
}

function undoLastAction() {
  const u = STATE.lastUndo;
  if (!u) return;
  STATE.lastUndo = null;
  if (u.kind === "round_delete") {
    const part = STATE.prod.parts?.[u.partIdx];
    if (part && Array.isArray(part.rounds)) {
      part.rounds.splice(Math.min(u.idx, part.rounds.length), 0, u.round);
      saveProductDraftLocally();
      renderAll();
      showToast("已恢复刚才删除的那一圈", 2600);
      return;
    }
  }
  hideToast();
}

const PROD_DRAFT_KEY = "wxtz_prod_draft_v1";

function saveProductDraftLocally() {
  try {
    STATE.prodDraftSavedAt = Date.now();
    STATE.prodDraftRestored = false;
    localStorageSet(PROD_DRAFT_KEY, JSON.stringify({
      prod: STATE.prod,
      activeProdKey: STATE.activeProdKey || "",
      savedAt: STATE.prodDraftSavedAt,
    }));
  } catch {}
}

function clearProductDraftLocally() {
  STATE.prodDraftSavedAt = 0;
  STATE.prodDraftRestored = false;
  localStorageSet(PROD_DRAFT_KEY, "");
}

export function restoreProductDraftLocally({ onlyUnsavedNew = false } = {}) {
  try {
    const raw = localStorageGet(PROD_DRAFT_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.prod || typeof parsed.prod !== "object") return false;
    const savedActiveKey = typeof parsed.activeProdKey === "string" ? parsed.activeProdKey : "";
    if (onlyUnsavedNew && savedActiveKey) return false;
    const base = defaultProdDraft();
    const savedProd = parsed.prod;
    STATE.prod = {
      ...base,
      ...savedProd,
      selectedYarns: savedProd.selectedYarns && typeof savedProd.selectedYarns === "object" && Object.keys(savedProd.selectedYarns).length > 0
        ? savedProd.selectedYarns
        : base.selectedYarns,
      parts: Array.isArray(savedProd.parts) && savedProd.parts.length > 0 ? savedProd.parts : base.parts,
    };
    STATE.activeProdKey = savedActiveKey;
    STATE.prodDraftSavedAt = Number(parsed.savedAt) || Date.now();
    STATE.prodDraftRestored = true;
    STATE.prodNameError = "";
    return true;
  } catch {
    return false;
  }
}

function initFreshProductDraft() {
  const fresh = defaultProdDraft();
  const suffix = String(Date.now());
  fresh.skuCode = `TZ-NEW-${suffix.slice(-3)}`;
  fresh.patternId = `pat_new_${suffix.slice(-4)}`;
  fresh.title = "原创手工钩织毛线挂件包包挂饰新品";
  STATE.activeProdKey = "";
  STATE.prod = fresh;
  STATE.prodNameError = "";
}

function maybeAutoRetryBlockedWeaver(userId, weaverNo) {
  if (!STATE.wsOnline) return;
  if (STATE.wsSnapshot?.config?.autoResumeAfterVerify === false) return;
  const details = STATE.wsSnapshot?.lastDispatch?.details;
  if (!Array.isArray(details)) return;
  const wasBlocked = details.some((d) => d.outcome === "blocked" && (d.weaverId === userId || (weaverNo && d.weaverNo === weaverNo)));
  if (!wasBlocked) return;
  const modeMap = { assist: "assist_fill", confirm: "confirm_once", full: "full_auto" };
  const wsMode = modeMap[STATE.mode] || "confirm_once";
  showToast(`地址已同步，正在自动重发 ${weaverNo || userId} 的待发包…`, 4500);
  void callWorkstation("/api/workstation/dispatch", { singleWeaverId: userId, mode: wsMode }, { timeoutMs: 120_000 })
    .then(async () => {
      await refreshOverview();
      safeRenderAll();
    })
    .catch(() => {});
}

function safeRenderAll() {
  if (typeof document !== "undefined" && document.getElementById("appRoot")) {
    renderAll();
  }
}

function openDialog(id) {
  if (typeof document === "undefined") return;
  const dlg = document.getElementById(id);
  if (!dlg) return;
  lastDialogTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (!dlg.open) dlg.showModal();
}

function closeDialog(id) {
  if (typeof document === "undefined") return;
  const dlg = document.getElementById(id);
  if (!dlg || !dlg.open) return;
  dlg.close();
  if (lastDialogTrigger && document.contains(lastDialogTrigger)) {
    lastDialogTrigger.focus();
  }
  lastDialogTrigger = null;
}

function openConfirmDialog({ title, desc, details = [], okLabel = "确认执行", danger = false, onConfirm }) {
  document.getElementById("cfmTitle").textContent = title;
  document.getElementById("cfmDesc").textContent = desc;
  document.getElementById("cfmDetails").innerHTML = details
    .map((d) => `<div class="row-item" style="padding:7px 10px"><span>${escHtml(d.k)}</span><strong>${escHtml(d.v)}</strong></div>`)
    .join("");
  const okBtn = document.getElementById("btnCfmOk");
  okBtn.textContent = okLabel;
  okBtn.className = `btn ${danger ? "btn-danger" : "btn-primary"} btn-sm`;
  pendingConfirmAction = onConfirm;
  openDialog("confirmModal");
}

function syncUrlFromState() {
  try {
    const u = new URL(location.href);
    u.searchParams.set("t", STATE.tab);
    if (STATE.tab === "inbox" && STATE.selectedId) u.searchParams.set("id", STATE.selectedId);
    else u.searchParams.delete("id");
    history.replaceState(null, "", u.toString());
  } catch {}
}

function readInitialUrlState() {
  const sp = new URLSearchParams(location.search);
  const rawTab = sp.get("t");
  const resolvedTab = rawTab ? (TAB_ALIASES[rawTab] || rawTab) : "";
  if (resolvedTab && VALID_TABS.has(resolvedTab)) STATE.tab = resolvedTab;
  const id = sp.get("id");
  if (id) STATE.selectedId = id;
}

async function runAction(fn, label = "") {
  if (STATE.busy) return;
  STATE.busy = true;
  try {
    await fn();
  } catch (err) {
    const msg = errMsg(err);
    showToast(`${label ? `${label}失败：` : ""}${msg}`, 5000);
    addLog(`⚠️ ${label || "操作"}失败：${msg}`);
    if (!isAdminAuthed()) {
      renderAll();
      renderAuthModalBody();
      openDialog("authModal");
    }
  } finally {
    STATE.busy = false;
  }
}

let tabLoadSeq = 0;

async function switchTab(nextTab) {
  if (!VALID_TABS.has(nextTab)) return;
  STATE.tab = nextTab;
  if ((nextTab === "product" || nextTab === "media") && !STATE.activeProdKey && !STATE.prodDraftRestored) {
    restoreProductDraftLocally({ onlyUnsavedNew: true });
  }
  syncUrlFromState();
  renderAll();
  if (!isAdminAuthed()) return;
  const seq = ++tabLoadSeq;
  try {
    await loadTabData(nextTab);
    if (seq === tabLoadSeq) renderAll();
  } catch (err) {
    if (seq !== tabLoadSeq) return;
    const msg = errMsg(err);
    showToast(`加载${nextTab}失败：${msg}`, 5000);
    addLog(`⚠️ 加载${nextTab}失败：${msg}`);
    if (!isAdminAuthed()) {
      renderAll();
      renderAuthModalBody();
      openDialog("authModal");
    }
  }
}

function findTaskById(id) {
  return [...STATE.tasks, ...STATE.resolvedToday].find((t) => t.id === id) || null;
}

function markTaskDoneLocally(task, doneText) {
  STATE.tasks = STATE.tasks.filter((t) => t.id !== task.id);
  STATE.rejectChips.clear();
  delete STATE.kitTrackingById[task.id];
  delete STATE.kitTrackErrorById[task.id];
  const resolved = { ...task, done: true, doneText };
  STATE.resolvedToday.unshift(resolved);
  if (STATE.resolvedToday.length > 30) STATE.resolvedToday.length = 30;
  STATE.selectedId = STATE.tasks[0]?.id || resolved.id;
  syncUrlFromState();
}

async function executeInboxPrimary(task) {
  if (task.kind === "aftersale") {
    const c = task.raw;
    if (c.aftersaleState === "pending_review") {
      await callAdmin("admin.confirmPendingAftersaleRefund", { packageId: c.packageId });
      markTaskDoneLocally(task, "已确认退单并按阶段流转止损");
      addLog(`确认待审退单：${c.externalOrderIds?.[0] || c.packageId}`);
      showToast("已确认退单并按阶段止损");
    } else if (c.aftersaleState === "cancel_pickup_pending") {
      await callAdmin("admin.confirmDouyinPickupCancelled", { packageId: c.packageId, outcome: "cancelled" });
      markTaskDoneLocally(task, "已确认取消在线寄件，成品转入织女余货");
      addLog(`确认撤回在线寄件：${c.packageId}`);
      showToast(`已确认撤件并转余货 ${c.packageId}`);
    } else if (c.aftersaleState === "in_transit_intercept") {
      await callAdmin("admin.resolveInTransitReturn", { packageId: c.packageId, outcome: "return_to_weaver_stock" });
      markTaskDoneLocally(task, "已拦截退回织女余货（100%保留工价）");
      addLog(`在途拦截退回织女余货：${c.packageId}`);
      showToast(`在途包裹 ${c.packageId} 已转织女余货`);
    } else if (c.aftersaleState === "signed_return_pending") {
      await callAdmin("admin.recordDouyinReturnAtStation", { packageId: c.packageId });
      markTaskDoneLocally(task, "退货已到站，已预付 50% 工价并入待重售");
      addLog(`退货到站预付50%：${c.packageId}`);
      showToast(`已登记退货到站 ${c.packageId}`);
    }
  } else if (task.kind === "mp_refund") {
    await callAdmin("admin.resolveRefund", { refundId: task.raw._id, approve: true });
    markTaskDoneLocally(task, "已同意小程序退款并执行打款");
    addLog(`同意小程序退款：${task.raw._id}`);
    showToast(`已同意退款 ${task.raw._id}`);
  } else if (task.kind === "review") {
    await callAdmin("admin.arbitratePhotoReview", { reviewId: task.raw._id, approve: true });
    markTaskDoneLocally(task, "已合格放行，进入待封袋/待发流转");
    addLog(`审照放行：${task.raw._id}`);
    showToast(`已合格放行审照单 ${task.raw._id}`);
  } else if (task.kind === "address_sync") {
    await callAdmin("admin.syncWeaverDoudianAddress", { userId: task.raw.userId, state: "synced" });
    markTaskDoneLocally(task, "抖店地址态已标为 synced");
    addLog(`地址同步：${task.raw.weaverNo || task.raw.userId} -> synced`);
    showToast("已确认地址同步，织女已恢复抖店派单");
    maybeAutoRetryBlockedWeaver(task.raw.userId, task.raw.weaverNo);
  } else if (task.kind === "manual_hold") {
    await callAdmin("admin.reassignManualHold", { packageId: task.raw._id });
    markTaskDoneLocally(task, "已重置回公共派单池改派");
    addLog(`异常包裹改派：${task.raw._id}`);
    showToast(`包裹 ${task.raw._id} 已重放回派单池`);
  } else if (task.kind === "funnel") {
    const { userId, stage, sampleTrackingNo } = task.raw;
    if (stage === "apply_entry") {
      await callAdmin("admin.funnelPassPortfolio", { userId });
      markTaskDoneLocally(task, "旧作初筛已通过，已下发试钩图解");
      addLog(`漏斗 1 通过：${userId}`);
    } else if (stage === "trial_make") {
      await callAdmin("admin.funnelPassTrialPhotos", { userId });
      markTaskDoneLocally(task, "试钩审照已通过，已下发寄样地址");
      addLog(`漏斗 2 通过：${userId}`);
    } else if (stage === "sample_inspect") {
      const shippingModeConfirmed = STATE.pickupChoices.get(userId) || task.pickupChoice || "auto_pickup";
      await callAdmin("admin.funnelSampleInspect", {
        userId,
        trackingNo: sampleTrackingNo || `SAMPLE_${Date.now()}`,
        passed: true,
        shippingModeConfirmed,
      });
      markTaskDoneLocally(task, `实物终验合格（${shippingModeConfirmed}），已发送签约`);
      addLog(`漏斗 3 终验通过：${userId} (${shippingModeConfirmed})`);
    } else if (stage === "wait_capacity") {
      await callAdmin("admin.funnelReleaseWaitCapacity", { userId });
      markTaskDoneLocally(task, "已开闸放行至待签约");
      addLog(`等候池放行：${userId}`);
    } else {
      await callAdmin("admin.funnelApproveContract", { userId });
      markTaskDoneLocally(task, "已正式开通织女资格");
      addLog(`正式开通织女：${userId}`);
    }
    showToast(`已推进候选织女 ${userId}`);
  } else if (task.kind === "starter_kit") {
    const track = String(STATE.kitTrackingById[task.id] || "").trim();
    if (!track) {
      STATE.kitTrackErrorById[task.id] = "请先填写开工套装快递单号后再确认寄出";
      renderAll();
      document.getElementById(`kitTrack_${task.id}`)?.focus();
      return;
    }
    await callAdmin("admin.shipStarterKit", { userId: task.raw.userId, trackingNo: track });
    markTaskDoneLocally(task, `开工套装已寄出（单号 ${track}）`);
    addLog(`寄出新手包：${task.raw.userId} (${track})`);
    showToast(`已标记寄出开工套装 ${track}`);
  } else if (task.kind === "payout") {
    STATE.activeSettleBatchId = task.batchId;
    STATE.settleFailedMap.clear();
    renderSettlementModalBody();
    openDialog("settlementModal");
    return;
  } else if (task.kind === "ticket_alert") {
    await callAdmin("admin.resolveTicket", { ticketId: task.raw._id, reply: "运营待办已确认处理", nextStatus: "resolved" });
    markTaskDoneLocally(task, "已标记工单办结");
    addLog(`办结异常工单：${task.raw._id}`);
    showToast("异常工单已标记办结");
  } else if (task.kind === "manual_sign") {
    const pid = task.raw.packageId || task.raw._id;
    await callAdmin("admin.confirmPackageSigned", { packageId: pid });
    markTaskDoneLocally(task, "已手动确认签收并解冻织女工价");
    addLog(`手动确认签收：${pid}`);
    showToast(`已确认签收 ${pid}`);
  }
  await refreshOverview();
  if (STATE.tasks.length > 0 && !STATE.tasks.some((t) => t.id === STATE.selectedId)) {
    STATE.selectedId = STATE.tasks[0].id;
    syncUrlFromState();
  }
  renderAll();
}

async function executeInboxSecondary(task, isRetakeOnly = false) {
  if (task.kind === "aftersale") {
    const c = task.raw;
    if (c.aftersaleState === "pending_review") {
      await callAdmin("admin.releaseAftersaleHold", { packageId: c.packageId, reason: "运营确认买家撤回/解除待审冻结" });
      markTaskDoneLocally(task, "已解除待审冻结，恢复派单与寄件");
      addLog(`解除待审冻结：${c.packageId}`);
      showToast(`已解除冻结 ${c.packageId}`);
      await refreshOverview();
      renderAll();
      return;
    }
    if (c.aftersaleState === "cancel_pickup_pending") {
      await callAdmin("admin.confirmDouyinPickupCancelled", { packageId: c.packageId, outcome: "already_picked_up" });
      markTaskDoneLocally(task, "已升格为在途拦截并冻结7天结算");
      addLog(`撤件升格在途拦截：${c.packageId}`);
      showToast(`已升格在途拦截 ${c.packageId}`);
      await refreshOverview();
      renderAll();
      return;
    }
    if (c.aftersaleState === "in_transit_intercept") {
      await callAdmin("admin.resolveInTransitReturn", { packageId: c.packageId, outcome: "failed_to_signed_return" });
      markTaskDoneLocally(task, "拦截失败转签收退货（7天结算继续冻结）");
      addLog(`在途拦截失败转签收退货：${c.packageId}`);
      showToast(`已转签收退货跟进 ${c.packageId}`);
      await refreshOverview();
      renderAll();
      return;
    }
  }
  if (task.kind === "mp_refund") {
    await callAdmin("admin.resolveRefund", { refundId: task.raw._id, approve: false });
    markTaskDoneLocally(task, "已驳回小程序退款申请");
    addLog(`驳回小程序退款：${task.raw._id}`);
    showToast(`已驳回退款 ${task.raw._id}`);
    await refreshOverview();
    renderAll();
    return;
  }
  if (task.kind === "review") {
    const chips = STATE.selectedId === task.id ? [...STATE.rejectChips] : [];
    const rejectReason = isRetakeOnly
      ? "照片模糊或角度不全，请补拍清晰正面+侧面成品照"
      : (chips.length ? `工艺待修整：${chips.join("、")}` : "工艺细节需修整重钩");
    await callAdmin("admin.arbitratePhotoReview", {
      reviewId: task.raw._id,
      approve: false,
      rejectPartTags: isRetakeOnly ? ["重拍照片"] : (chips.length ? chips : ["细节返工"]),
      rejectReason,
    });
    markTaskDoneLocally(task, isRetakeOnly ? "已退回仅重拍照片" : `已退回重钩（${chips.join("、") || "常规返工"}）`);
    addLog(`审照退回：${task.raw._id} (${isRetakeOnly ? "重拍" : "重钩"})`);
    showToast(isRetakeOnly ? "已退回仅重拍照片" : "已退回织女重钩");
    await refreshOverview();
    if (STATE.tasks.length > 0 && !STATE.tasks.some((t) => t.id === STATE.selectedId)) {
      STATE.selectedId = STATE.tasks[0].id;
      syncUrlFromState();
    }
    renderAll();
    return;
  }
  if (task.kind === "address_sync") {
    await callAdmin("admin.syncWeaverDoudianAddress", { userId: task.raw.userId, state: "cold_evicted" });
    markTaskDoneLocally(task, "已冷降级 cold_evicted 腾出 500 槽位");
    addLog(`地址冷降级：${task.raw.userId}`);
    showToast("已将织女冷降级腾出槽位");
    await refreshOverview();
    if (STATE.tasks.length > 0 && !STATE.tasks.some((t) => t.id === STATE.selectedId)) {
      STATE.selectedId = STATE.tasks[0].id;
      syncUrlFromState();
    }
    renderAll();
    return;
  }
  if (task.kind === "funnel" && task.raw.stage === "sample_inspect") {
    await callAdmin("admin.funnelSampleInspect", {
      userId: task.raw.userId,
      trackingNo: task.raw.sampleTrackingNo || `SAMPLE_${Date.now()}`,
      passed: false,
    });
    markTaskDoneLocally(task, "实物终验不通过");
    addLog(`漏斗 3 终验不通过：${task.raw.userId}`);
    showToast("已登记实物终验不通过");
    await refreshOverview();
    if (STATE.tasks.length > 0 && !STATE.tasks.some((t) => t.id === STATE.selectedId)) {
      STATE.selectedId = STATE.tasks[0].id;
      syncUrlFromState();
    }
    renderAll();
    return;
  }
  if (task.kind === "payout") {
    const res = await callAdmin("admin.redownloadBankPayoutCsv", { batchId: task.batchId });
    downloadTextFile(`bank_payout_${res.batchId || task.batchId}.csv`, res.csvContent || "");
    addLog(`重下打款 CSV：${task.batchId}`);
    showToast(`已下载批次 ${task.batchId} 打款 CSV`);
    return;
  }
  if (task.kind === "ticket_alert") {
    STATE.csSelectedId = task.raw._id || "";
    await switchTab("cs");
    return;
  }
  // Skip to next task for non-destructive secondary buttons
  const idx = STATE.tasks.findIndex((t) => t.id === task.id);
  if (STATE.tasks.length > 1) {
    STATE.selectedId = STATE.tasks[(idx + 1) % STATE.tasks.length].id;
    syncUrlFromState();
    renderAll();
  }
  showToast("已跳过当前条目，留在待办队列");
}

function buildShipModeObj(code) {
  if (code === "presale_7") return { kind: "presale", days: 7 };
  if (code === "spot_48") return { kind: "spot", hours: 48 };
  if (code === "spot_24") return { kind: "spot", hours: 24 };
  return { kind: "presale", days: 5 };
}

function buildUnifiedCatalogPayload() {
  const p = STATE.prod;
  const skuCode = String(p.skuCode || "").trim();
  const title = String(p.title || "").trim();
  if (!skuCode) throw new Error("请填写款号 SKU Code");
  if (!title) throw new Error("请填写商品标题");
  const yarnBom = Object.entries(p.selectedYarns || {})
    .filter(([, g]) => Number(g) > 0)
    .map(([yarnCode, netWeightG]) => ({ yarnCode, netWeightG: Math.max(1, Math.round(Number(netWeightG))) }));
  if (yarnBom.length === 0) throw new Error("请至少选择一种毛线色号并填写克重");

  const patternId = p.patternId || `pat_${skuCode.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_v1`;
  const partsPayload = (p.parts || []).map((pt) => ({
    partName: String(pt.name || "主体").trim() || "主体",
    steps: (pt.rounds || []).map((rd, idx) => ({
      rowNo: idx + 1,
      text: String(rd.text || `${rd.r || `R${idx + 1}`}`).trim() || `第 ${idx + 1} 圈`,
      stitchCount: Math.max(0, Math.round(Number(rd.sts || 0))),
      ...(rd.note ? { note: String(rd.note).trim() } : {}),
      ...(rd.videoId ? { videoId: String(rd.videoId).trim() } : {}),
    })),
  }));

  const shipMode = buildShipModeObj(p.shipMode);
  const saleType = shipMode.kind === "spot" ? "ready_stock" : "made_to_order";
  const publishAction = ["save_draft", "pause_before_publish", "submit_publish"].includes(p.publishMode)
    ? p.publishMode
    : "save_draft";

  const numOr = (v, fb) => (v === "" || v === null || v === undefined || !Number.isFinite(Number(v)) ? fb : Number(v));

  return {
    patternPayload: {
      _id: patternId,
      skuCode,
      version: 1,
      status: "approved",
      parts: partsPayload,
    },
    publishPayload: {
      skuCode,
      title,
      name: title.slice(0, 40),
      patternId,
      saleType,
      shipMode,
      standardMin: Math.max(10, Math.round(numOr(p.standardMin, 90))),
      yarnBom,
      wasteRateBp: Math.max(0, Math.min(10000, Math.round(numOr(p.wasteRateBp, 1000)))),
      extraAccessoryCostFen: Math.max(0, Math.round(numOr(p.accessoryYuan, 0) * 100)),
      craftFeeFen: Math.max(100, Math.round(numOr(p.craftFeeYuan, 28) * 100)),
      yarnPoolAccrualFen: Math.max(0, Math.round(numOr(p.yarnPoolYuan, 4) * 100)),
      weaverShipShareFen: Math.max(0, Math.round(numOr(p.shipShareYuan, 3) * 100)),
      priceFen: Math.max(100, Math.round(numOr(p.priceYuan, 58) * 100)),
      enableCustomEmbroiderySku: Boolean(p.enableCustom),
      customEmbroideryExtraFen: Math.max(0, Math.round(numOr(p.customExtraYuan, 0) * 100)),
      customCraftBonusFen: Math.max(0, Math.round(numOr(p.customCraftBonusYuan, 0) * 100)),
      isZeroProfitSku: Boolean(p.isZeroProfitSku),
      isCreatorCollab: Boolean(p.isCreatorCollab),
      creatorName: String(p.creatorName || "").trim() || undefined,
      royaltyFen: Math.max(0, Math.round(numOr(p.royaltyYuan, 0) * 100)),
      trafficCommissionBp: Math.max(0, Math.min(10000, Math.round(numOr(p.trafficPct, 0) * 100))),
      templateProductId: String(p.douyinTemplateId || "").trim() || undefined,
      leafCategoryId: String(p.leafCategoryId || "").trim() || undefined,
      publishAction,
    },
  };
}

async function handlePublishProduct(alsoPushDoudian) {
  const { patternPayload, publishPayload } = buildUnifiedCatalogPayload();
  await callAdmin("admin.upsertPattern", patternPayload);
  const res = await callAdmin("admin.publishUnifiedCatalogItem", publishPayload);
  clearProductDraftLocally();
  STATE.activeProdKey = res.style?._id || publishPayload.skuCode || "";
  addLog(`建品落库：${res.style?._id}（安全初始库存 ${res.initialSafeStock ?? 0} 件）`);
  if (alsoPushDoudian) {
    if (!STATE.wsOnline) {
      showToast(`云端与小程序已发布！本机助手离线，请启动 npm run workstation 或下载 .xlsx 上架抖店`, 5000);
    } else {
      await callWorkstation("/api/workstation/create-product", { spec: res.doudianDraftSpec }, { timeoutMs: 120_000 });
      addLog(`已触发本机助手克隆抖店：${res.style?._id}`);
      showToast(`三端落库完成并已提交本机助手克隆抖店（初始安全库存 ${res.initialSafeStock ?? 0} 件）`);
    }
  } else {
    showToast(`云端图解/款式/小程序商品已发布（安全库存 ${res.initialSafeStock ?? 0} 件）`);
  }
  await loadCatalogStudio();
  renderAll();
}

export function buildProductXlsxSpec(publishPayload, safeStockPlan) {
  const skuPlan = safeStockPlan?.[publishPayload.skuCode];
  const initialSafeStock =
    skuPlan && Number.isFinite(Number(skuPlan.totalSafeQty))
      ? Math.max(0, Math.floor(Number(skuPlan.totalSafeQty)))
      : 0;
  const skus = publishPayload.enableCustomEmbroiderySku
    ? [
        { specLabel: "常规款（7天无理由）", skuCode: publishPayload.skuCode, priceFen: publishPayload.priceFen, initialSafeStock },
        {
          specLabel: "纯毛线直绣定制（不可退）",
          skuCode: `${publishPayload.skuCode}-CUST`,
          priceFen: publishPayload.priceFen + Math.max(0, Math.round(Number(publishPayload.customEmbroideryExtraFen || 0))),
          initialSafeStock,
        },
      ]
    : [{ skuCode: publishPayload.skuCode, priceFen: publishPayload.priceFen, initialSafeStock }];
  return {
    skuCode: publishPayload.skuCode,
    templateProductId: publishPayload.templateProductId || "3858030749064233873",
    leafCategoryId: publishPayload.leafCategoryId || "1000005698",
    title: publishPayload.title,
    mainImagePaths: [],
    detailImagePaths: [],
    shipMode: publishPayload.shipMode,
    skus,
    publishAction: publishPayload.publishAction,
  };
}

export async function handleDownloadProductXlsx() {
  const eco = calcProductEconomics();
  if (eco.outOfStockYarns.length > 0) {
    throw new Error(`断色硬拦截：当前 BOM 包含已断色毛线（${eco.outOfStockYarns.join("、")}），禁止导出官方 .xlsx`);
  }
  if (eco.yarnPoolDeficit) {
    throw new Error(`防亏空硬拦截：毛线池划入低于含损实耗线材费（¥${eco.materialCostWithWaste.toFixed(2)}），禁止导出官方 .xlsx`);
  }
  const { publishPayload } = buildUnifiedCatalogPayload();
  const horizonDays = STATE.safeStock.horizonDays || STATE.settings?.dispatch?.douyinHorizonDays || 5;
  const plan = await callAdmin("admin.liveSafeStockPlan", { horizonDays });
  STATE.safeStock.plan = plan;
  const spec = buildProductXlsxSpec(publishPayload, plan);
  let res;
  try {
    res = await fetch(`${WORKSTATION_HTTP}/api/workstation/xlsx/product`, {
      method: "POST",
      headers: workstationHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ spec }),
    });
  } catch (err) {
    throw new Error(formatWorkstationError(err));
  }
  if (!res.ok) throw new Error(`下载官方 .xlsx 失败 (HTTP ${res.status})`);
  const blob = await res.blob();
  downloadBlobFile(`doudian_product_${publishPayload.skuCode}.xlsx`, blob);
  addLog(`已下载抖店建品官方 .xlsx：${publishPayload.skuCode}（安全库存 ${spec.skus[0]?.initialSafeStock ?? 0} 件）`);
  showToast(`已下载 ${publishPayload.skuCode} 抖店官方 .xlsx 建品表`);
}

async function handleSaveAllScheduleSettings() {
  const dispatchStart = String(document.getElementById("cfgDispStart")?.value ?? "").trim();
  const dispatchEnd = String(document.getElementById("cfgDispEnd")?.value ?? "").trim();
  if (!HHMM_RE.test(dispatchStart)) throw new Error("「每日派单开始」格式须为 HH:MM");
  if (!HHMM_RE.test(dispatchEnd)) throw new Error("「每日派单截止」格式须为 HH:MM");
  if (parseHHMMMinutes(dispatchEnd) <= parseHHMMMinutes(dispatchStart)) {
    throw new Error("每日派单截止时间必须晚于开始时间");
  }
  const dispatch = {
    dispatchStart,
    dispatchEnd,
    reviewSlaHours: parseBoundedInt(document.getElementById("cfgRevSla")?.value, "审照超时升运营", 1, 24),
    miniappHorizonDays: parseBoundedInt(document.getElementById("cfgHorMini")?.value, "小程序排队上限", 1, 30),
    douyinHorizonDays: parseBoundedInt(document.getElementById("cfgHorDy")?.value, "抖店预售排队上限", 1, 30),
    cancelFreeHours: parseBoundedInt(document.getElementById("cfgCancelFree")?.value, "无责退单窗", 1, 72),
    stallPingHours: parseBoundedInt(document.getElementById("cfgStallPing")?.value, "队首询问小时", 6, 96),
    stallReclaimHours: parseBoundedInt(document.getElementById("cfgStallReclaim")?.value, "超时收回小时", 1, 48),
    stockClearDays: parseBoundedInt(document.getElementById("cfgClearDays")?.value, "余货提醒天数", 1, 90),
  };
  const yarn = {
    skeinRedeemUnitFen: yuanToFenInt(document.getElementById("cfgSkeinVal")?.value, "每团毛线折算", { minFen: 50, maxFen: 50_000 }),
    minShipSkeins: parseBoundedInt(document.getElementById("cfgMinSkein")?.value, "起发团数", 1, 100),
    shippingFeeInProvFen: yuanToFenInt(document.getElementById("cfgYarnIn")?.value, "省内运费", { minFen: 0, maxFen: 20_000 }),
    shippingFeeCrossProvFen: yuanToFenInt(document.getElementById("cfgYarnOut")?.value, "跨省运费", { minFen: 0, maxFen: 20_000 }),
  };
  const retAdvPct = parseBoundedInt(document.getElementById("cfgRetAdv")?.value, "退货先付比例", 1, 100);
  const returnAddrVal = String(document.getElementById("cfgRetAddr")?.value ?? "").trim();
  const res = await callAdmin("admin.updateSettings", {
    dispatch,
    yarn,
    settlementPolicy: { douyinReturnAdvanceBp: retAdvPct * 100 },
    ...(returnAddrVal ? { warehouse: { returnAddr: returnAddrVal } } : {}),
  });
  if (res?.snapshot) STATE.settings = res.snapshot;
  else await loadSettings();
  addLog("已保存自动规则、退货地址与排产参数");
  showToast("已保存");
  renderAll();
}

async function handleSaveEntitySettings() {
  const legalEntityId = document.getElementById("cfgLegalEntity")?.value === "ltd" ? "ltd" : "sole_prop";
  const oldMchId = String(document.getElementById("cfgOldMch")?.value ?? "").trim();
  const newMchId = String(document.getElementById("cfgNewMch")?.value ?? "").trim();
  const selfShipReimbFen = yuanToFenInt(document.getElementById("cfgSelfShip")?.value, "村镇自寄补贴", { minFen: 0, maxFen: 10_000 });
  const monthlyRevenueTaxAlertFen = yuanToFenInt(document.getElementById("cfgTaxWarn")?.value, "免税提醒阈值", { minFen: 100_000, maxFen: 100_000_000 });
  const taxBrakeFen = yuanToFenInt(document.getElementById("cfgTaxBrake")?.value, "免税刹车线", { minFen: 100_000, maxFen: 100_000_000 });
  const ceilingFen = STATE.settings?.entity?.solePropMonthlyCeilingFen ?? 10_000_000;
  if (monthlyRevenueTaxAlertFen >= taxBrakeFen) throw new Error("免税提醒阈值必须低于免税刹车线");
  if (taxBrakeFen > ceilingFen) throw new Error(`免税刹车线不得超过月免税上限 ¥${fenToYuan(ceilingFen, 0)}`);
  const allowOpenidRebind = Boolean(document.getElementById("cfgOpenidRebind")?.checked);
  const returnAddr = String(document.getElementById("cfgRetAddr")?.value ?? STATE.settings?.warehouse?.returnAddr ?? "").trim();
  if (!returnAddr) throw new Error("退货与考级收样地址不能为空");

  const res = await callAdmin("admin.updateSettings", {
    finance: { legalEntityId, monthlyRevenueTaxAlertFen, taxBrakeFen },
    payment: { oldMchId, newMchId, selfShipReimbFen },
    authMigration: { allowOpenidRebind, allowUnionidRebind: allowOpenidRebind },
    warehouse: { returnAddr },
  });
  if (res?.snapshot) STATE.settings = res.snapshot;
  else await loadSettings();
  await refreshOverview();
  addLog(`已更新主体配置 (${legalEntityId}) 与免税刹车线 ¥${fenToYuan(taxBrakeFen, 0)}`);
  showToast("主体迁移、免税阈值与退货址已保存并即时同步顶栏");
  renderAll();
}

export async function handleDispatchWave(waveKind, singleWeaverId, explicitWeaverIds) {
  const rs = readyStats();
  if (waveKind === "sync_all") {
    const res = await callWorkstation("/api/workstation/sync-orders", { pullOnly: true }, { timeoutMs: 120_000 });
    await callWorkstation("/api/workstation/reconcile", {}, { timeoutMs: 120_000 });
    await refreshOverview();
    const o = res?.orders;
    addLog(`一键同步完成：订单 ${o?.ordersCount ?? 0}，售后 ${o?.aftersalesCount ?? 0}，包裹与运费已对账`);
    showToast(`同步完成：订单 ${o?.ordersCount ?? 0} / 售后 ${o?.aftersalesCount ?? 0}，包裹与运费已更新`);
    renderAll();
    return;
  }
  if (waveKind === "readonly") {
    const res = await callWorkstation("/api/workstation/sync-readonly", {}, { timeoutMs: 120_000 });
    addLog(`6 页只读巡检完成：品 ${res?.products?.length ?? 0} / 址 ${res?.addressBook?.normalAddressCount ?? 0}`);
    showToast("本机工作站 6 页只读巡检完成");
    renderAll();
    return;
  }
  if (waveKind === "sync") {
    const res = await callWorkstation("/api/workstation/sync-orders", { pullOnly: true }, { timeoutMs: 120_000 });
    await refreshOverview();
    const o = res?.orders;
    addLog(`进单滤退同步完成：订单 ${o?.ordersCount ?? 0}，有效售后 ${o?.aftersalesCount ?? 0}`);
    showToast(`进单滤退同步完成（订单 ${o?.ordersCount ?? 0} / 售后 ${o?.aftersalesCount ?? 0}）`);
    renderAll();
    return;
  }
  if (waveKind === "reconcile") {
    await callWorkstation("/api/workstation/reconcile", {}, { timeoutMs: 120_000 });
    await refreshOverview();
    addLog("本机工作站包裹与运费对账完成");
    showToast("包裹与运费对账完成");
    renderAll();
    return;
  }
  const isUrgentWave = waveKind === "dispatch_urgent";
  const isBlockedRetry = waveKind === "dispatch_blocked_retry";
  const retryWeaverIds = isBlockedRetry && Array.isArray(explicitWeaverIds)
    ? explicitWeaverIds.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  const urgentWeaverIds = isUrgentWave ? rs.urgentWeaverIds : [];
  if (isUrgentWave && urgentWeaverIds.length === 0) {
    showToast("当前没有临期加急待发织女，无需发件");
    return;
  }
  if (isBlockedRetry && retryWeaverIds.length === 0) {
    showToast("没有需要重发的被拦织女");
    return;
  }
  // Dispatch operations
  if (!STATE.wsOnline) {
    if (singleWeaverId) {
      STATE.offlineShipWeaverId = singleWeaverId;
      renderOfflineShipModalBody();
      openDialog("offlineShipModal");
    } else {
      STATE.showWeaverRows = true;
      renderAll();
      showToast("本机助手离线：已展开每位织女的手工复制发件三件套");
    }
    return;
  }
  const modeMap = { assist: "assist_fill", confirm: "confirm_once", full: "full_auto" };
  const wsMode = modeMap[STATE.mode] || "confirm_once";
  const dispatchPayload = {
    ...(singleWeaverId ? { singleWeaverId } : {}),
    ...(isUrgentWave ? { urgentOnly: true, weaverIds: urgentWeaverIds } : {}),
    ...(isBlockedRetry ? { weaverIds: retryWeaverIds } : {}),
    mode: wsMode,
  };
  const runNow = async () => {
    const res = await callWorkstation("/api/workstation/dispatch", dispatchPayload, { timeoutMs: 120_000 });
    await refreshOverview();
    const blocked = Number(res?.blockedExceptions || 0);
    const doneW = Number(res?.dispatchedWeavers || 0);
    const waybills = Number(res?.capturedWaybills || 0);
    const firstReason = res?.details?.find((d) => d.outcome === "blocked")?.reason;
    const summary = blocked > 0
      ? `发件波次完成：成功 ${doneW} 人 / 拦截 ${blocked} 项${firstReason ? `（${firstReason}）` : ""}`
      : `发件波次完成：成功 ${doneW} 人，回读运单 ${waybills} 笔（${wsMode}）`;
    addLog(summary);
    showToast(summary, blocked > 0 ? 6000 : 3600);
    safeRenderAll();
  };
  if (STATE.mode === "full") {
    await runNow();
    return;
  }
  openConfirmDialog({
    title: singleWeaverId
      ? "确认单发该织女待发包"
      : isUrgentWave
        ? `确认先发临期加急（${rs.urgentPkgs} 包）`
        : `确认一键发全部（${rs.totalPkgs} 包）`,
    desc: `将通过本机电脑助手（${wsMode} 档位）逐位切换抖店发件人并预约上门取件。`,
    details: [
      {
        k: "本次范围",
        v: singleWeaverId
          ? `织女 ${singleWeaverId}`
          : isUrgentWave
            ? `${urgentWeaverIds.length} 位临期织女 · ${rs.urgentPkgs} 包`
            : `${rs.weavers} 位织女 · ${rs.totalPkgs} 包`,
      },
      { k: "执行档位", v: STATE.mode === "assist" ? "仅填单停在确认前" : "确认后自动发件" },
    ],
    okLabel: "立即启动波次",
    onConfirm: () => runAction(runNow, "发件波次"),
  });
}

async function handleWorkstationDriverSync(driver) {
  const res = await callAdmin("admin.updateSettings", { doudian: { driver } });
  if (res?.snapshot) STATE.settings = res.snapshot;
  if (STATE.wsOnline) {
    try {
      await callWorkstation("/api/workstation/config", { channelDriver: driver });
    } catch {}
  }
  addLog(`切换抖店通道驱动：${driver}`);
  showToast(`抖店自动化通道已切换为 ${driver}`);
  renderAll();
}

async function handleCsvFileSelection(inputEl) {
  const file = inputEl.files?.[0];
  if (!file) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (inputEl.id === "csvOrderFile") {
    const parsed = mapDouyinOrderRows(parseCsvText(decodeCsvBytes(bytes)));
    if (parsed.errors.length) throw new Error(parsed.errors.slice(0, 2).join("；"));
    STATE.csvOrderRows = parsed.rows;
    STATE.csvOrderFileName = file.name;
    showToast(`已解析订单表 ${parsed.rows.length} 行`);
  } else if (inputEl.id === "csvRefundFile") {
    const parsed = mapDouyinRefundRows(parseCsvText(decodeCsvBytes(bytes)));
    if (parsed.errors.length) throw new Error(parsed.errors.slice(0, 2).join("；"));
    STATE.csvRefundRows = parsed.rows;
    STATE.csvClosedRefundExternalIds = parsed.closedRefundExternalIds || [];
    STATE.csvRefundFileName = file.name;
    STATE.csvZeroRefund = false;
    const closedHint = STATE.csvClosedRefundExternalIds.length ? `，关闭撤回 ${STATE.csvClosedRefundExternalIds.length} 单` : "";
    showToast(`已解析退单表 ${parsed.rows.length} 行${closedHint}`);
  } else if (inputEl.id === "csvLogFile") {
    const table = await parseSpreadsheetBytes(bytes);
    const parsed = mapDouyinParcelCenterRows(table);
    if (parsed.errors.length) throw new Error(parsed.errors.slice(0, 2).join("；"));
    STATE.csvLogRows = parsed.rows;
    STATE.csvLogFileName = file.name;
    showToast(`已解析包裹中心 ${parsed.rows.length} 单（合并重复 ${parsed.mergedDuplicatesCount} 行）`);
  } else if (inputEl.id === "csvBillFile") {
    const table = await parseSpreadsheetBytes(bytes);
    const parsed = mapDouyinShippingBillRows(table);
    if (parsed.errors.length) throw new Error(parsed.errors.slice(0, 2).join("；"));
    STATE.csvBills = parsed.bills;
    STATE.csvBillFileName = file.name;
    showToast(`已解析在线寄件账单 ${parsed.bills.length} 笔明细`);
  }
  renderAll();
}

export async function performAdminLogout() {
  STATE.authEpoch++;
  tabLoadSeq++;
  const hadWsOnline = STATE.wsOnline;
  storageSet(JWT_SESSION_KEY, "");
  storageSet(CLOUD_JWT_SESSION_KEY, "");
  resetSensitiveAdminState();
  syncAdminUserFromToken();
  closeDialog("authModal");
  showToast("已锁屏退出运营后台");
  safeRenderAll();
  if (hadWsOnline || STATE.workstationToken) {
    void callWorkstation("/api/workstation/config", { cloudAdminToken: "" }, { timeoutMs: 2000 }).catch(() => {});
  }
}

const CSV_UPLOAD_CHUNK_SIZE = 250;

export function chunkRows(rows, size = CSV_UPLOAD_CHUNK_SIZE) {
  const list = Array.isArray(rows) ? rows : [];
  const limit = Number.isFinite(Number(size)) && Number(size) >= 1 ? Math.floor(Number(size)) : CSV_UPLOAD_CHUNK_SIZE;
  if (list.length === 0) return [];
  const chunks = [];
  for (let i = 0; i < list.length; i += limit) {
    chunks.push(list.slice(i, i + limit));
  }
  return chunks;
}

function buildMatchingRefundSubset(orderChunk, refundsByExtId, maxRows) {
  if (!orderChunk.length || refundsByExtId.size === 0) return [];
  const out = [];
  const seen = new Set();
  for (const ord of orderChunk) {
    for (const id of [ord?.externalOrderId, ord?.parentExternalOrderId]) {
      const key = String(id ?? "").trim();
      if (!key) continue;
      const matches = refundsByExtId.get(key);
      if (!matches) continue;
      for (const rr of matches) {
        if (seen.has(rr)) continue;
        seen.add(rr);
        out.push(rr);
        if (out.length >= maxRows) return out;
      }
    }
  }
  return out;
}

function partitionRefundsForFirstChunk(firstOrderChunk, allRefundRows, chunkSize) {
  if (allRefundRows.length <= chunkSize || !firstOrderChunk.length) return allRefundRows;
  const firstOrderIds = new Set();
  for (const ord of firstOrderChunk) {
    const ext = String(ord?.externalOrderId ?? "").trim();
    const par = String(ord?.parentExternalOrderId ?? "").trim();
    if (ext) firstOrderIds.add(ext);
    if (par) firstOrderIds.add(par);
  }
  const matched = [];
  const rest = [];
  for (const rr of allRefundRows) {
    const ext = String(rr?.externalOrderId ?? "").trim();
    if (ext && firstOrderIds.has(ext)) matched.push(rr);
    else rest.push(rr);
  }
  return [...matched, ...rest];
}

export async function commitCsvStep12() {
  const orderRows = Array.isArray(STATE.csvOrderRows) ? STATE.csvOrderRows : [];
  const hasOrders = orderRows.length > 0;
  const hasActiveRefunds = Array.isArray(STATE.csvRefundRows) && STATE.csvRefundRows.length > 0;
  const hasClosedRefunds = Array.isArray(STATE.csvClosedRefundExternalIds) && STATE.csvClosedRefundExternalIds.length > 0;
  if (!hasOrders && !hasActiveRefunds && !hasClosedRefunds) {
    throw new Error("请先上传抖店订单表或退单表 CSV（或载入测试订单）");
  }
  const refundRowsPayload = STATE.csvRefundRows !== undefined
    ? STATE.csvRefundRows
    : (hasClosedRefunds ? [] : undefined);
  const allRefundRows = Array.isArray(refundRowsPayload) ? refundRowsPayload : [];
  const allClosedIds = hasClosedRefunds ? STATE.csvClosedRefundExternalIds : [];

  const orderChunks = chunkRows(orderRows, CSV_UPLOAD_CHUNK_SIZE);
  const orderedRefundRows = partitionRefundsForFirstChunk(orderChunks[0] ?? [], allRefundRows, CSV_UPLOAD_CHUNK_SIZE);
  const refundChunks = chunkRows(orderedRefundRows, CSV_UPLOAD_CHUNK_SIZE);
  const closedChunks = chunkRows(allClosedIds, CSV_UPLOAD_CHUNK_SIZE);

  const chunk0ConfirmZero = refundRowsPayload !== undefined
    ? allRefundRows.length === 0
    : Boolean(STATE.csvZeroRefund);

  const firstPreviewPayload = {
    orderRows: orderChunks[0] ?? [],
    ...(refundRowsPayload !== undefined ? { refundRows: refundChunks[0] ?? [] } : {}),
    confirmZeroRefundsToday: chunk0ConfirmZero,
  };
  const preview = await callAdmin("admin.previewDouyinCsv", firstPreviewPayload);
  if (!preview || preview.valid === false) {
    const reasons = Array.isArray(preview?.blockingErrors) && preview.blockingErrors.length > 0
      ? preview.blockingErrors.slice(0, 3).join("；")
      : "CSV 预检未通过，请核对文件后重试";
    throw new Error(reasons);
  }
  let totalValidOrders = Number(preview.validOrderCount ?? preview.newOrderCount ?? (orderChunks[0]?.length ?? 0));
  for (let i = 1; i < orderChunks.length; i++) {
    const pRes = await callAdmin("admin.previewDouyinCsv", {
      orderRows: orderChunks[i],
      refundRows: [],
      confirmZeroRefundsToday: true,
    });
    if (!pRes || pRes.valid === false) {
      const reasons = Array.isArray(pRes?.blockingErrors) && pRes.blockingErrors.length > 0
        ? pRes.blockingErrors.slice(0, 3).join("；")
        : `第 ${i + 1} 批订单 CSV 预检未通过，请核对文件后重试`;
      throw new Error(reasons);
    }
    totalValidOrders += Number(pRes.validOrderCount ?? pRes.newOrderCount ?? orderChunks[i].length);
  }
  for (let j = 1; j < refundChunks.length; j++) {
    const pRes = await callAdmin("admin.previewDouyinCsv", {
      orderRows: [],
      refundRows: refundChunks[j],
      confirmZeroRefundsToday: true,
    });
    if (!pRes || pRes.valid === false) {
      const reasons = Array.isArray(pRes?.blockingErrors) && pRes.blockingErrors.length > 0
        ? pRes.blockingErrors.slice(0, 3).join("；")
        : `第 ${j + 1} 批退单 CSV 预检未通过，请核对文件后重试`;
      throw new Error(reasons);
    }
  }

  const refundsByExtId = new Map();
  for (const rr of orderedRefundRows) {
    const ext = String(rr?.externalOrderId ?? "").trim();
    if (!ext) continue;
    const list = refundsByExtId.get(ext);
    if (list) list.push(rr);
    else refundsByExtId.set(ext, [rr]);
  }

  const dispatchNowTs = STATE.csvAutoDispatchNow ? Date.now() : undefined;
  const firstClosedChunk = closedChunks[0] ?? [];
  const firstCommit = await callAdmin("admin.commitDouyinCsv", {
    ...firstPreviewPayload,
    ...(firstClosedChunk.length > 0 ? { closedRefundExternalIds: firstClosedChunk } : {}),
    ...(dispatchNowTs !== undefined ? { dispatchableAtMs: dispatchNowTs } : {}),
    autoDispatchNow: STATE.csvAutoDispatchNow,
  });

  const committed = {
    ...(firstCommit || {}),
    createdPackages: Number(firstCommit?.createdPackages ?? 0),
    mergedOrders: Number(firstCommit?.mergedOrders ?? 0),
    cancelledPreMake: Number(firstCommit?.cancelledPreMake ?? 0),
    cancelledInMake: Number(firstCommit?.cancelledInMake ?? 0),
    autoUnfrozenCount: Number(firstCommit?.autoUnfrozenCount ?? 0),
    autoDispatchedCount: Number(firstCommit?.autoDispatchedCount ?? 0),
  };
  const accumulateCommit = (res) => {
    if (!res) return;
    committed.createdPackages += Number(res.createdPackages ?? 0);
    committed.mergedOrders += Number(res.mergedOrders ?? 0);
    committed.cancelledPreMake += Number(res.cancelledPreMake ?? 0);
    committed.cancelledInMake += Number(res.cancelledInMake ?? 0);
    committed.autoUnfrozenCount += Number(res.autoUnfrozenCount ?? 0);
    committed.autoDispatchedCount += Number(res.autoDispatchedCount ?? 0);
  };

  for (let i = 1; i < orderChunks.length; i++) {
    const matchedRefunds = buildMatchingRefundSubset(orderChunks[i], refundsByExtId, CSV_UPLOAD_CHUNK_SIZE);
    const chunkRes = await callAdmin("admin.commitDouyinCsv", {
      orderRows: orderChunks[i],
      refundRows: matchedRefunds,
      confirmZeroRefundsToday: true,
      ...(dispatchNowTs !== undefined ? { dispatchableAtMs: dispatchNowTs } : {}),
      autoDispatchNow: STATE.csvAutoDispatchNow,
    });
    accumulateCommit(chunkRes);
  }
  for (let j = 1; j < refundChunks.length; j++) {
    const extraRes = await callAdmin("admin.commitDouyinCsv", {
      orderRows: [],
      refundRows: refundChunks[j],
      confirmZeroRefundsToday: true,
    });
    accumulateCommit(extraRes);
  }
  for (let k = 1; k < closedChunks.length; k++) {
    const extraRes = await callAdmin("admin.commitDouyinCsv", {
      orderRows: [],
      refundRows: [],
      closedRefundExternalIds: closedChunks[k],
      confirmZeroRefundsToday: true,
    });
    accumulateCommit(extraRes);
  }

  const unfrozenPart = committed.autoUnfrozenCount ? ` · 解冻撤回 ${committed.autoUnfrozenCount} 笔` : "";
  const autoDispPart = committed.autoDispatchedCount ? ` · 即时派单 ${committed.autoDispatchedCount} 包` : "";
  STATE.csvStep12Summary = `预检通过 ${totalValidOrders} 行 · 正式建包 ${committed.createdPackages} 个 · 同买家合单 ${committed.mergedOrders} 笔 · 拦退 ${committed.cancelledPreMake} 笔${unfrozenPart}${autoDispPart}`;
  addLog(`离线 CSV 导入：建包 ${committed.createdPackages} / 合单 ${committed.mergedOrders}`);
  showToast(STATE.csvStep12Summary);
  await refreshOverview();
  safeRenderAll();
  return { preview: { ...preview, validOrderCount: totalValidOrders }, committed };
}

export async function commitCsvStep3() {
  const rows = Array.isArray(STATE.csvLogRows) ? STATE.csvLogRows : [];
  if (!rows.length) throw new Error("请先上传包裹中心导出表 (.xlsx / .csv)");
  const chunks = chunkRows(rows, CSV_UPLOAD_CHUNK_SIZE);
  const total = {
    pickupScheduledUpdated: 0,
    shippedUpdated: 0,
    signedUpdated: 0,
    mergedDuplicatesCount: 0,
    notFoundIds: [],
  };
  for (const chunk of chunks) {
    const res = await callAdmin("admin.importDouyinLogistics", { rows: chunk });
    total.pickupScheduledUpdated += Number(res?.pickupScheduledUpdated ?? 0);
    total.shippedUpdated += Number(res?.shippedUpdated ?? 0);
    total.signedUpdated += Number(res?.signedUpdated ?? 0);
    total.mergedDuplicatesCount += Number(res?.mergedDuplicatesCount ?? 0);
    if (Array.isArray(res?.notFoundIds)) total.notFoundIds.push(...res.notFoundIds);
  }
  STATE.csvStep3Summary = `待揽收 ${total.pickupScheduledUpdated} 单 · 实揽发货 ${total.shippedUpdated} 单 · 签收 ${total.signedUpdated} 单`;
  addLog(`包裹中心回导：实揽 ${total.shippedUpdated} / 签收 ${total.signedUpdated}`);
  showToast(STATE.csvStep3Summary);
  await refreshOverview();
  safeRenderAll();
  return total;
}

export async function commitCsvStep4() {
  const bills = Array.isArray(STATE.csvBills) ? STATE.csvBills : [];
  if (!bills.length) throw new Error("请先上传在线寄件运费账单 (.xlsx / .csv)");
  const chunks = chunkRows(bills, CSV_UPLOAD_CHUNK_SIZE);
  const total = {
    updatedCount: 0,
    notFoundTrackingNos: [],
    casConflictTrackingNos: [],
  };
  for (const chunk of chunks) {
    const res = await callAdmin("admin.reconcileDouyinShippingBills", { bills: chunk });
    total.updatedCount += Number(res?.updatedCount ?? 0);
    if (Array.isArray(res?.notFoundTrackingNos)) total.notFoundTrackingNos.push(...res.notFoundTrackingNos);
    if (Array.isArray(res?.casConflictTrackingNos)) total.casConflictTrackingNos.push(...res.casConflictTrackingNos);
  }
  STATE.csvStep4Summary = `对账回填运费 ${total.updatedCount} 单 · 未命中 ${total.notFoundTrackingNos.length} 单`;
  addLog(`运费账单对账：更新 ${total.updatedCount} 单`);
  showToast(STATE.csvStep4Summary);
  await refreshOverview();
  safeRenderAll();
  return total;
}

export function buildCourierClaimPayload({ refundId, isBad, rawYuan, claimRefNo }) {
  const trimmedRef = String(claimRefNo ?? "").trim();
  if (isBad) {
    return { refundId, writeOff: true, ...(trimmedRef ? { claimRefNo: trimmedRef } : {}) };
  }
  if (!trimmedRef) {
    throw new Error("登记快递理赔到账须填写理赔单号");
  }
  return {
    refundId,
    claimedFen: yuanToFenInt(rawYuan, "实收赔付元", { minFen: 1, maxFen: 1_000_000 }),
    claimRefNo: trimmedRef,
  };
}

async function handleGlobalClick(e) {
  if (STATE.manualMenuOpen && !e.target.closest("#manualMenuPopover, [data-toggle-manual-menu]")) {
    STATE.manualMenuOpen = false;
    renderWorkstationRailOnly();
  }
  const btn = e.target.closest("button, [data-tab]");
  if (!btn) return;

  // Toast undo / close
  if (btn.id === "toastUndo") {
    undoLastAction();
    return;
  }
  if (btn.id === "toastCloseBtn") {
    hideToast();
    return;
  }

  // Dialog close buttons
  if (btn.id === "btnCloseLb" || btn.id === "btnLbBack") return closeDialog("lightbox");
  if (btn.id === "btnCloseCool") return closeDialog("coolingModal");
  if (btn.id === "btnCloseCfm" || btn.id === "btnCfmCancel") {
    pendingConfirmAction = null;
    return closeDialog("confirmModal");
  }
  if (btn.id === "btnCfmOk") {
    const fn = pendingConfirmAction;
    pendingConfirmAction = null;
    closeDialog("confirmModal");
    if (typeof fn === "function") await fn();
    return;
  }
  if (btn.id === "btnCloseAuth") return closeDialog("authModal");
  if (btn.id === "btnCloseSafeStock" || btn.id === "btnSsCancel") return closeDialog("safeStockModal");
  if (btn.id === "btnCloseOffShip" || btn.id === "btnOffShipCancel") return closeDialog("offlineShipModal");
  if (btn.id === "btnCloseSettle" || btn.id === "btnSettleCancel") return closeDialog("settlementModal");
  if (btn.id === "btnCloseRevModal" || btn.id === "btnRevCancel") return closeDialog("reviewerModal");
  if (btn.id === "btnCloseVidPick" || btn.id === "btnVidPickDone") return closeDialog("videoPickerModal");
  if (btn.id === "btnCloseSelfCheck") return closeDialog("selfCheckModal");
  if (btn.id === "btnCloseSpotlight") return closeDialog("spotlightModal");
  if (btn.id === "btnCloseYarnModal") return closeDialog("yarnModal");
  if (btn.id === "btnClosePhonePreview") return closeDialog("phonePreviewModal");
  if (btn.id === "btnCloseWeaverDrawer") return closeDialog("weaverDrawerModal");

  // Spotlight open & actions
  if (btn.id === "btnOpenSpotlight") {
    STATE.spotlightQuery = "";
    STATE.spotlightLookupCard = null;
    renderSpotlightBody();
    openDialog("spotlightModal");
    const inp = document.getElementById("spotlightInput");
    if (inp) { inp.value = ""; inp.focus(); }
    return;
  }
  if (btn.hasAttribute("data-spot-lookup")) {
    const externalOrderId = String(btn.getAttribute("data-spot-lookup") || "").trim();
    if (!externalOrderId) return;
    await runAction(async () => {
      STATE.spotlightLookupCard = await callAdmin("admin.lookupOrderFulfillmentCard", { externalOrderId });
      renderSpotlightBody();
    }, "查订单进度");
    return;
  }
  if (btn.hasAttribute("data-spot-nav")) {
    const [tab, sec] = String(btn.getAttribute("data-spot-nav") || "").split(":");
    closeDialog("spotlightModal");
    if (sec) STATE.settingsSection = sec;
    if (tab) await switchTab(tab);
    return;
  }
  if (btn.hasAttribute("data-spot-task")) {
    const tid = btn.getAttribute("data-spot-task") || "";
    closeDialog("spotlightModal");
    STATE.inboxFilter = "all";
    if (tid) STATE.selectedId = tid;
    await switchTab("inbox");
    return;
  }
  if (btn.hasAttribute("data-spot-weaver")) {
    const uid = btn.getAttribute("data-spot-weaver") || "";
    closeDialog("spotlightModal");
    if (!STATE.weavers?.length) await runAction(() => loadWeaversAndReviewers(), "加载织女");
    STATE.activeDrawerWeaverId = uid;
    renderWeaverDrawerBody();
    openDialog("weaverDrawerModal");
    return;
  }

  // Yarn modal / Phone preview modal / Weaver drawer
  if (btn.id === "btnOpenYarnModal") {
    renderYarnModalBody();
    openDialog("yarnModal");
    return;
  }
  if (btn.id === "btnOpenPhonePreview") {
    renderPhonePreviewModalBody();
    openDialog("phonePreviewModal");
    return;
  }
  if (btn.id === "btnPrevRoleToggle") {
    STATE.previewRole = STATE.previewRole === "weaver" ? "buyer" : "weaver";
    renderPhonePreviewModalBody();
    return;
  }
  if (btn.hasAttribute("data-open-weaver-drawer")) {
    STATE.activeDrawerWeaverId = btn.getAttribute("data-open-weaver-drawer") || "";
    renderWeaverDrawerBody();
    openDialog("weaverDrawerModal");
    return;
  }

  // Manual popover, inbox filter pills, inline copy, open ticket
  if (btn.hasAttribute("data-toggle-manual-menu")) {
    STATE.manualMenuOpen = !STATE.manualMenuOpen;
    renderWorkstationRailOnly();
    return;
  }
  if (btn.hasAttribute("data-inbox-filter")) {
    STATE.inboxFilter = btn.getAttribute("data-inbox-filter") || "all";
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-copy-inline")) {
    const txt = btn.getAttribute("data-copy-inline") || "";
    const ok = await copyTextSafe(txt);
    if (ok) {
      const orig = btn.dataset.origLabel || btn.textContent || "复制";
      btn.dataset.origLabel = orig;
      btn.textContent = "✓ 已复制";
      setTimeout(() => {
        if (document.contains(btn)) btn.textContent = orig;
      }, 1200);
    } else {
      showToast("复制失败，请手动选中复制");
    }
    return;
  }
  if (btn.hasAttribute("data-open-ticket")) {
    STATE.csSelectedId = btn.getAttribute("data-open-ticket") || "";
    STATE.csViewMode = "tickets";
    await switchTab("cs");
    return;
  }

  // Settings sidebar section & physical iOS boolean toggles
  if (btn.hasAttribute("data-settings-sec")) {
    const sec = btn.getAttribute("data-settings-sec") || "auto";
    STATE.settingsSection = sec;
    STATE.tab = "settings";
    renderAll();
    if (isAdminAuthed()) {
      await runAction(async () => {
        await loadTabData("settings");
        renderAll();
      }, "加载设置");
    } else if (sec === "device" && STATE.wsOnline) {
      await loadWorkstationRiskIncidents();
      renderAll();
    }
    return;
  }
  if (btn.hasAttribute("data-refresh-risk-incidents")) {
    if (!STATE.wsOnline) {
      showToast("连接本地电脑助手后可查看历史验证记录");
      return;
    }
    const p = loadWorkstationRiskIncidents();
    renderAll();
    await p;
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-copy-risk-incident")) {
    const incId = btn.getAttribute("data-copy-risk-incident") || "";
    const inc = (STATE.wsRiskIncidents || []).find((x) => x.incidentId === incId);
    if (!inc) {
      showToast("未找到该条风控诊断记录，请先刷新");
      return;
    }
    const ok = await copyTextSafe(JSON.stringify(inc, null, 2));
    showToast(ok ? "已复制风控诊断记录，可直接发给技术排查" : "复制失败，请手动选中复制");
    return;
  }
  if (btn.hasAttribute("data-ws-bool")) {
    const key = btn.getAttribute("data-ws-bool") || "";
    if (!key) return;
    if (!STATE.wsOnline) {
      showToast("本机电脑助手未连接，无法修改自动开关");
      return;
    }
    const curChecked = btn.getAttribute("aria-checked") === "true";
    const nextVal = !curChecked;
    await runAction(async () => {
      const snap = await callWorkstation("/api/workstation/config", { [key]: nextVal });
      if (snap && typeof snap === "object" && "running" in snap) STATE.wsSnapshot = snap;
      showToast(nextVal ? "已开启" : "已关闭", 2200);
      renderAll();
    }, "保存开关");
    return;
  }

  if (btn.closest("#manualMenuPopover") && !btn.hasAttribute("data-toggle-manual-menu")) {
    STATE.manualMenuOpen = false;
  }

  // Copy helper
  if (btn.hasAttribute("data-copy-txt")) {
    const txt = btn.getAttribute("data-copy-txt") || "";
    const lbl = btn.getAttribute("data-copy-lbl") || "内容";
    const ok = await copyTextSafe(txt);
    showToast(ok ? `已复制${lbl}` : `复制失败，请手动选中复制`);
    return;
  }

  // Toast hint buttons (e.g. stitch video preview)
  if (btn.hasAttribute("data-say")) {
    showToast(btn.getAttribute("data-say") || "");
    return;
  }

  // One-click Test DB / Live Cloud DB switcher (unified local entry)
  if (btn.hasAttribute("data-switch-db")) {
    const targetMode = btn.getAttribute("data-switch-db");
    if (!isLoopbackOriginPage()) return;
    if (targetMode === getActiveDbMode() && isAdminAuthed()) {
      showToast(targetMode === "cloud" ? "当前已在「线上真实库」" : "当前已在「本机测试库」");
      return;
    }
    await runAction(async () => {
      const prevMode = getActiveDbMode();
      if (prevMode === "cloud" && STATE.adminToken) {
        storageSet(CLOUD_JWT_SESSION_KEY, STATE.adminToken);
      }
      STATE.authEpoch++;
      tabLoadSeq++;
      STATE.selfCheckReport = null;
      STATE.selfCheckError = "";
      STATE.autoSelfCheckTriggered = false;
      localStorageSet(DB_MODE_STORAGE_KEY, targetMode === "cloud" ? "cloud" : "local");

      if (targetMode === "local") {
        let localUrl = STATE.localDevApiUrl;
        let localTok = STATE.localDevAdminToken;
        if (!localUrl || !localTok) {
          const r = await fetch("/__dev/bootstrap");
          if (r.ok) {
            const info = await r.json();
            if (info?.apiUrl) localUrl = info.apiUrl;
            if (info?.adminToken) localTok = info.adminToken;
            STATE.localDevApiUrl = localUrl;
            STATE.localDevAdminToken = localTok;
          }
        }
        resetSensitiveAdminState();
        STATE.endpointUrl = localUrl || `${location.origin}/wxtz-api`;
        STATE.adminToken = localTok || "";
        storageSet(ENDPOINT_SESSION_KEY, STATE.endpointUrl);
        storageSet(JWT_SESSION_KEY, STATE.adminToken);
        syncAdminUserFromToken();
        STATE.autoSelfCheckTriggered = true;
        await refreshLoopbackWorkstationToken(true);
        await syncCredentialsToWorkstation();
        await loadTabData(STATE.tab);
        if (STATE.tab !== "settings" && !STATE.settings) await loadSettings();
        addLog("已切换至「本机测试库」（演练环境）");
        showToast("已切换至「测试库」（不影响真实店铺）");
        renderAll();
        if (STATE.wsOnline) void triggerSelfCheck("light", false);
        else STATE.autoSelfCheckTriggered = false;
        return;
      }

      // Switch to Live CloudBase DB
      const cloudUrl = STATE.cloudApiUrl || DEFAULT_CLOUD_API_URL;
      const cachedCloudJwt = storageGet(CLOUD_JWT_SESSION_KEY);
      resetSensitiveAdminState();
      STATE.endpointUrl = cloudUrl;
      STATE.adminToken = cachedCloudJwt || "";
      storageSet(ENDPOINT_SESSION_KEY, cloudUrl);
      storageSet(JWT_SESSION_KEY, STATE.adminToken);
      syncAdminUserFromToken();
      await refreshLoopbackWorkstationToken(true);
      if (isAdminAuthed()) {
        STATE.autoSelfCheckTriggered = true;
        await syncCredentialsToWorkstation();
        await loadTabData(STATE.tab);
        if (STATE.tab !== "settings" && !STATE.settings) await loadSettings();
        addLog("已切换至「线上真实数据库」（CloudBase）");
        showToast("已切换至「线上真实库」");
        renderAll();
        if (STATE.wsOnline) void triggerSelfCheck("light", false);
        else STATE.autoSelfCheckTriggered = false;
      } else {
        renderAll();
        renderAuthModalBody();
        openDialog("authModal");
        setTimeout(() => document.getElementById("inpAuthPasscode")?.focus(), 40);
        showToast("请输入线上运营口令登录「线上真实库」");
      }
    }, "切换数据库");
    return;
  }

  // Primary navigation
  if (btn.hasAttribute("data-tab")) {
    await switchTab(btn.getAttribute("data-tab"));
    return;
  }

  // Topbar status & Auth
  if (btn.hasAttribute("data-jump-health")) {
    closeDialog("selfCheckModal");
    STATE.settingsSection = "more";
    await switchTab("settings");
    setTimeout(() => document.getElementById("cfgHealthCard")?.scrollIntoView({ behavior: "smooth", block: "center" }), 60);
    return;
  }
  if (btn.id === "btnRefreshHealth") {
    await runAction(async () => {
      await loadSystemHealth();
      renderAll();
      showToast(`健康巡检已刷新（${STATE.health?.status || "ok"}）`);
    }, "系统体检");
    return;
  }
  if (btn.hasAttribute("data-resolve-dlq")) {
    const id = btn.getAttribute("data-resolve-dlq");
    await runAction(async () => {
      await callAdmin("admin.resolveDeadLetter", { id, note: "admin_console_resolved" });
      await loadSystemHealth();
      addLog(`已归档死信记录：${id}`);
      showToast("死信记录已归档");
      renderAll();
    }, "归档死信");
    return;
  }
  if (btn.hasAttribute("data-open-cooling")) {
    renderCoolingModalBody();
    openDialog("coolingModal");
    return;
  }
  if (btn.id === "btnHelperStatus") {
    if (!STATE.wsOnline) {
      connectWorkstationWs(handleWorkstationWsUpdate);
    }
    renderSelfCheckModalBody();
    openDialog("selfCheckModal");
    return;
  }
  if (btn.id === "btnReconnectHelper" || btn.id === "btnModalReconnectWs") {
    const res = connectWorkstationWs(handleWorkstationWsUpdate);
    if (STATE.wsOnline) {
      showToast("本机电脑助手当前在线");
    } else if (res?.reason === "mixed_content") {
      showToast("当前浏览器在 HTTPS 下拦截了本地 ws://127.0.0.1:3881，请使用本机统一入口 http://127.0.0.1:3880", 5000);
    } else {
      showToast("正在尝试连接本机电脑助手…");
    }
    return;
  }
  if (btn.id === "btnGrantWorkstation30d") {
    await runAction(async () => {
      if (!STATE.wsOnline) throw new Error("请先连接本机电脑助手再授权");
      const data = await callAdmin("admin.issueDeviceSession", {
        deviceLabel: "本机自动值守工作站",
        deviceType: "win11_helper",
      });
      await callWorkstation("/api/workstation/config", {
        cloudEndpointUrl: STATE.endpointUrl,
        cloudAdminToken: data.token || STATE.adminToken,
        deviceId: data.deviceId,
        deviceRefreshToken: data.refreshToken,
      });
      await loadSettings().catch(() => {});
      addLog(`已为本机工作站签发 30 天无人值守凭证（${data.deviceId}）`);
      showToast("已授权本机 30 天无人值守，关掉网页也不会掉线", 4500);
      renderAll();
      if (document.getElementById("selfCheckModal")?.open) renderSelfCheckModalBody();
    }, "授权 30 天值守");
    return;
  }
  if (btn.hasAttribute("data-inbox-autofill-addr")) {
    const uid = btn.getAttribute("data-inbox-autofill-addr");
    const task = STATE.tasks.find((t) => t.kind === "address_sync" && t.raw?.userId === uid);
    if (!task) return;
    await runAction(async () => {
      if (!STATE.wsOnline) throw new Error("本机助手未在线，无法自动打开抖店填表");
      const w = task.raw;
      const addr = w.address || {};
      const res = await callWorkstation("/api/workstation/address-sync", {
        kind: "prefill_new",
        weaverId: w.userId,
        weaverNo: w.weaverNo,
        alias: w.doudianAddressAlias || w.weaverNo,
        contactPhone: addr.contactPhone || "",
        province: addr.province || "",
        city: addr.city || "",
        district: addr.district || "",
        detail: addr.detail || "",
        smartFillLine: w.smartFillLine || "",
      }, { timeoutMs: 60_000 });
      addLog(`已在抖店预填新织女地址：${w.doudianAddressAlias || w.weaverNo}`);
      showToast(res?.detail || "已在抖店填好地址，请切到浏览器收短信验证码保存后回这里点确认", 6000);
    }, "抖店自动填址");
    return;
  }
  if (btn.id === "btnRestartLocalDaemon") {
    if (!isLoopbackOriginPage()) return;
    await runAction(async () => {
      const localBearer = String(STATE.localDevAdminToken || STATE.adminToken || "").trim();
      const res = await fetch("/__dev/restart-workstation", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(localBearer ? { Authorization: `Bearer ${localBearer}` } : {}),
        },
        body: "{}",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) throw new Error(json.message || "重启本机助手失败");
      showToast("本机助手已重启，正在重新连接…");
      await refreshLoopbackWorkstationToken(true);
      STATE.autoSelfCheckTriggered = true;
      connectWorkstationWs(handleWorkstationWsUpdate, { forceReconnect: true });
      setTimeout(() => {
        if (STATE.wsOnline) void triggerSelfCheck("light", true);
      }, 1500);
    }, "重启本机助手");
    return;
  }
  if (btn.id === "btnOpenAuth" || btn.id === "btnOpenAuthInline") {
    renderAuthModalBody();
    openDialog("authModal");
    return;
  }
  if (btn.id === "btnAuthGoSettings") {
    closeDialog("authModal");
    await switchTab("settings");
    return;
  }
  if (btn.id === "btnAdminLogout") {
    await performAdminLogout();
    return;
  }
  if (btn.id === "btnAdminLoginSubmit") {
    await runAction(async () => {
      const ep = String(document.getElementById("inpAuthEndpoint")?.value ?? STATE.endpointUrl ?? "").trim();
      const passcode = String(document.getElementById("inpAuthPasscode")?.value ?? "").trim();
      if (!isValidHttpUrl(ep)) throw new Error("请输入合法的 http(s) 后台网关地址");
      if (!passcode) throw new Error("请输入运营口令");
      STATE.endpointUrl = ep;
      storageSet(ENDPOINT_SESSION_KEY, ep);
      const data = await callAdmin(
        "admin.login",
        { passcode, deviceLabel: "admin-web", persistDevice: false },
        { skipAuth: true },
      );
      STATE.authEpoch++;
      STATE.adminToken = data.token;
      storageSet(JWT_SESSION_KEY, data.token);
      if (getActiveDbMode() === "cloud") {
        storageSet(CLOUD_JWT_SESSION_KEY, data.token);
        if (isLoopbackOriginPage()) localStorageSet(DB_MODE_STORAGE_KEY, "cloud");
      }
      syncAdminUserFromToken();
      STATE.autoSelfCheckTriggered = true;
      await refreshLoopbackWorkstationToken(true);
      await syncCredentialsToWorkstation();
      closeDialog("authModal");
      addLog(`运营口令登录成功（${STATE.adminUser} · ${getActiveDbMode() === "cloud" ? "线上库" : "测试库"}）`);
      showToast(`欢迎回来，${STATE.adminUser}`);
      await loadTabData(STATE.tab);
      renderAll();
      if (STATE.wsOnline) void triggerSelfCheck("light", false);
      else STATE.autoSelfCheckTriggered = false;
    }, "登录");
    return;
  }

  // Autopilot controls
  if (btn.hasAttribute("data-toggle-weavers")) {
    STATE.showWeaverRows = !STATE.showWeaverRows;
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-mode")) {
    const m = btn.getAttribute("data-mode");
    STATE.mode = m;
    renderAll();
    if (STATE.wsOnline) {
      const modeMap = { assist: "assist_fill", confirm: "confirm_once", full: "full_auto" };
      await runAction(async () => {
        await callWorkstation("/api/workstation/config", { autopilotMode: modeMap[m] || "confirm_once" });
        showToast(`发件自动档位已同步至助手：${m}`);
      }, "同步档位");
    }
    return;
  }
  if (btn.id === "btnWsStopNow") {
    await runAction(async () => {
      await callWorkstation("/api/workstation/stop", {});
      showToast("已通知本机工作站停止当前任务");
    }, "停止任务");
    return;
  }
  if (btn.id === "btnRunFullSelfCheck" || btn.id === "btnSelfCheckRerunFull") {
    renderSelfCheckModalBody();
    openDialog("selfCheckModal");
    await triggerSelfCheck("full", true);
    return;
  }
  if (btn.hasAttribute("data-ws-action")) {
    const wsAction = btn.getAttribute("data-ws-action");
    if (wsAction === "toggle-auto") {
      if (!STATE.wsOnline) {
        showToast("本机电脑助手未连接");
        return;
      }
      const nextEnabled = STATE.wsSnapshot?.config?.autopilotEnabled === false;
      await runAction(async () => {
        const snap = await callWorkstation("/api/workstation/config", { autopilotEnabled: nextEnabled });
        if (snap && typeof snap === "object" && "running" in snap) STATE.wsSnapshot = snap;
        addLog(nextEnabled ? "已恢复自动处理" : "已暂停自动处理");
        showToast(nextEnabled ? "已恢复自动处理" : "已暂停自动处理");
        renderWorkstationRailOnly();
      }, "切换自动运行");
      return;
    }
    if (wsAction === "probe-risk") {
      if (!STATE.wsOnline) {
        showToast("本机电脑助手未连接");
        return;
      }
      await runAction(async () => {
        const res = await callWorkstation("/api/workstation/risk-pause/probe", {}, { timeoutMs: 60_000 });
        if (res?.snapshot && typeof res.snapshot === "object") STATE.wsSnapshot = res.snapshot;
        if (res?.recovered) {
          addLog("抖店验证已通过，自动恢复巡航");
          showToast("验证已通过，已自动恢复运行");
        } else {
          showToast(res?.reason || "抖店页面仍待验证，请在抖店浏览器完成后重试", 4500);
        }
        renderWorkstationRailOnly();
      }, "检查验证状态");
      return;
    }
    if (wsAction === "resume-risk-pause") {
      await runAction(async () => {
        const res = await callWorkstation("/api/workstation/risk-pause/resume", {});
        if (res && typeof res === "object" && "running" in res) STATE.wsSnapshot = res;
        addLog("已确认完成安全验证，恢复工作站自动巡航");
        showToast("已恢复本机工作站自动巡航");
        renderWorkstationRailOnly();
      }, "恢复自动巡航");
      return;
    }
    if (wsAction === "trigger-export") {
      const rawKind = String(btn.getAttribute("data-report-kind") || "orders").trim();
      const reportKind = ["orders", "aftersales", "parcels", "shipping_bills"].includes(rawKind) ? rawKind : "orders";
      await runAction(async () => {
        const res = await callWorkstation("/api/workstation/export/trigger", { reportKind }, { timeoutMs: 120_000 });
        const status = res?.status || "queued";
        const msg = status === "needs_human_verify"
          ? `触发导表需要人工验证：${res?.reason || res?.verifyType || "请前往抖店导出中心"}`
          : status === "cooldown"
            ? `抖店导出冷却中：${res?.reason || "请稍后再试"}`
            : `已触发抖店导表（${reportKind} · ${status}${res?.fileName ? ` · ${res.fileName}` : ""}）`;
        addLog(msg);
        showToast(msg, status === "needs_human_verify" ? 6000 : 3600);
        renderWorkstationRailOnly();
      }, "触发抖店导表");
      return;
    }
    if (wsAction === "scan-hotfolder") {
      await runAction(async () => {
        const res = await callWorkstation("/api/workstation/csv-hotfolder/scan", {}, { timeoutMs: 120_000 });
        const ingested = Array.isArray(res?.ingestedFiles) ? res.ingestedFiles.length : 0;
        const deferred = Array.isArray(res?.deferredUnpairedOrders) ? res.deferredUnpairedOrders.length : 0;
        const msg = `热文件夹扫描完成：入库 ${ingested} 份（订单 ${res?.committedOrders ?? 0} / 售后 ${res?.committedRefunds ?? 0} / 物流 ${res?.committedLogistics ?? 0} / 运费 ${res?.committedBills ?? 0}）${deferred ? ` · 暂缓未配对订单表 ${deferred} 份` : ""}`;
        addLog(msg);
        showToast(msg, 4500);
        await refreshOverview();
        safeRenderAll();
      }, "扫描热文件夹");
      return;
    }
  }
  if (btn.hasAttribute("data-resolve-ws-exc")) {
    const id = btn.getAttribute("data-resolve-ws-exc");
    await runAction(async () => {
      await callWorkstation("/api/workstation/resolve-exception", { id });
      renderAll();
    }, "清除异常提示");
    return;
  }
  if (btn.hasAttribute("data-wave")) {
    const wave = btn.getAttribute("data-wave");
    const blockedRaw = btn.getAttribute("data-blocked-weavers") || "";
    const blockedIds = blockedRaw ? blockedRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    await runAction(() => handleDispatchWave(wave, undefined, blockedIds), "工作站波次");
    return;
  }
  if (btn.hasAttribute("data-ship-weaver")) {
    const wid = btn.getAttribute("data-ship-weaver");
    await runAction(() => handleDispatchWave("dispatch_single", wid), "单发波次");
    return;
  }
  if (btn.hasAttribute("data-open-safestock")) {
    renderSafeStockModalBody();
    openDialog("safeStockModal");
    return;
  }
  if (btn.id === "btnSsCalc") {
    await runAction(async () => {
      const horizonDays = parseBoundedInt(document.getElementById("inpSsHorizon")?.value, "制作窗口天数", 1, 30);
      const sasaPct = parseBoundedInt(document.getElementById("inpSsWeight")?.value, "主款占比", 0, 100);
      STATE.safeStock.horizonDays = horizonDays;
      STATE.safeStock.sasaWeightPct = sasaPct;
      const plan = await callAdmin("admin.liveSafeStockPlan", {
        horizonDays,
        shareWeights: { "TZ-SASA-01": sasaPct, "TZ-PAPA-01": 100 - sasaPct },
      });
      STATE.safeStock.plan = plan;
      const summary = Object.entries(plan || {}).map(([k, v]) => `${k.replace("TZ-", "")}:${v.totalSafeQty}`).join(" ");
      STATE.safeStock.pushedSummary = summary || "已演算";
      renderSafeStockModalBody();
      renderAll();
      showToast("云端安全库存演算完成");
    }, "安全库存演算");
    return;
  }
  if (btn.id === "btnSsPush") {
    await runAction(async () => {
      const horizonDays = parseBoundedInt(document.getElementById("inpSsHorizon")?.value, "制作窗口天数", 1, 30);
      const sasaPct = parseBoundedInt(document.getElementById("inpSsWeight")?.value, "主款占比", 0, 100);
      await callWorkstation("/api/workstation/sync-stock", {
        horizonDays,
        shareWeights: { "TZ-SASA-01": sasaPct, "TZ-PAPA-01": 100 - sasaPct },
      });
      addLog(`已通过助手推送安全库存至抖店（H=${horizonDays}天）`);
      showToast("安全库存已通过本机助手同步至抖店");
      closeDialog("safeStockModal");
    }, "推送库存");
    return;
  }
  if (btn.id === "btnSsXlsx") {
    await runAction(async () => {
      const plan = STATE.safeStock.plan || await callAdmin("admin.liveSafeStockPlan", { horizonDays: STATE.safeStock.horizonDays });
      const targets = Object.entries(plan || {}).map(([skuCode, v]) => ({ skuCode, targetStock: Number(v.totalSafeQty || 0) }));
      const res = await fetch(`${WORKSTATION_HTTP}/api/workstation/xlsx/stock`, {
        method: "POST",
        headers: workstationHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ targets }),
      });
      if (!res.ok) throw new Error(`下载库存表失败 (HTTP ${res.status})`);
      downloadBlobFile(`doudian_safe_stock_${Date.now()}.xlsx`, await res.blob());
      showToast("已下载抖店安全库存官方 .xlsx");
    }, "下载库存表");
    return;
  }

  // Inbox tab handlers
  if (btn.hasAttribute("data-refresh-overview")) {
    await runAction(async () => {
      await refreshOverview();
      renderAll();
      showToast("待办队列已刷新");
    }, "刷新队列");
    return;
  }
  if (btn.hasAttribute("data-zoom-idx")) {
    STATE.lbTaskId = btn.getAttribute("data-zoom-task") || STATE.selectedId;
    STATE.lbPhotoIdx = Number(btn.getAttribute("data-zoom-idx") || 0);
    renderLightboxContent();
    openDialog("lightbox");
    return;
  }
  if (btn.id === "btnLbToggleRef") {
    STATE.lbCompareRef = !STATE.lbCompareRef;
    renderLightboxContent();
    return;
  }
  if (btn.id === "btnLbPrev" || btn.id === "btnLbNext") {
    const task = findTaskById(STATE.lbTaskId);
    if (task?.photos?.length) {
      const dir = btn.id === "btnLbPrev" ? -1 : 1;
      STATE.lbPhotoIdx = (STATE.lbPhotoIdx + dir + task.photos.length) % task.photos.length;
      renderLightboxContent();
    }
    return;
  }
  if (btn.id === "btnLbApprove") {
    const task = findTaskById(STATE.lbTaskId);
    if (task && !task.done) {
      closeDialog("lightbox");
      await runAction(() => executeInboxPrimary(task), "审照放行");
    }
    return;
  }
  if (btn.hasAttribute("data-chip")) {
    const chipTaskId = btn.getAttribute("data-chip-task") || "";
    if (chipTaskId && STATE.selectedId !== chipTaskId) {
      STATE.selectedId = chipTaskId;
      STATE.rejectChips.clear();
      syncUrlFromState();
    }
    const c = btn.getAttribute("data-chip");
    if (STATE.rejectChips.has(c)) STATE.rejectChips.delete(c);
    else STATE.rejectChips.add(c);
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-resolve")) {
    const task = findTaskById(btn.getAttribute("data-resolve"));
    if (task) await runAction(() => executeInboxPrimary(task), "拍板执行");
    return;
  }
  if (btn.hasAttribute("data-secondary")) {
    const task = findTaskById(btn.getAttribute("data-secondary"));
    if (task) await runAction(() => executeInboxSecondary(task, false), "退回处理");
    return;
  }
  if (btn.hasAttribute("data-retake")) {
    const task = findTaskById(btn.getAttribute("data-retake"));
    if (task) await runAction(() => executeInboxSecondary(task, true), "退回重拍");
    return;
  }
  if (btn.hasAttribute("data-open-aftersales")) {
    STATE.csViewMode = "aftersales";
    await switchTab("cs");
    return;
  }
  if (btn.hasAttribute("data-as-station-inbox")) {
    const pkgId = btn.getAttribute("data-as-station-inbox");
    await runAction(async () => {
      await callAdmin("admin.resolveInTransitReturn", { packageId: pkgId, outcome: "return_to_station" });
      addLog(`在途改退平台站点(50%预付)：${pkgId}`);
      showToast(`已改退平台站点并预付50%工价 ${pkgId}`);
      await refreshOverview();
      renderAll();
    }, "在途改退平台站点");
    return;
  }

  // CS Desk & Aftersale Kanban handlers
  if (btn.hasAttribute("data-cs-mode")) {
    STATE.csViewMode = btn.getAttribute("data-cs-mode") === "aftersales" ? "aftersales" : "tickets";
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-as-filter")) {
    STATE.aftersaleFilter = btn.getAttribute("data-as-filter") || "all";
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-as-save-track")) {
    const pkgId = btn.getAttribute("data-as-save-track");
    await runAction(async () => {
      const inp = document.getElementById(`asTrack_${pkgId}`);
      const returnTrackingNo = String(inp?.value ?? "").trim();
      if (!returnTrackingNo) throw new Error("请先输入买家退回快递单号");
      await callAdmin("admin.updateAftersaleReturnTracking", { packageId: pkgId, returnTrackingNo });
      addLog(`登记退回运单号：${pkgId} (${returnTrackingNo})`);
      showToast(`已保存退回单号 ${returnTrackingNo}`);
      await refreshOverview();
      renderAll();
    }, "保存退回单号");
    return;
  }
  if (btn.hasAttribute("data-as-release")) {
    const pkgId = btn.getAttribute("data-as-release");
    await runAction(async () => {
      await callAdmin("admin.releaseAftersaleHold", { packageId: pkgId });
      addLog(`解除售后冻结：${pkgId}`);
      showToast(`已解除售后冻结 ${pkgId}`);
      await refreshOverview();
      renderAll();
    }, "解除售后冻结");
    return;
  }
  if (btn.hasAttribute("data-as-confirm-refund")) {
    const pkgId = btn.getAttribute("data-as-confirm-refund");
    await runAction(async () => {
      await callAdmin("admin.confirmPendingAftersaleRefund", { packageId: pkgId });
      addLog(`确认待审退单：${pkgId}`);
      showToast(`已确认退单并止损 ${pkgId}`);
      await refreshOverview();
      renderAll();
    }, "确认待审退单");
    return;
  }
  if (btn.hasAttribute("data-as-pickup-outcome")) {
    const pkgId = btn.getAttribute("data-as-pkg");
    const outcome = btn.getAttribute("data-as-pickup-outcome");
    await runAction(async () => {
      await callAdmin("admin.confirmDouyinPickupCancelled", { packageId: pkgId, outcome });
      addLog(`撤件处理(${outcome})：${pkgId}`);
      showToast(outcome === "cancelled" ? `已确认撤件并转余货 ${pkgId}` : `已升格在途拦截 ${pkgId}`);
      await refreshOverview();
      renderAll();
    }, "撤回在线寄件");
    return;
  }
  if (btn.hasAttribute("data-as-transit-outcome")) {
    const pkgId = btn.getAttribute("data-as-pkg");
    const outcome = btn.getAttribute("data-as-transit-outcome");
    await runAction(async () => {
      const inp = document.getElementById(`asTrack_${pkgId}`);
      const returnTrackingNo = String(inp?.value ?? "").trim() || undefined;
      await callAdmin("admin.resolveInTransitReturn", { packageId: pkgId, outcome, ...(returnTrackingNo ? { returnTrackingNo } : {}) });
      addLog(`在途拦截收口(${outcome})：${pkgId}`);
      showToast(`已完成在途拦截处理 ${pkgId}`);
      await refreshOverview();
      renderAll();
    }, "在途拦截收口");
    return;
  }
  if (btn.hasAttribute("data-as-return-station")) {
    const pkgId = btn.getAttribute("data-as-return-station");
    await runAction(async () => {
      await callAdmin("admin.recordDouyinReturnAtStation", { packageId: pkgId });
      addLog(`登记退货到站：${pkgId}`);
      showToast(`已登记到站并预付 50% 工价 ${pkgId}`);
      await refreshOverview();
      renderAll();
    }, "登记退货到站");
    return;
  }
  if (btn.hasAttribute("data-as-loss")) {
    const pkgId = btn.getAttribute("data-as-loss");
    await runAction(async () => {
      await callAdmin("admin.recordPackageLogisticsLoss", { packageId: pkgId, reason: "运营售后看板确认快递丢件立项" });
      addLog(`快递丢件立项：${pkgId}`);
      showToast(`已立项快递丢件赔付 ${pkgId}`);
      await refreshOverview();
      renderAll();
    }, "快递丢件立项");
    return;
  }
  if (btn.hasAttribute("data-mp-refund-act")) {
    const refundId = btn.getAttribute("data-mp-refund-id");
    const approve = btn.getAttribute("data-mp-refund-act") === "approve";
    await runAction(async () => {
      await callAdmin("admin.resolveRefund", { refundId, approve });
      addLog(`${approve ? "同意" : "驳回"}小程序退款：${refundId}`);
      showToast(approve ? `已同意退款 ${refundId}` : `已驳回退款 ${refundId}`);
      await refreshOverview();
      renderAll();
    }, "处理小程序退款");
    return;
  }

  // CS Desk handlers
  if (btn.hasAttribute("data-cs-f")) {
    STATE.csFilter = btn.getAttribute("data-cs-f");
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-cs-pick")) {
    STATE.csSelectedId = btn.getAttribute("data-cs-pick");
    STATE.csDraft = "";
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-cs-quick")) {
    STATE.csDraft = btn.getAttribute("data-cs-quick") || "";
    const box = document.getElementById("csInputBox");
    if (box) { box.value = STATE.csDraft; box.focus(); }
    return;
  }
  if (btn.id === "btnCsSend") {
    await runAction(async () => {
      const tid = STATE.csSelectedId;
      const reply = String(document.getElementById("csInputBox")?.value ?? STATE.csDraft).trim();
      if (!tid) throw new Error("请先选择一条工单");
      if (!reply) throw new Error("请输入回复内容");
      await callAdmin("admin.resolveTicket", { ticketId: tid, reply, nextStatus: "resolved" });
      STATE.csDraft = "";
      addLog(`客服回复并结案工单：${tid}`);
      showToast("回复已提交并结案");
      await Promise.all([loadTickets(), refreshOverview()]);
      renderAll();
    }, "工单结案");
    return;
  }
  if (btn.id === "btnCsLookupOrder") {
    await runAction(async () => {
      const externalOrderId = String(document.getElementById("inpCsLookupOrder")?.value ?? "").trim();
      if (!externalOrderId) throw new Error("请输入抖店订单号");
      STATE.csLookupCard = await callAdmin("admin.lookupOrderFulfillmentCard", { externalOrderId });
      renderAll();
    }, "订单透视");
    return;
  }

  // CSV 4-hop handlers
  if (btn.hasAttribute("data-csv-op")) {
    const op = btn.getAttribute("data-csv-op");
    if (op === "demo_seed") {
      const ts = Date.now().toString().slice(-6);
      STATE.csvOrderRows = [
        { externalOrderId: `DY${ts}01`, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0001" },
        { externalOrderId: `DY${ts}02`, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "江苏省", city: "苏州市", maskedName: "周*", maskedPhone: "139****0002" },
      ];
      STATE.csvOrderFileName = "测试订单样例(2笔)";
      STATE.csvZeroRefund = true;
      renderAll();
      showToast("已载入 2 笔测试抖店订单（已勾今日零退单）");
      return;
    }
    if (op === "step12") {
      await runAction(() => commitCsvStep12(), "导入订单/退单");
      return;
    }
    if (op === "step3") {
      await runAction(() => commitCsvStep3(), "回导包裹物流");
      return;
    }
    if (op === "step4") {
      await runAction(() => commitCsvStep4(), "运费账单对账");
      return;
    }
  }
  if (btn.hasAttribute("data-confirm-signed")) {
    const pkgId = btn.getAttribute("data-confirm-signed");
    await runAction(async () => {
      await callAdmin("admin.confirmPackageSigned", { packageId: pkgId });
      addLog(`手动确认签收：${pkgId}`);
      showToast(`包裹 ${pkgId} 已确认签收，7 天后解冻入账`);
      await refreshOverview();
      renderAll();
    }, "确认签收");
    return;
  }

  // Media tab & Yarn modal handlers
  if (btn.hasAttribute("data-toggle-yarn-stock")) {
    const code = btn.getAttribute("data-toggle-yarn-stock");
    const yarn = (STATE.studioAssets.yarns || []).find((y) => y._id === code);
    if (!yarn) return;
    await runAction(async () => {
      const nextStatus = yarn.status === "active" ? "out_of_stock" : "active";
      await callAdmin("admin.upsertYarn", { ...yarn, status: nextStatus });
      addLog(`毛线库存切换：${code} -> ${nextStatus}`);
      showToast(`${yarn.name} 已切为${nextStatus === "active" ? "有货" : "断色"}`);
      await loadCatalogStudio();
      renderAll();
      if (document.getElementById("yarnModal")?.open) renderYarnModalBody();
    }, "切换毛线状态");
    return;
  }

  // Product Studio handlers
  if (btn.id === "btnProdClone") {
    STATE.activeProdKey = "";
    STATE.prod = JSON.parse(JSON.stringify(STATE.prod));
    STATE.prod.skuCode = `${String(STATE.prod.skuCode || "TZ-NEW").replace(/-\d+$/, "")}-${String(Date.now()).slice(-3)}`;
    STATE.prod.patternId = `pat_clone_${String(Date.now()).slice(-4)}`;
    STATE.prod.title = `${String(STATE.prod.title || "新款手工挂件").slice(0, 22)}新款`;
    STATE.prodNameError = "";
    saveProductDraftLocally();
    renderAll();
    showToast("已复制当前款为新草稿");
    return;
  }
  if (btn.hasAttribute("data-prod-switch")) {
    const targetId = btn.getAttribute("data-prod-switch");
    if (targetId === "chkProdZeroProfit") STATE.prod.isZeroProfitSku = !STATE.prod.isZeroProfitSku;
    else if (targetId === "chkProdCustom") STATE.prod.enableCustom = !STATE.prod.enableCustom;
    saveProductDraftLocally();
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-load-prod")) {
    loadStyleIntoStudio(btn.getAttribute("data-load-prod"));
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-new-prod")) {
    if ((STATE.activeProdKey || !STATE.prodDraftRestored) && restoreProductDraftLocally({ onlyUnsavedNew: true })) {
      renderAll();
      showToast("已恢复上次未发布的新商品草稿");
      return;
    }
    clearProductDraftLocally();
    initFreshProductDraft();
    renderAll();
    showToast("已初始化新款式草稿");
    return;
  }
  if (btn.hasAttribute("data-reset-prod-draft")) {
    clearProductDraftLocally();
    initFreshProductDraft();
    renderAll();
    showToast("已清空本地草稿并重置");
    return;
  }
  if (btn.hasAttribute("data-prod-part")) {
    STATE.prod.activePartIdx = Number(btn.getAttribute("data-prod-part") || 0);
    STATE.prod.curPreviewRound = 0;
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-prev-round")) {
    STATE.prod.curPreviewRound = Number(btn.getAttribute("data-prev-round") || 0);
    patchProductDerivedUI();
    return;
  }
  if (btn.hasAttribute("data-next-round")) {
    const part = getActivePart();
    if (part.rounds.length > 0) {
      STATE.prod.curPreviewRound = (STATE.prod.curPreviewRound + 1) % part.rounds.length;
      patchProductDerivedUI();
    }
    return;
  }
  if (btn.hasAttribute("data-toggle-yarn")) {
    const code = btn.getAttribute("data-toggle-yarn");
    if (code in STATE.prod.selectedYarns) {
      if (Object.keys(STATE.prod.selectedYarns).length <= 1) {
        showToast("至少保留 1 种毛线色号");
        return;
      }
      delete STATE.prod.selectedYarns[code];
    } else {
      STATE.prod.selectedYarns[code] = 15;
    }
    saveProductDraftLocally();
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-add-module")) {
    STATE.prod.parts.push({
      name: "标准圆头",
      rounds: [
        { r: "R1", text: "环形起针 6X", sts: 6, note: "拉紧收口", videoId: "vid_magic_ring" },
        { r: "R2", text: "6V 加针", sts: 12, note: "均匀紧实", videoId: "" },
        { r: "R3", text: "6(X,V)", sts: 18, note: "", videoId: "" },
      ],
    });
    STATE.prod.activePartIdx = STATE.prod.parts.length - 1;
    saveProductDraftLocally();
    renderAll();
    showToast("已插入「标准圆头」复用部件");
    return;
  }
  if (btn.hasAttribute("data-add-part")) {
    STATE.prod.parts.push({
      name: `部件 ${STATE.prod.parts.length + 1}`,
      rounds: [{ r: "R1", text: "环形起针 6X", sts: 6, note: "", videoId: "" }],
    });
    STATE.prod.activePartIdx = STATE.prod.parts.length - 1;
    saveProductDraftLocally();
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-add-round")) {
    const part = getActivePart();
    part.rounds.push({ r: `R${part.rounds.length + 1}`, text: "不加不减短针", sts: 12, note: "", videoId: "" });
    saveProductDraftLocally();
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-rd-op")) {
    const [op, idxStr] = String(btn.getAttribute("data-rd-op") || "").split(":");
    const idx = Number(idxStr);
    const part = getActivePart();
    const rds = part.rounds;
    if (op === "up" && idx > 0) [rds[idx - 1], rds[idx]] = [rds[idx], rds[idx - 1]];
    else if (op === "down" && idx < rds.length - 1) [rds[idx + 1], rds[idx]] = [rds[idx], rds[idx + 1]];
    else if (op === "ins") rds.splice(idx + 1, 0, { r: `R${idx + 2}`, text: "不加不减短针", sts: rds[idx]?.sts || 12, note: "", videoId: "" });
    else if (op === "del" && rds.length > 1) {
      const [removed] = rds.splice(idx, 1);
      STATE.lastUndo = { kind: "round_delete", partIdx: STATE.prod.activePartIdx, idx, round: removed };
      saveProductDraftLocally();
      renderAll();
      showToast(`已删除 ${removed?.r || `第 ${idx + 1} 圈`}`, 5200, { canUndo: true });
      return;
    }
    saveProductDraftLocally();
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-open-vid-pick")) {
    STATE.vidPickTarget = { partIdx: STATE.prod.activePartIdx, roundIdx: Number(btn.getAttribute("data-open-vid-pick") || 0) };
    renderVideoPickerModalBody();
    openDialog("videoPickerModal");
    return;
  }
  if (btn.hasAttribute("data-pick-vid")) {
    const vid = btn.getAttribute("data-pick-vid") || "";
    const t = STATE.vidPickTarget;
    const rd = t && STATE.prod.parts[t.partIdx]?.rounds?.[t.roundIdx];
    if (rd) rd.videoId = vid;
    saveProductDraftLocally();
    closeDialog("videoPickerModal");
    renderAll();
    return;
  }
  if (btn.id === "btnProdPubMini") {
    if (!String(STATE.prod.title || "").trim()) {
      STATE.prodNameError = "请先填写商品名称再上架";
      renderAll();
      document.getElementById("inpProdTitle")?.focus();
      return;
    }
    await runAction(() => handlePublishProduct(false), "发布云端与小程序");
    return;
  }
  if (btn.id === "btnProdPubAll") {
    if (!String(STATE.prod.title || "").trim()) {
      STATE.prodNameError = "请先填写商品名称再上架";
      renderAll();
      document.getElementById("inpProdTitle")?.focus();
      return;
    }
    await runAction(() => handlePublishProduct(true), "发布三端并克隆抖店");
    return;
  }
  if (btn.id === "btnProdDownloadXlsx") {
    await runAction(() => handleDownloadProductXlsx(), "下载建品 .xlsx");
    return;
  }

  // Funnel config tab handlers
  if (btn.hasAttribute("data-pass-pct")) {
    const pct = Number(btn.getAttribute("data-pass-pct"));
    await runAction(async () => {
      const next = {
        passPercentile: pct,
        regionGates: STATE.recruitState.regionGates,
        quizBank: STATE.recruitState.quizBank,
      };
      await callAdmin("admin.setConfig", { key: "recruitPolicy", value: next });
      STATE.recruitState.passPercentile = pct;
      addLog(`调整招募分位放行线：前 ${pct}%`);
      showToast(`已保存分位放行线：前 ${pct}%`);
      renderAll();
    }, "保存分位线");
    return;
  }
  if (btn.hasAttribute("data-toggle-region")) {
    const rkey = btn.getAttribute("data-toggle-region");
    await runAction(async () => {
      const gates = (STATE.recruitState.regionGates || []).map((g) => (g.key === rkey ? { ...g, open: !g.open } : g));
      await callAdmin("admin.setConfig", {
        key: "recruitPolicy",
        value: { passPercentile: STATE.recruitState.passPercentile, regionGates: gates, quizBank: STATE.recruitState.quizBank },
      });
      STATE.recruitState.regionGates = gates;
      addLog(`切换大区招募开关：${rkey}`);
      showToast("大区开放状态已持久化保存");
      renderAll();
    }, "切换大区");
    return;
  }
  if (btn.hasAttribute("data-release-wait")) {
    const rkey = btn.getAttribute("data-release-wait");
    const uid = STATE.recruitState.waitingByRegion?.[rkey]?.[0];
    if (!uid) return;
    await runAction(async () => {
      await callAdmin("admin.funnelReleaseWaitCapacity", { userId: uid });
      addLog(`大区 ${rkey} 开闸放行等候池织女：${uid}`);
      showToast(`已放行 ${uid} 进入待签约阶段`);
      await Promise.all([loadRecruitState(), refreshOverview()]);
      renderAll();
    }, "开闸放行");
    return;
  }

  // People tab & Weaver drawer handlers
  if (btn.hasAttribute("data-resync-addr")) {
    const [userId, state] = String(btn.getAttribute("data-resync-addr") || "").split(":");
    await runAction(async () => {
      await callAdmin("admin.syncWeaverDoudianAddress", { userId, state });
      addLog(`织女地址态变更：${userId} -> ${state}`);
      showToast(state === "synced" ? "已确认地址已同步" : "已更新地址状态");
      await Promise.all([loadWeaversAndReviewers(), refreshOverview()]);
      renderAll();
      if (document.getElementById("weaverDrawerModal")?.open) renderWeaverDrawerBody();
      if (state === "synced") {
        const w = (STATE.weavers || []).find((x) => x.userId === userId);
        maybeAutoRetryBlockedWeaver(userId, w?.weaverNo);
      }
    }, "同步地址态");
    return;
  }
  if (btn.hasAttribute("data-preflight-del")) {
    const [userId, weaverNo] = String(btn.getAttribute("data-preflight-del") || "").split(":");
    const w = STATE.weavers.find((x) => x.userId === userId);
    await runAction(async () => {
      if (STATE.wsOnline) {
        const res = await callWorkstation("/api/workstation/address-sync", {
          kind: "verify_delete_3locks",
          weaverId: userId,
          weaverNo,
          senderAlias: w?.doudianAddressAlias || weaverNo,
        });
        const ok = Boolean(res?.safeToDelete);
        const lockDetails = Array.isArray(res?.locks)
          ? res.locks.map((l) => `${l.passed ? "✅" : "⛔"} ${l.label}`).join(" · ")
          : "";
        const summary = res?.blockReason || lockDetails || (ok ? "检查通过，可安全删址" : "存在阻塞项，暂不能删址");
        STATE.lastDeletePreflight = { weaverNo, ok, summary };
        showToast(`删址检查：${summary}`, 5000);
      } else {
        const res = await callAdmin("admin.checkWeaverAddressDeletePreflight", { userId });
        const ok = Boolean(res?.canDelete ?? res?.eligible ?? false);
        const reason = res?.blockingReasons?.join("；") || res?.reason || (ok ? "云端检查通过（助手离线，删前请核对非默认退货址）" : "存在在途单或未结包裹，暂不能删址");
        STATE.lastDeletePreflight = { weaverNo, ok, summary: reason };
        showToast(`删址检查：${reason}`);
      }
      renderAll();
      if (document.getElementById("weaverDrawerModal")?.open) renderWeaverDrawerBody();
    }, "删址检查");
    return;
  }
  if (btn.hasAttribute("data-people-page")) {
    const nextPage = Number(btn.getAttribute("data-people-page") || 1);
    if (Number.isFinite(nextPage) && nextPage >= 1) {
      STATE.peoplePage = Math.floor(nextPage);
      renderAll();
    }
    return;
  }
  if (btn.hasAttribute("data-credit-delta")) {
    const [userId, scoreStr] = String(btn.getAttribute("data-credit-delta") || "").split(":");
    await runAction(async () => {
      await callAdmin("admin.manageWeaverStatus", { userId, creditScore: Number(scoreStr) });
      addLog(`调整织女信用分：${userId} -> ${scoreStr}`);
      showToast(`信用分已调整为 ${scoreStr}`);
      await loadWeaversAndReviewers();
      renderAll();
      if (document.getElementById("weaverDrawerModal")?.open) renderWeaverDrawerBody();
    }, "调整信用分");
    return;
  }
  if (btn.hasAttribute("data-switch-pool")) {
    const [userId, pool] = String(btn.getAttribute("data-switch-pool") || "").split(":");
    await runAction(async () => {
      await callAdmin("admin.promoteWeaverPool", { userId, pool });
      addLog(`织女切池：${userId} -> ${pool}`);
      showToast(`已切换为${pool === "live" ? "可接抖店" : "仅小程序"}`);
      await Promise.all([loadWeaversAndReviewers(), refreshOverview()]);
      renderAll();
      if (document.getElementById("weaverDrawerModal")?.open) renderWeaverDrawerBody();
    }, "切换渠道");
    return;
  }
  if (btn.hasAttribute("data-toggle-taking")) {
    const [userId, flag] = String(btn.getAttribute("data-toggle-taking") || "").split(":");
    await runAction(async () => {
      const acceptingOrders = flag === "1";
      await callAdmin("admin.manageWeaverStatus", { userId, acceptingOrders });
      addLog(`切换织女接单开关：${userId} -> ${acceptingOrders ? "开" : "关"}`);
      showToast(`已${acceptingOrders ? "开启" : "暂停"}该织女接单`);
      await loadWeaversAndReviewers();
      renderAll();
      if (document.getElementById("weaverDrawerModal")?.open) renderWeaverDrawerBody();
    }, "切换接单开关");
    return;
  }
  if (btn.hasAttribute("data-toggle-style")) {
    const [weaverId, skuCode, flag] = String(btn.getAttribute("data-toggle-style") || "").split(":");
    await runAction(async () => {
      const certified = flag === "1";
      await callAdmin("admin.toggleStyleEnrollment", { weaverId, skuCode, certified });
      addLog(`${certified ? "开通" : "撤销"}款式认证：${weaverId} · ${skuCode}`);
      showToast(`已${certified ? "认证" : "撤销"} ${skuCode}`);
      await loadWeaversAndReviewers();
      renderAll();
      if (document.getElementById("weaverDrawerModal")?.open) renderWeaverDrawerBody();
    }, "款式认证");
    return;
  }
  if (btn.hasAttribute("data-open-reviewer")) {
    const id = btn.getAttribute("data-open-reviewer");
    STATE.editingReviewerId = id === "new" ? null : id;
    renderReviewerModalBody();
    openDialog("reviewerModal");
    return;
  }
  if (btn.id === "btnRevSave") {
    await runAction(async () => {
      const displayName = String(document.getElementById("inpRevName")?.value ?? "").trim();
      const username = String(document.getElementById("inpRevAcc")?.value ?? "").trim();
      const password = String(document.getElementById("inpRevPwd")?.value ?? "").trim();
      const boundUserId = String(document.getElementById("selRevBound")?.value ?? "").trim();
      if (!displayName || !username) throw new Error("请填写审核员姓名与登录账号");
      await callAdmin("admin.upsertReviewer", {
        username,
        displayName,
        ...(password ? { password } : {}),
        boundUserId,
      });
      closeDialog("reviewerModal");
      addLog(`保存专职审核员：${username}`);
      showToast(`审核员 ${displayName} 已保存`);
      await loadWeaversAndReviewers();
      renderAll();
    }, "保存审核员");
    return;
  }
  if (btn.hasAttribute("data-toggle-rev")) {
    const rid = btn.getAttribute("data-toggle-rev");
    const rev = STATE.reviewers.find((r) => r._id === rid);
    if (!rev) return;
    await runAction(async () => {
      const nextStatus = rev.status === "active" ? "disabled" : "active";
      await callAdmin("admin.upsertReviewer", { username: rev.username, displayName: rev.displayName, status: nextStatus });
      addLog(`切换审核员状态：${rev.username} -> ${nextStatus}`);
      showToast(`审核员 ${rev.displayName} 已${nextStatus === "active" ? "恢复启用" : "停用"}`);
      await loadWeaversAndReviewers();
      renderAll();
    }, "切换审核员");
    return;
  }

  // Finance tab handlers
  if (btn.id === "btnExportYarnCsv") {
    await runAction(async () => {
      const weekKey = String(document.getElementById("yarnWeekKey")?.value ?? STATE.yarnWeekKey).trim();
      if (!weekKey) throw new Error("请填写周次（如 2026W48）");
      STATE.yarnWeekKey = weekKey;
      const res = await callAdmin("admin.exportSupplierYarnCsv", { weekKey });
      downloadTextFile(`supplier_yarn_${res.exportBatchId || weekKey}.csv`, res.csvContent || "");
      addLog(`导出毛线发货 CSV：${weekKey}（${res.exportedClaimCount ?? 0} 笔）`);
      showToast(`已导出 ${weekKey} 供应商毛线发货表（${res.exportedClaimCount ?? 0} 笔）`);
    }, "导出毛线表");
    return;
  }
  if (btn.id === "btnRedownloadYarnCsv") {
    await runAction(async () => {
      const exportBatchId = String(document.getElementById("yarnWeekKey")?.value ?? STATE.yarnWeekKey).trim();
      const res = await callAdmin("admin.redownloadSupplierYarnCsv", { exportBatchId });
      downloadTextFile(`supplier_yarn_${res.exportBatchId || exportBatchId}.csv`, res.csvContent || "");
      showToast(`已重下批次 ${exportBatchId} 毛线表`);
    }, "重下毛线表");
    return;
  }
  if (btn.id === "btnExportBankPayout") {
    await runAction(async () => {
      const res = await callAdmin("admin.exportBankPayoutCsv", {});
      downloadTextFile(`bank_payout_${res.batchId}.csv`, res.csvContent || "");
      addLog(`生成 14 天工资打款表：${res.batchId}（¥${fenToYuan(res.totalAmountFen || 0)}）`);
      showToast(`已生成批次 ${res.batchId}（${res.payeeCount} 人 · ¥${fenToYuan(res.totalAmountFen || 0)}）`);
      await refreshOverview();
      renderAll();
    }, "生成打款表");
    return;
  }
  if (btn.hasAttribute("data-redownload-batch")) {
    const batchId = btn.getAttribute("data-redownload-batch");
    await runAction(async () => {
      const res = await callAdmin("admin.redownloadBankPayoutCsv", { batchId });
      downloadTextFile(`bank_payout_${batchId}.csv`, res.csvContent || "");
      showToast(`已重下打款批次 ${batchId}`);
    }, "重下打款表");
    return;
  }
  if (btn.hasAttribute("data-open-settle")) {
    STATE.activeSettleBatchId = btn.getAttribute("data-open-settle");
    STATE.settleFailedMap.clear();
    renderSettlementModalBody();
    openDialog("settlementModal");
    return;
  }
  if (btn.hasAttribute("data-void-batch") || btn.id === "btnSettleVoid") {
    const batchId = btn.getAttribute("data-void-batch") || STATE.activeSettleBatchId;
    if (!batchId) return;
    openConfirmDialog({
      title: `作废未打款工资批次 ${batchId}`,
      desc: "作废后该批次所有织女金额将原路退回待结余额，不会写入已打款复式账本。",
      okLabel: "确认作废",
      danger: true,
      onConfirm: () => runAction(async () => {
        await callAdmin("admin.voidSettlementBatch", { batchId, reason: "运营后台作废未汇出批次" });
        closeDialog("settlementModal");
        addLog(`已作废工资批次：${batchId}`);
        showToast(`批次 ${batchId} 已作废`);
        await refreshOverview();
        renderAll();
      }, "作废批次"),
    });
    return;
  }
  if (btn.id === "btnSettleConfirm") {
    const batchId = STATE.activeSettleBatchId;
    if (!batchId) return;
    await runAction(async () => {
      const failedWeaverIds = [...STATE.settleFailedMap.keys()];
      const res = await callAdmin("admin.confirmBankPayoutPaid", {
        batchId,
        ...(failedWeaverIds.length ? { failedWeaverIds } : {}),
      });
      closeDialog("settlementModal");
      addLog(`工资核销落账：${batchId}（成功 ${res.paidPayees} 人 / 退票 ${res.failedPayees} 人）`);
      showToast(`已核销落复式账本：成功 ${res.paidPayees} 人，退票 ${res.failedPayees} 人`);
      await refreshOverview();
      renderAll();
    }, "工资核销");
    return;
  }
  if (btn.hasAttribute("data-resale-settle")) {
    const refundId = btn.getAttribute("data-resale-settle");
    const resaleOrderId = String(document.getElementById(`inpResale_${refundId}`)?.value ?? "").trim();
    await runAction(async () => {
      if (!resaleOrderId) throw new Error("请填写二次售出新订单号");
      await callAdmin("admin.completeReturnStationResale", { refundId, resaleOrderId });
      addLog(`退货站点重售补尾款：${refundId} -> ${resaleOrderId}`);
      showToast("已完成退货站点重售补尾款");
      await refreshOverview();
      renderAll();
    }, "重售补尾款");
    return;
  }
  if (btn.hasAttribute("data-claim-recover") || btn.hasAttribute("data-claim-bad")) {
    const isBad = btn.hasAttribute("data-claim-bad");
    const refundId = btn.getAttribute(isBad ? "data-claim-bad" : "data-claim-recover");
    await runAction(async () => {
      const rawYuan = document.getElementById(`inpClaim_${refundId}`)?.value;
      const claimRefNo = String(document.getElementById(`inpClaimRef_${refundId}`)?.value ?? "").trim();
      const payload = buildCourierClaimPayload({ refundId, isBad, rawYuan, claimRefNo });
      await callAdmin("admin.recordCourierClaimRecovery", payload);
      addLog(`快递丢件理赔核销：${refundId} (${isBad ? "坏账" : `¥${rawYuan} · 单号 ${claimRefNo}`})`);
      showToast(isBad ? "已登记快递理赔坏账核销" : "快递赔付到账核销完成");
      await refreshOverview();
      renderAll();
    }, "理赔核销");
    return;
  }
  if (btn.hasAttribute("data-rf-op")) {
    const [op, refundId] = String(btn.getAttribute("data-rf-op") || "").split(":");
    await runAction(async () => {
      await callAdmin("admin.resolveRefund", { refundId, approve: op === "approve" });
      addLog(`退款单审批：${refundId} -> ${op}`);
      showToast(op === "approve" ? "已同意原路退款" : "已驳回退款申请");
      await refreshOverview();
      renderAll();
    }, "退款审批");
    return;
  }

  // Settings tab handlers
  if (btn.hasAttribute("data-driver")) {
    await runAction(() => handleWorkstationDriverSync(btn.getAttribute("data-driver")), "切换驱动");
    return;
  }
  if (btn.id === "btnIssueDevice") {
    await runAction(async () => {
      const deviceType = document.getElementById("selDevType")?.value === "chrome_ext" ? "chrome_ext" : "win11_helper";
      const deviceLabel = String(document.getElementById("inpDevName")?.value ?? "").trim() || (deviceType === "chrome_ext" ? "Chrome 飞鸽伴侣" : "Win11 电脑助手");
      STATE.newDeviceType = deviceType;
      STATE.newDeviceName = "";
      const data = await callAdmin("admin.issueDeviceSession", { deviceLabel, deviceType });
      const pairingCode = encodePairingCode(STATE.endpointUrl, data);
      STATE.issuedDeviceBanner = { deviceId: data.deviceId, pairingCode, label: deviceLabel };
      let extHint = "";
      if (deviceType === "chrome_ext") {
        const res = await pushPairingCodeToExtension(pairingCode);
        if (res.bridged && res.pendingConfirmation) {
          extHint = "，检测到跨环境切换，请在 Chrome 飞鸽伴侣插件侧边栏点击「确认切换」后生效";
        } else if (res.bridged && res.ok) {
          extHint = "，并已自动写入本页 Chrome 飞鸽伴侣插件！";
        }
      }
      await loadSettings();
      addLog(`签发 30 天免密设备凭证：${deviceLabel} (${data.deviceId})`);
      showToast(`已签发 30 天免密配对码${extHint}`);
      renderAll();
    }, "签发配对码");
    return;
  }
  if (btn.id === "btnSaveWorkstationToken") {
    const tok = String(document.getElementById("inpWorkstationToken")?.value ?? "").trim();
    STATE.workstationToken = tok;
    localStorageSet(WS_TOKEN_STORAGE_KEY, tok);
    addLog(tok ? "已更新本机工作站访问令牌" : "已清空本机工作站访问令牌");
    showToast(tok ? "已保存工作站访问令牌，正在重连助手…" : "已清空工作站访问令牌");
    connectWorkstationWs(handleWorkstationWsUpdate, { forceReconnect: true });
    return;
  }
  if (btn.id === "btnDismissIssuedBanner") {
    STATE.issuedDeviceBanner = null;
    renderAll();
    return;
  }
  if (btn.hasAttribute("data-revoke-dev")) {
    const deviceId = btn.getAttribute("data-revoke-dev");
    openConfirmDialog({
      title: `吊销设备凭证 ${deviceId}`,
      desc: "吊销后该设备无法再使用免密 refreshToken 续期，需要重新签发配对码。",
      okLabel: "立即吊销",
      danger: true,
      onConfirm: () => runAction(async () => {
        await callAdmin("admin.revokeDeviceSession", { deviceId });
        if (STATE.issuedDeviceBanner?.deviceId === deviceId) STATE.issuedDeviceBanner = null;
        await loadSettings();
        addLog(`已吊销设备凭证：${deviceId}`);
        showToast(`设备 ${deviceId} 凭证已吊销`);
        renderAll();
      }, "吊销设备"),
    });
    return;
  }
  if (btn.hasAttribute("data-cool")) {
    const presaleCoolMin = Number(btn.getAttribute("data-cool"));
    await runAction(async () => {
      const res = await callAdmin("admin.updateSettings", { doudian: { presaleCoolMin } });
      if (res?.snapshot) STATE.settings = res.snapshot;
      addLog(`调整预售冷静期：${presaleCoolMin} 分钟`);
      showToast(`预售冷静期已保存为 ${presaleCoolMin} 分钟`);
      renderAll();
    }, "保存预售冷静期");
    return;
  }
  if (btn.hasAttribute("data-spot-cool")) {
    const spotCoolMin = Number(btn.getAttribute("data-spot-cool"));
    await runAction(async () => {
      const res = await callAdmin("admin.updateSettings", { doudian: { spotCoolMin } });
      if (res?.snapshot) STATE.settings = res.snapshot;
      addLog(`调整现货冷静期：${spotCoolMin} 分钟`);
      showToast(`现货冷静期已保存为 ${spotCoolMin} 分钟`);
      renderAll();
    }, "保存现货冷静期");
    return;
  }
  if (btn.id === "btnSaveAllCfg") {
    await runAction(() => handleSaveAllScheduleSettings(), "保存排产参数");
    return;
  }
  if (btn.id === "btnGenBagStickers") {
    await runAction(async () => {
      const weaverId = String(document.getElementById("selBagWeaver")?.value ?? STATE.bagBindWeaver).trim();
      const qty = parseBoundedInt(document.getElementById("selBagQty")?.value ?? STATE.bagBindQty, "袋码数量", 1, 500);
      if (!weaverId) throw new Error("请先选择织女");
      const res = await callAdmin("admin.generateBagStickers", { weaverId, qty });
      downloadTextFile(`bag_stickers_${res.batchId}.csv`, res.csvContent || "");
      await loadSettings();
      addLog(`生成织女专属袋码：${res.weaverNo || weaverId} × ${res.createdCount} 枚`);
      showToast(`已生成并下载 ${res.createdCount} 枚专属袋码 CSV`);
      renderAll();
    }, "生成袋码");
    return;
  }
  if (btn.hasAttribute("data-bag-replenish")) {
    const [weaverId, mode] = String(btn.getAttribute("data-bag-replenish") || "").split(":");
    await runAction(async () => {
      const res = await callAdmin("admin.recordBagStickerReplenish", { weaverId, mode });
      if (res.csvContent) downloadTextFile(`bag_replenish_${res.batchId}.csv`, res.csvContent);
      await loadSettings();
      addLog(`登记织女袋码补寄：${res.weaverNo || weaverId} (${mode})`);
      showToast(`已登记补寄 ${res.createdCount} 枚并下载印刷 CSV`);
      renderAll();
    }, "袋码补寄");
    return;
  }
  if (btn.id === "btnSaveEntityCfg") {
    await runAction(() => handleSaveEntitySettings(), "保存主体配置");
    return;
  }
  if (btn.id === "btnToggleLowBagQueue") {
    STATE.showAllLowBagQueue = !STATE.showAllLowBagQueue;
    renderAll();
    return;
  }
  if (btn.id === "btnToggleLegalEditor") {
    STATE.showLegalEditor = !STATE.showLegalEditor;
    renderAll();
    return;
  }
  if (btn.id === "btnSaveLegalCfg") {
    await runAction(async () => {
      const contractVersion = String(document.getElementById("cfgLegalVersion")?.value ?? "").trim();
      const contractTitle = String(document.getElementById("cfgLegalTitle")?.value ?? "").trim();
      const contractSummary = String(document.getElementById("cfgLegalSummary")?.value ?? "").trim();
      const contractBody = String(document.getElementById("cfgLegalBody")?.value ?? "");
      if (!contractVersion || !contractTitle) throw new Error("请填写协议版本号与标题");
      const res = await callAdmin("admin.updateSettings", {
        legal: { contractVersion, contractTitle, contractSummary, contractBody },
      });
      if (res?.snapshot) STATE.settings = res.snapshot;
      STATE.showLegalEditor = false;
      addLog(`更新法务协议版本：${contractVersion}`);
      showToast(`法务协议版本 ${contractVersion} 已保存`);
      renderAll();
    }, "保存协议");
  }
}

function handleGlobalInput(e) {
  const el = e.target;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) return;

  if (el.id === "spotlightInput") {
    STATE.spotlightQuery = el.value;
    STATE.spotlightLookupCard = null;
    renderSpotlightBody();
    return;
  }
  if (el.hasAttribute("data-kit-track")) {
    const tid = el.getAttribute("data-kit-track") || "";
    if (tid) {
      STATE.kitTrackingById[tid] = el.value;
      if (STATE.kitTrackErrorById[tid]) {
        delete STATE.kitTrackErrorById[tid];
        document.getElementById(`kitTrackErr_${tid}`)?.remove();
      }
    }
    return;
  }
  if (el.id === "csInputBox") { STATE.csDraft = el.value; return; }
  if (el.id === "inpPeopleSearch") {
    if (e.isComposing) return;
    STATE.peopleSearch = el.value;
    STATE.peoplePage = 1;
    renderAll();
    return;
  }
  if (el.id === "inpDevName") { STATE.newDeviceName = el.value; return; }
  if (el.id === "yarnWeekKey") { STATE.yarnWeekKey = el.value; return; }

  // Product studio live field bindings (patch derived UI without clobbering input focus)
  if (el.id === "inpProdTitle") {
    STATE.prod.title = el.value;
    if (STATE.prodNameError && el.value.trim()) {
      STATE.prodNameError = "";
      const errEl = document.getElementById("prodNameError");
      if (errEl) { errEl.textContent = ""; errEl.hidden = true; }
    }
    saveProductDraftLocally();
    patchProductDerivedUI();
    return;
  }
  if (el.id === "inpProdSku") { STATE.prod.skuCode = el.value; saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdMin") { STATE.prod.standardMin = Number(el.value || 0); saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdWaste") { STATE.prod.wasteRateBp = Math.round(Number(el.value || 0) * 100); saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdAcc") { STATE.prod.accessoryYuan = Number(el.value || 0); saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdPrice") { STATE.prod.priceYuan = Number(el.value || 0); saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdCraft") { STATE.prod.craftFeeYuan = Number(el.value || 0); saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdYarnPool") { STATE.prod.yarnPoolYuan = Number(el.value || 0); saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdShipShare") { STATE.prod.shipShareYuan = Number(el.value || 0); saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdCustomExtra") { STATE.prod.customExtraYuan = Number(el.value || 0); saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdCustomBonus") { STATE.prod.customCraftBonusYuan = Number(el.value || 0); saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdCreatorName") { STATE.prod.creatorName = el.value; saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdRoyalty") { STATE.prod.royaltyYuan = Number(el.value || 0); saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdTraffic") { STATE.prod.trafficPct = Number(el.value || 0); saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "inpProdDyTpl") { STATE.prod.douyinTemplateId = el.value; saveProductDraftLocally(); return; }
  if (el.id === "inpProdLeafCid") { STATE.prod.leafCategoryId = el.value; saveProductDraftLocally(); return; }
  if (el.hasAttribute("data-yarn-g")) {
    STATE.prod.selectedYarns[el.getAttribute("data-yarn-g")] = Number(el.value || 0);
    saveProductDraftLocally();
    patchProductDerivedUI();
    return;
  }
  if (el.hasAttribute("data-rd-f")) {
    const [idxStr, field] = String(el.getAttribute("data-rd-f") || "").split(":");
    const rd = getActivePart().rounds?.[Number(idxStr)];
    if (rd) {
      rd[field] = field === "sts" ? Number(el.value || 0) : el.value;
      saveProductDraftLocally();
      patchProductDerivedUI();
    }
  }
}

async function handleGlobalChange(e) {
  const el = e.target;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) return;

  if (el.hasAttribute("data-policy-select")) {
    const shipPolicy = ["dual", "single", "manual"].includes(el.value) ? el.value : "dual";
    await runAction(async () => {
      const res = await callAdmin("admin.updateSettings", { doudian: { shipPolicy } });
      if (res?.snapshot) STATE.settings = res.snapshot;
      addLog(`调整自动发件时间：${shipPolicy}`);
      showToast("发件时间规则已保存");
      renderAll();
    }, "保存发件时间");
    return;
  }
  if (el.hasAttribute("data-ws-sync-mode")) {
    const syncMode = ["auto", "page_json", "scheduled_csv"].includes(el.value) ? el.value : "auto";
    await runAction(async () => {
      const snap = await callWorkstation("/api/workstation/config", { syncMode });
      if (snap && typeof snap === "object" && "running" in snap) STATE.wsSnapshot = snap;
      addLog(`工作站同步策略已切换：${syncMode}`);
      showToast(`同步策略已切换为 ${syncMode}`);
      renderWorkstationRailOnly();
    }, "切换同步策略");
    return;
  }
  if (el.hasAttribute("data-task-pickup")) {
    const uid = el.getAttribute("data-task-pickup");
    STATE.pickupChoices.set(uid, el.value);
    const task = STATE.tasks.find((t) => t.raw?.userId === uid);
    if (task) task.pickupChoice = el.value;
    renderAll();
    return;
  }
  if (el.hasAttribute("data-settle-fail")) {
    const wid = el.getAttribute("data-settle-fail");
    if (el.checked) STATE.settleFailedMap.set(wid, true);
    else STATE.settleFailedMap.delete(wid);
    renderSettlementModalBody();
    return;
  }
  if (el.id === "chkZeroRefund") { STATE.csvZeroRefund = el.checked; renderAll(); return; }
  if (el.id === "chkAutoDispatchNow") { STATE.csvAutoDispatchNow = el.checked; renderAll(); return; }
  if (el.id === "csvOrderFile" || el.id === "csvRefundFile" || el.id === "csvLogFile" || el.id === "csvBillFile") {
    await runAction(() => handleCsvFileSelection(el), "解析文件");
    return;
  }
  if (el.id === "selPeoplePool") { STATE.peoplePoolFilter = el.value; STATE.peoplePage = 1; renderAll(); return; }
  if (el.id === "selDevType") { STATE.newDeviceType = el.value; return; }
  if (el.id === "selBagWeaver") { STATE.bagBindWeaver = el.value; renderAll(); return; }
  if (el.id === "selBagQty") { STATE.bagBindQty = Number(el.value || 50); renderAll(); return; }
  if (el.id === "selProdShip") { STATE.prod.shipMode = el.value; saveProductDraftLocally(); patchProductDerivedUI(); return; }
  if (el.id === "selProdPubMode") { STATE.prod.publishMode = el.value; saveProductDraftLocally(); return; }
  if (el.id === "chkProdZeroProfit") { STATE.prod.isZeroProfitSku = el.checked; saveProductDraftLocally(); renderAll(); return; }
  if (el.id === "chkProdCustom") { STATE.prod.enableCustom = el.checked; saveProductDraftLocally(); renderAll(); return; }
  if (el.id === "chkProdCreator") { STATE.prod.isCreatorCollab = el.checked; saveProductDraftLocally(); renderAll(); return; }
}

function bindDialogBackdropClose() {
  for (const dlg of document.querySelectorAll("dialog.modal-dialog")) {
    dlg.addEventListener("click", (ev) => {
      if (ev.target === dlg) closeDialog(dlg.id);
    });
  }
}

async function triggerSelfCheck(mode = "light", force = false) {
  if (!STATE.wsOnline || STATE.selfCheckRunning) return;
  renderWorkstationRailOnly();
  if (document.getElementById("selfCheckModal")?.open) renderSelfCheckModalBody();
  try {
    const report = await runWorkstationSelfCheckApi({ mode, force });
    if (report) {
      addLog(`寄件自检（${mode === "full" ? "全量" : "轻量"}）：${report.summaryText}`);
      if (mode === "full") {
        showToast(`寄件自检完成：${report.summaryText}`, report.status === "red" ? 5000 : 3200);
      } else if (report.status === "red") {
        showToast(`开屏寄件自检发现异常：${report.summaryText}（点右侧「详情」查看）`, 5000);
      }
    }
  } catch (err) {
    const msg = formatWorkstationError(err);
    addLog(`寄件自检失败：${msg}`);
    if (mode === "full") showToast(`寄件自检失败：${msg}`, 5000);
  } finally {
    renderWorkstationRailOnly();
    if (document.getElementById("selfCheckModal")?.open) renderSelfCheckModalBody();
  }
}

function maybeRunAutoLightSelfCheck() {
  if (STATE.autoSelfCheckTriggered || !STATE.wsOnline || !isAdminAuthed()) return;
  STATE.autoSelfCheckTriggered = true;
  void triggerSelfCheck("light", false);
}

function handleWorkstationWsUpdate() {
  renderWorkstationRailOnly();
  if (document.getElementById("selfCheckModal")?.open) renderSelfCheckModalBody();
  maybeRunAutoLightSelfCheck();
}

async function boot() {
  readInitialUrlState();
  bindDialogBackdropClose();
  const toastEl = document.getElementById("toast");
  if (toastEl) {
    toastEl.addEventListener("mouseenter", pauseToastTimer);
    toastEl.addEventListener("mouseleave", resumeToastTimer);
    toastEl.addEventListener("focusin", pauseToastTimer);
    toastEl.addEventListener("focusout", resumeToastTimer);
  }
  window.addEventListener("scroll", () => {
    const hdr = document.getElementById("topChromeHeader");
    if (hdr) hdr.classList.toggle("is-scrolled", window.scrollY > 4);
  }, { passive: true });
  document.addEventListener("click", (e) => { void handleGlobalClick(e); });
  document.addEventListener("input", handleGlobalInput);
  document.addEventListener("compositionend", (e) => {
    if (e.target instanceof HTMLInputElement && e.target.id === "inpPeopleSearch") {
      STATE.peopleSearch = e.target.value;
      STATE.peoplePage = 1;
      renderAll();
    }
  });
  document.addEventListener("change", (e) => { void handleGlobalChange(e); });
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      const dlg = document.getElementById("spotlightModal");
      if (dlg?.open) {
        closeDialog("spotlightModal");
      } else {
        STATE.spotlightQuery = "";
        STATE.spotlightLookupCard = null;
        renderSpotlightBody();
        openDialog("spotlightModal");
        const inp = document.getElementById("spotlightInput");
        if (inp) { inp.value = ""; inp.focus(); }
      }
      return;
    }
    if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.id === "spotlightInput") {
      const q = e.target.value.trim();
      if (q.length >= 6) {
        e.preventDefault();
        void runAction(async () => {
          STATE.spotlightLookupCard = await callAdmin("admin.lookupOrderFulfillmentCard", { externalOrderId: q });
          renderSpotlightBody();
        }, "查订单进度");
      }
      return;
    }
    if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.getAttribute("data-rd-enter") === "1") {
      e.preventDefault();
      const part = getActivePart();
      const nextIdx = part.rounds.length;
      part.rounds.push({ r: `R${nextIdx + 1}`, text: "", sts: part.rounds[nextIdx - 1]?.sts || 12, note: "", videoId: "" });
      saveProductDraftLocally();
      renderAll();
      const inputs = document.querySelectorAll("[data-rd-enter='1']");
      const last = inputs[inputs.length - 1];
      if (last instanceof HTMLElement) last.focus();
      return;
    }
    if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.id === "inpAuthPasscode") {
      e.preventDefault();
      document.getElementById("btnAdminLoginSubmit")?.click();
    }
  });

  renderAll();
  await bootstrapEndpoint();
  connectWorkstationWs(handleWorkstationWsUpdate);

  if (isAdminAuthed()) {
    await runAction(async () => {
      if ((STATE.tab === "product" || STATE.tab === "media") && !STATE.activeProdKey && !STATE.prodDraftRestored) {
        restoreProductDraftLocally({ onlyUnsavedNew: true });
      }
      await loadTabData(STATE.tab);
      if (STATE.tab !== "settings" && !STATE.settings) await loadSettings();
      addLog(`运营总控台已连上云端（${STATE.adminUser}）`);
      renderAll();
    }, "初始化加载");
    maybeRunAutoLightSelfCheck();
  } else {
    renderAll();
    renderAuthModalBody();
    openDialog("authModal");
  }
}

if (typeof document !== "undefined") {
  void boot();
}
