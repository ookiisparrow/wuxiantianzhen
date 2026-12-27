import {
  DB_MODE_STORAGE_KEY, STATE, addLog, bootstrapEndpoint, computeSafeStockShareAllocation,
  copyTextSafe, getActiveDbMode, hasCustomLoopbackWorkstationPort, isAdminAuthed,
  isIsolatedLocalDevPage, isLoopbackOriginPage, loadSettings, loadStyleIntoStudio, loadSystemHealth,
  loadTabData, loadWeaversAndReviewers, localStorageGet, refreshOverview,
} from "./f3b3Core.js";
import {
  getActivePart, patchProductDerivedUI, renderAll, renderAuthModalBody, renderBagStickerQrModalBody,
  renderCoolingModalBody, renderLightboxContent, renderPhonePreviewModalBody, renderReviewerModalBody,
  renderSelfCheckModalBody, renderSettlementModalBody, renderSpotlightBody,
  renderVideoPickerModalBody, renderWorkstationRailOnly, renderYarnModalBody, syncPartialRefundConfirmButton,
} from "./f3b3Views.js";
import { setDictEntry } from "./safeHtml.js";
import { buildCourierClaimPayload, chunkBillsByTrackingNo, chunkOrdersByParent, chunkRows } from "./controllers/csvChunking.js";
import {
  buildProductXlsxSpec, buildStockXlsxTargets, restoreProductDraftLocally, saveProductDraftLocally,
} from "./controllers/productDraft.js";
import {
  $, closeConfirm, closeDialog, commitProd, downloadCsvAdmin, findTaskById, handleActionError, hideToast,
  lookupSpotlightOrder, omitKey, openConfirmDialog, openDrawer, openModal, openSpotlight, pauseToastTimer,
  readInitialUrlState, refreshOpenLookupCardsForPackage, resumeToastTimer, runAction, runAdminAction,
  runPendingConfirmAction, saveSettingsPatch, showToast, switchTab, syncUrlFromState,
  undoLastAction, val,
} from "./controllers/uiFeedback.js";
import {
  commitCsvStep12, commitCsvStep3, commitCsvStep4, handleCsvFileSelection, handleCsvOp, handleDownloadProductXlsx,
  handlePublishProduct, handleSafeStockCalc, handleSafeStockPush, handleSafeStockXlsx, handleWsDownloadXlsx,
  openSafeStockModal,
} from "./controllers/csvImportController.js";
import {
  connectWsBridge, grantWorkstation30d, handleAdminLoginSubmit, handleClearAlertWebhook, handleConfirmReadyWave,
  handleDispatchWave, handleModeSwitch, handleOneClickSwitchToProd, handleOpenFleverPanel, handleResolveWsExc,
  handleRunFleverDrill, handleSaveAlertWebhook, handleSaveShopProfiles, handleSwitchDbMode,
  handleSwitchWorkstationShop, handleTestAlertWebhook, handleWsAction, handleWsBoolToggle,
  handleWsConfirmWeaver, handleWsFreightWeaver, handleWsRetryWeaver, handleWsWalResolve, maybeRunAutoLightSelfCheck,
  performAdminLogout, probeLoopbackWorkstationStatus, reconnectWsWithToast, refreshWorkstationRiskIncidents,
  resetWsUpdateTracking, restartLocalDaemon, runFullSelfCheck, stopWorkstationNow, syncWorkstationChannelDriver,
  syncWsSettingsIfOnline, triggerSelfCheck, trySilentProdHydrateFromWorkstation, wsCfgPatch,
} from "./controllers/workstationBridgeController.js";
import {
  applyWorkstationTokenInput, confirmVoidBatch, executeInboxPrimary, executeInboxSecondary, handleBagReplenish,
  handleConfirmPendingAftersaleRefund, handleCourierClaim, handleCreditDelta, handleCsLookupOrder, handleCsSend,
  handleExportBankPayout, handleExportYarnCsv, handleGenBagStickers, handleHoldPkg, handleInboxAutofillAddr,
  handleIssueDevice, handleNewProd, handlePassPct, handlePickVid, handlePreflightDel, handleProdAddModule,
  handleProdAddPart, handleProdAddRound, handleProdClone, handleProdRoundOp, handleProdSwitch,
  handlePruneOtherDevices, handleRedownloadYarnCsv, handleReleaseHoldPkg, handleReleaseWait, handleResaleSettle,
  handleResetCancelledPickup, handleResetProdDraft, handleResyncAddr, handleRevSave, handleSaveAllScheduleSettings,
  handleSaveEntitySettings, handleSaveLegalCfg, handleSaveWsAutoSettings, handleSettleConfirm, handleSwitchPool,
  handleToggleRegion, handleToggleRev, handleToggleStyle, handleToggleTaking, handleToggleYarn, handleToggleYarnStock,
  handleViewUnusedBagStickers, readWsAutoConfigPatch, updateDoudianCool,
} from "./controllers/inboxAndSettingsController.js";

export {
  buildCourierClaimPayload, buildProductXlsxSpec, buildStockXlsxTargets, chunkBillsByTrackingNo,
  chunkOrdersByParent, chunkRows, commitCsvStep12, commitCsvStep3, commitCsvStep4, handleDispatchWave,
  handleDownloadProductXlsx, handleOneClickSwitchToProd, performAdminLogout, readWsAutoConfigPatch,
  restoreProductDraftLocally,
};

/** @typedef {HTMLElement & { disabled?: boolean }} ClickTargetEl */

const CLOSE_DIALOGS = /** @type {Record<string, string>} */ ({
  btnCloseLb: "lightbox", btnLbBack: "lightbox", btnCloseCool: "coolingModal", btnCloseAuth: "authModal",
  btnCloseSafeStock: "safeStockModal", btnSsCancel: "safeStockModal", btnCloseOffShip: "offlineShipModal",
  btnOffShipCancel: "offlineShipModal", btnCloseSettle: "settlementModal", btnSettleCancel: "settlementModal",
  btnCloseRevModal: "reviewerModal", btnRevCancel: "reviewerModal", btnCloseVidPick: "videoPickerModal",
  btnVidPickDone: "videoPickerModal", btnCloseSelfCheck: "selfCheckModal", btnCloseSpotlight: "spotlightModal",
  btnCloseYarnModal: "yarnModal", btnClosePhonePreview: "phonePreviewModal", btnCloseWeaverDrawer: "weaverDrawerModal",
  btnCloseBagQrModal: "bagStickerQrModal",
});
const MODAL_BY_ID = /** @type {Record<string, [string, () => void]>} */ ({
  btnOpenYarnModal: ["yarnModal", renderYarnModalBody], btnOpenPhonePreview: ["phonePreviewModal", renderPhonePreviewModalBody],
  btnOpenAuth: ["authModal", renderAuthModalBody], btnOpenAuthInline: ["authModal", renderAuthModalBody],
});
const MODAL_BY_ATTR = /** @type {Record<string, [string, () => void]>} */ ({
  "data-open-cooling": ["coolingModal", renderCoolingModalBody],
});
const TOGGLE_STATE_ID = /** @type {Record<string, "showAllLowBagQueue" | "showLegalEditor">} */ ({
  btnToggleLowBagQueue: "showAllLowBagQueue",
  btnToggleLegalEditor: "showLegalEditor",
});
/** @param {number} dir */
const shiftLightbox = (dir) => {
  const t = findTaskById(STATE.lbTaskId);
  if (t?.photos?.length) {
    STATE.lbPhotoIdx = (STATE.lbPhotoIdx + dir + t.photos.length) % t.photos.length;
    renderLightboxContent();
  }
};

const RUN_ID_ACTIONS = /** @type {Record<string, [string, () => unknown]>} */ ({
  btnRefreshHealth: ["系统体检", async () => { await loadSystemHealth(); renderAll(); showToast(`健康巡检已刷新（${STATE.health?.status || "ok"}）`); }],
  btnSaveAlertWebhook: ["保存手机推送", handleSaveAlertWebhook],
  btnClearAlertWebhook: ["清空手机推送", handleClearAlertWebhook],
  btnTestAlertWebhook: ["发送测试提醒", handleTestAlertWebhook],
  btnSaveWsAutoCfg: ["保存快递与钟点", handleSaveWsAutoSettings],
  btnSaveShopProfiles: ["保存店铺档案", handleSaveShopProfiles],
  btnPruneOtherDevices: ["清理多余设备", handlePruneOtherDevices],
  btnProdPubMini: ["发布云端与小程序", () => handlePublishProduct(false)],
  btnProdPubAll: ["发布三端并克隆抖店", () => handlePublishProduct(true)],
  btnProdDownloadXlsx: ["下载建品 .xlsx", handleDownloadProductXlsx],
  btnSaveAllCfg: ["保存排产参数", handleSaveAllScheduleSettings],
  btnSaveEntityCfg: ["保存主体配置", handleSaveEntitySettings],
});

const STATE_ATTR_RENDER = /** @type {Record<string, (v: string) => void>} */ ({
  "data-inbox-filter": (v) => { STATE.inboxFilter = v || "all"; },
  "data-as-filter": (v) => { STATE.aftersaleFilter = v || "all"; },
  "data-cs-f": (v) => { STATE.csFilter = v; },
  "data-cs-mode": (v) => { STATE.csViewMode = v === "aftersales" ? "aftersales" : "tickets"; },
  "data-cs-pick": (v) => { STATE.csSelectedId = v; STATE.csDraft = ""; },
  "data-load-prod": (v) => loadStyleIntoStudio(v),
  "data-toggle-weavers": () => { STATE.showWeaverRows = !STATE.showWeaverRows; },
  "data-prod-part": (v) => { STATE.prod.activePartIdx = Number(v || 0); STATE.prod.curPreviewRound = 0; if ($("phonePreviewModal")?.open) renderPhonePreviewModalBody(); },
  "data-people-page": (v) => { const n = Number(v || 1); if (Number.isFinite(n) && n >= 1) STATE.peoplePage = Math.floor(n); },
});

const CLICK_BY_ID = /** @type {Record<string, (btn?: HTMLElement) => unknown>} */ ({
  toastUndo: undoLastAction, toastCloseBtn: hideToast, btnCloseCfm: closeConfirm, btnCfmCancel: closeConfirm,
  btnCfmOk: runPendingConfirmAction, btnOpenSpotlight: openSpotlight,
  btnReconnectHelper: reconnectWsWithToast, btnModalReconnectWs: reconnectWsWithToast, btnDevReconnectWs: reconnectWsWithToast,
  btnWsStopNow: stopWorkstationNow, btnAdminLogout: performAdminLogout,
  btnRunFullSelfCheck: runFullSelfCheck, btnSelfCheckRerunFull: runFullSelfCheck,
  btnPrevRoleToggle: () => { STATE.previewRole = STATE.previewRole === "weaver" ? "buyer" : "weaver"; renderPhonePreviewModalBody(); },
  btnHelperStatus: () => { if (!STATE.wsOnline) connectWsBridge(); openModal("selfCheckModal", renderSelfCheckModalBody); },
  btnGrantWorkstation30d: grantWorkstation30d, btnDevGrantWorkstation30d: grantWorkstation30d,
  btnRestartLocalDaemon: restartLocalDaemon, btnDevRestartLocalDaemon: restartLocalDaemon,
  btnAuthGoSettings: () => { closeDialog("authModal"); return switchTab("settings"); },
  btnAdminLoginSubmit: handleAdminLoginSubmit,
  btnSsCalc: handleSafeStockCalc, btnSsPush: handleSafeStockPush, btnSsXlsx: handleSafeStockXlsx,
  btnLbToggleRef: () => { STATE.lbCompareRef = !STATE.lbCompareRef; renderLightboxContent(); },
  btnLbPrev: () => shiftLightbox(-1), btnLbNext: () => shiftLightbox(1),
  btnLbApprove: () => { const t = findTaskById(STATE.lbTaskId); if (t && !t.done) { closeDialog("lightbox"); return runAction(() => executeInboxPrimary(t), "审照放行"); } },
  btnCsSend: handleCsSend, btnCsLookupOrder: handleCsLookupOrder, btnProdClone: handleProdClone,
  btnRevSave: handleRevSave, btnExportYarnCsv: handleExportYarnCsv, btnRedownloadYarnCsv: handleRedownloadYarnCsv,
  btnExportBankPayout: handleExportBankPayout,
  btnSettleVoid: () => STATE.activeSettleBatchId && confirmVoidBatch(STATE.activeSettleBatchId),
  btnSettleConfirm: handleSettleConfirm, btnIssueDevice: handleIssueDevice,
  btnSaveWorkstationToken: () => applyWorkstationTokenInput("inpWorkstationToken", "已更新本机工作站访问令牌", "已清空本机工作站访问令牌", "已保存工作站访问令牌，正在重连助手…", "已清空工作站访问令牌"),
  btnDismissIssuedBanner: () => { STATE.issuedDeviceBanner = null; renderAll(); },
  btnViewUnusedBagStickers: handleViewUnusedBagStickers, btnGenBagStickers: handleGenBagStickers, btnSaveLegalCfg: handleSaveLegalCfg,
});

/** @template {import("@wxtz/shared").AdminCloudAction} A @param {string} attr @param {string} label @param {A} action @param {(packageId: string) => import("@wxtz/shared").CloudCallPayload<A>} makePayload @param {string} toastPre @param {string} logPre @returns {[string, (id: string) => Promise<void>]} */
const pkgDirect = (attr, label, action, makePayload, toastPre, logPre) => [
  attr, (id) => runAdminAction(label, action, makePayload(id), `${attr === "data-confirm-signed" ? `包裹 ${id} ` : ""}${toastPre}${attr === "data-confirm-signed" ? "" : ` ${id}`}`, { log: `${logPre}：${id}` }),
];
const PKG_DIRECT_ATTRS = Object.fromEntries([
  pkgDirect("data-as-station-inbox", "在途改退平台站点", "admin.resolveInTransitReturn", (packageId) => ({ packageId, outcome: /** @type {"return_to_station"} */ ("return_to_station") }), "已改退平台站点并预付50%工价", "在途改退平台站点(50%预付)"),
  pkgDirect("data-as-release", "解除售后冻结", "admin.releaseAftersaleHold", (packageId) => ({ packageId }), "已解除售后冻结", "解除售后冻结"),
  pkgDirect("data-as-return-station", "登记退货到站", "admin.recordDouyinReturnAtStation", (packageId) => ({ packageId }), "已登记到站并预付 50% 工价", "登记退货到站"),
  pkgDirect("data-as-loss", "快递丢件立项", "admin.recordPackageLogisticsLoss", (packageId) => ({ packageId, reason: "运营售后看板确认快递丢件立项" }), "已立项快递丢件赔付", "快递丢件立项"),
  pkgDirect("data-confirm-signed", "确认签收", "admin.confirmPackageSigned", (packageId) => ({ packageId }), "已确认签收，7 天后解冻入账", "手动确认签收"),
]);

const CLICK_BY_ATTR = /** @type {Record<string, (v: string, btn: HTMLElement) => unknown>} */ ({
  ...PKG_DIRECT_ATTRS,
  "data-as-confirm-refund": (id) => handleConfirmPendingAftersaleRefund(id),
  "data-spot-lookup": lookupSpotlightOrder,
  "data-open-weaver-drawer": async (v) => { if (!(STATE.weavers || []).some((x) => x.userId === v)) await runAction(loadWeaversAndReviewers, "加载织女"); openDrawer(v); },
  "data-open-safestock": () => openSafeStockModal(),
  "data-say": (v) => showToast(v),
  "data-switch-db": handleSwitchDbMode, "data-switch-shop": handleSwitchWorkstationShop,
  "data-flever-drill": handleRunFleverDrill, "data-open-flever-panel": handleOpenFleverPanel,
  "data-tab": switchTab, "data-ws-action": handleWsAction,
  "data-toggle-env-popover": () => { STATE.envPopoverOpen = !STATE.envPopoverOpen; renderAll(); },
  "data-one-click-prod": () => handleOneClickSwitchToProd(),
  "data-dismiss-env-recovered": () => { STATE.envRecoveredBannerText = ""; renderAll(); },
  "data-save-pair-ws-token": () => applyWorkstationTokenInput("inpPairWsToken", "已通过环境面板保存本机工作站令牌", "已清空本机工作站令牌", "已保存配对令牌，正在连接本机助手…", "已清空工作站令牌", true),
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
    btn.dataset.origLabel = orig;
    btn.textContent = "✓ 已复制";
    setTimeout(() => { if (typeof document !== "undefined" && document.contains(btn)) btn.textContent = orig; }, 1200);
  },
  "data-settings-sec": async (v) => {
    STATE.settingsSection = v || "auto";
    STATE.tab = "settings";
    syncUrlFromState();
    renderAll();
    if (isAdminAuthed()) await runAction(async () => { await loadTabData("settings"); renderAll(); }, "加载设置");
    else if (STATE.settingsSection === "device" && STATE.wsOnline) { await refreshWorkstationRiskIncidents(); renderAll(); }
  },
  "data-refresh-risk-incidents": async () => {
    if (!STATE.wsOnline) return showToast("连接本地电脑助手后可查看历史验证记录");
    const p = refreshWorkstationRiskIncidents();
    renderAll();
    await p;
    renderAll();
  },
  "data-copy-risk-incident": async (v) => {
    const inc = (STATE.wsRiskIncidents || []).find((x) => x.incidentId === v);
    showToast(!inc ? "未找到该条风控诊断记录，请先刷新" : await copyTextSafe(JSON.stringify(inc, null, 2)) ? "已复制风控诊断记录，可直接发给技术排查" : "复制失败，请手动选中复制");
  },
  "data-ws-bool": handleWsBoolToggle,
  "data-copy-txt": async (v, btn) => showToast(await copyTextSafe(v) ? `已复制${btn.getAttribute("data-copy-lbl") || "内容"}` : "复制失败，请手动选中复制"),
  "data-jump-health": async () => { closeDialog("selfCheckModal"); STATE.settingsSection = "more"; await switchTab("settings"); setTimeout(() => $("cfgHealthCard")?.scrollIntoView({ behavior: "smooth", block: "center" }), 60); },
  "data-resolve-dlq": (id) => runAdminAction(
    "重放并处理死信",
    "admin.resolveDeadLetter",
    { id, note: "admin_console_resolved" },
    (r) => (r?.resolutionNote ? `死信已处理：${r.resolutionNote}` : "死信记录已重放核验并处理"),
    { log: (r) => `已处理死信记录：${id}${r?.resolutionNote ? `（${r.resolutionNote}）` : ""}`, reload: loadSystemHealth },
  ),
  "data-inbox-autofill-addr": handleInboxAutofillAddr,
  "data-mode": handleModeSwitch,
  "data-resolve-ws-exc": handleResolveWsExc,
  "data-confirm-ready-wave": handleConfirmReadyWave,
  "data-ws-retry-weaver": handleWsRetryWeaver,
  "data-ws-lookup-order": (orderId) => {
    if (!orderId) return;
    openSpotlight();
    STATE.spotlightQuery = orderId;
    const inp = $("spotlightInput");
    if (inp) inp.value = orderId;
    return lookupSpotlightOrder(orderId);
  },
  "data-ws-download-xlsx": handleWsDownloadXlsx,
  "data-ws-run-selfcheck": (mode) => { openModal("selfCheckModal", renderSelfCheckModalBody); return triggerSelfCheck(mode === "light" ? "light" : "full", true); },
  "data-hold-pkg": handleHoldPkg,
  "data-release-hold-pkg": handleReleaseHoldPkg,
  "data-reassign-hold-pkg": (packageId) => packageId && runAdminAction("改派其他人", "admin.reassignManualHold", { packageId }, `包裹 ${packageId} 已重置回公共派单池改派`, { log: `暂挂包裹改派他人：${packageId}`, after: () => refreshOpenLookupCardsForPackage(packageId) }),
  "data-reset-cancelled-pickup": handleResetCancelledPickup,
  "data-pick-bag-qr": (code) => { if (code && STATE.bagStickerModal) { STATE.bagStickerModal.selectedCode = code; renderBagStickerQrModalBody(); } },
  "data-ws-confirm-weaver": handleWsConfirmWeaver,
  "data-ws-freight-weaver": handleWsFreightWeaver,
  "data-ws-wal-resolve": handleWsWalResolve,
  "data-release-cooling": (packageId) => packageId && runAdminAction("放行冷静期包裹", "admin.releaseCoolingPackage", { packageId }, "已放行，等待马上派给织女", { log: `放行冷静期包裹：${packageId}`, after: () => { if ($("coolingModal")?.open) renderCoolingModalBody(); } }),
  "data-wave": (v, btn) => { const raw = btn.getAttribute("data-blocked-weavers") || ""; return runAction(() => handleDispatchWave(v, undefined, raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : undefined), "工作站波次"); },
  "data-ship-weaver": (v) => runAction(() => handleDispatchWave("dispatch_single", v), "单发波次"),
  "data-refresh-overview": () => runAction(async () => { await refreshOverview(); renderAll(); showToast("待办队列已刷新"); }, "刷新队列"),
  "data-zoom-idx": (v, btn) => { STATE.lbTaskId = btn.getAttribute("data-zoom-task") || STATE.selectedId; STATE.lbPhotoIdx = Number(v || 0); openModal("lightbox", renderLightboxContent); },
  "data-chip": (c, btn) => {
    const tid = btn.getAttribute("data-chip-task") || "";
    if (tid && STATE.selectedId !== tid) { STATE.selectedId = tid; STATE.rejectChips.clear(); syncUrlFromState(); }
    if (STATE.rejectChips.has(c)) STATE.rejectChips.delete(c);
    else STATE.rejectChips.add(c);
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
  "data-csv-op": handleCsvOp,
  "data-toggle-yarn-stock": handleToggleYarnStock,
  "data-prod-switch": handleProdSwitch,
  "data-new-prod": handleNewProd,
  "data-reset-prod-draft": handleResetProdDraft,
  "data-toggle-yarn": handleToggleYarn,
  "data-add-module": handleProdAddModule,
  "data-add-part": handleProdAddPart,
  "data-add-round": handleProdAddRound,
  "data-rd-op": handleProdRoundOp,
  "data-pick-vid": handlePickVid,
  "data-pass-pct": handlePassPct,
  "data-toggle-region": handleToggleRegion,
  "data-release-wait": handleReleaseWait,
  "data-resync-addr": handleResyncAddr,
  "data-preflight-del": handlePreflightDel,
  "data-credit-delta": handleCreditDelta,
  "data-switch-pool": handleSwitchPool,
  "data-toggle-taking": handleToggleTaking,
  "data-toggle-style": handleToggleStyle,
  "data-toggle-rev": handleToggleRev,
  "data-redownload-batch": (batchId) => downloadCsvAdmin("重下打款表", "admin.redownloadBankPayoutCsv", { batchId }, () => `bank_payout_${batchId}.csv`, `已重下打款批次 ${batchId}`, { refresh: false, log: false }),
  "data-resale-settle": handleResaleSettle,
  "data-claim-recover": (id) => handleCourierClaim(id, false),
  "data-claim-bad": (id) => handleCourierClaim(id, true),
  "data-rf-op": (v) => { const [op, refundId] = v.split(":"); if (!refundId) return; return runAdminAction("退款审批", "admin.resolveRefund", { refundId, approve: op === "approve" }, op === "approve" ? "已同意原路退款" : "已驳回退款申请", { log: `退款单审批：${refundId} -> ${op}` }); },
  "data-driver": (rawDriver) => {
    const driver = rawDriver === "doudian_openapi" ? "doudian_openapi" : rawDriver === "ego_cdp" ? "ego_cdp" : null;
    if (!driver) return;
    return saveSettingsPatch("切换驱动", { doudian: { driver } }, `切换抖店通道驱动：${driver}`, `抖店自动化通道已切换为 ${driver}`, { extra: () => syncWorkstationChannelDriver(driver) });
  },
  "data-revoke-dev": (deviceId) => openConfirmDialog({
    title: `吊销设备凭证 ${deviceId}`,
    desc: "吊销后该设备无法再使用免密 refreshToken 续期，需要重新签发配对码。",
    okLabel: "立即吊销",
    danger: true,
    onConfirm: () => runAdminAction("吊销设备", "admin.revokeDeviceSession", { deviceId }, `设备 ${deviceId} 凭证已吊销`, {
      log: `已吊销设备凭证：${deviceId}`,
      reload: loadSettings,
      after: () => { if (STATE.issuedDeviceBanner?.deviceId === deviceId) STATE.issuedDeviceBanner = null; },
    }),
  }),
  "data-cool": (v) => updateDoudianCool("presaleCoolMin", Number(v), "预售冷静期"),
  "data-spot-cool": (v) => updateDoudianCool("spotCoolMin", Number(v), "现货冷静期"),
  "data-bag-replenish": handleBagReplenish,
});

/** @param {Event} e */
export async function handleGlobalClick(e) {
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
  if (STATE.envPopoverOpen && !clickedInEnv) {
    STATE.envPopoverOpen = false;
    if (!btn) { renderAll(); return; }
    const pop = $("envCapsulePopover");
    if (pop) pop.hidden = true;
    $("btnEnvCapsule")?.setAttribute?.("aria-expanded", "false");
  }
  if (!btn || btn.disabled || btn.hasAttribute?.("disabled")) return;
  if (btn.closest("#manualMenuPopover") && !btn.hasAttribute("data-toggle-manual-menu")) STATE.manualMenuOpen = false;
  const closeDlgId = btn.id ? CLOSE_DIALOGS[btn.id] : undefined;
  if (closeDlgId) return closeDialog(closeDlgId);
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

const DIRECT_STATE_INPUT = /** @type {Record<string, "csDraft" | "csLookupQuery" | "newDeviceName" | "yarnWeekKey">} */ ({
  csInputBox: "csDraft", inpCsLookupOrder: "csLookupQuery", inpDevName: "newDeviceName", yarnWeekKey: "yarnWeekKey",
});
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

/** @param {Event} e */
export function handleGlobalInput(e) {
  const el = e.target;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) return;
  if (el.id === "spotlightInput") { STATE.spotlightQuery = el.value; STATE.spotlightLookupCard = null; return renderSpotlightBody(); }
  if (el.id === "inpSsWeight") {
    const raw = el.value.trim();
    const num = raw === "" ? NaN : Number(raw);
    if (Number.isFinite(num) && num >= 0 && num <= 100) {
      STATE.safeStock.sasaWeightPct = Math.round(num);
      const lbl = document.querySelector('#safeStockBody label[for="inpSsWeight"]');
      if (lbl) lbl.textContent = computeSafeStockShareAllocation(STATE.studioAssets?.styles, STATE.safeStock.sasaWeightPct).label;
    }
    return;
  }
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
    if (tid) {
      setDictEntry(STATE.kitTrackingById, tid, el.value);
      if (STATE.kitTrackErrorById[tid]) { STATE.kitTrackErrorById = omitKey(STATE.kitTrackErrorById, tid); $(`kitTrackErr_${tid}`)?.remove(); }
    }
    return;
  }
  const directKey = DIRECT_STATE_INPUT[el.id];
  if (directKey) { setDictEntry(STATE, directKey, el.value); return; }
  if (el.id === "inpPeopleSearch") { if (!("isComposing" in e && e.isComposing)) { STATE.peopleSearch = el.value; STATE.peoplePage = 1; renderAll(); } return; }
  if (el.id === "inpProdTitle") {
    STATE.prod.title = el.value;
    if (STATE.prodNameError && el.value.trim()) { STATE.prodNameError = ""; const err = $("prodNameError"); if (err) { err.textContent = ""; err.hidden = true; } }
    saveProductDraftLocally();
    return patchProductDerivedUI();
  }
  if (el.id === "inpProdWaste") { STATE.prod.wasteRateBp = Math.round(Number(el.value || 0) * 100); saveProductDraftLocally(); return patchProductDerivedUI(); }
  const prodBind = PROD_INPUT_BIND[el.id];
  if (prodBind) {
    const [k, kind, patch] = prodBind;
    if (kind === "num") setDictEntry(STATE.prod, k, Number(el.value || 0));
    else setDictEntry(STATE.prod, k, el.value);
    saveProductDraftLocally();
    if (patch) patchProductDerivedUI();
    return;
  }
  if (el.hasAttribute("data-yarn-g")) { const yc = el.getAttribute("data-yarn-g"); if (yc !== null) { setDictEntry(STATE.prod.selectedYarns, yc, Number(el.value || 0)); saveProductDraftLocally(); return patchProductDerivedUI(); } }
  if (el.hasAttribute("data-rd-f")) {
    const [idx, field] = String(el.getAttribute("data-rd-f") || "").split(":"), rd = getActivePart().rounds?.[Number(idx)];
    if (rd) {
      if (field === "sts") setDictEntry(rd, "sts", Number(el.value || 0));
      else if (field === "r" || field === "text" || field === "note" || field === "videoId") setDictEntry(rd, field, el.value);
      saveProductDraftLocally();
      patchProductDerivedUI();
    }
  }
}

const isChk = (/** @type {HTMLInputElement | HTMLSelectElement} */ el) => el instanceof HTMLInputElement && el.checked;
const CHANGE_BY_ID = /** @type {Record<string, (el: HTMLInputElement | HTMLSelectElement) => void>} */ ({
  chkZeroRefund: (el) => { STATE.csvZeroRefund = isChk(el); renderAll(); },
  chkAutoDispatchNow: (el) => { STATE.csvAutoDispatchNow = isChk(el); renderAll(); },
  selPeoplePool: (el) => { STATE.peoplePoolFilter = el.value; STATE.peoplePage = 1; renderAll(); },
  selDevType: (el) => { STATE.newDeviceType = el.value; },
  selBagWeaver: (el) => { STATE.bagBindWeaver = el.value; renderAll(); },
  selBagQty: (el) => { STATE.bagBindQty = Number(el.value || 50); renderAll(); },
  selProdShip: (el) => { STATE.prod.shipMode = el.value; saveProductDraftLocally(); patchProductDerivedUI(); },
  selProdPubMode: (el) => { STATE.prod.publishMode = el.value; saveProductDraftLocally(); },
  chkProdZeroProfit: (el) => { STATE.prod.isZeroProfitSku = isChk(el); commitProd(); },
  chkProdCustom: (el) => { STATE.prod.enableCustom = isChk(el); commitProd(); },
  chkProdAutoSyncStock: (el) => { STATE.prod.autoSyncDoudianStock = isChk(el); commitProd(); },
  chkProdCreator: (el) => { STATE.prod.isCreatorCollab = isChk(el); commitProd(); },
  chkAuthPersist30d: (el) => { STATE.authIssue30dDevice = isChk(el); },
});

/** @param {Event} e */
export async function handleGlobalChange(e) {
  const el = e.target;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) return;
  if (el.hasAttribute("data-policy-select")) {
    const shipPolicy = el.value === "single" || el.value === "manual" ? el.value : "dual";
    return saveSettingsPatch("保存发件时间", { doudian: { shipPolicy } }, `调整自动发件时间：${shipPolicy}`, "发件时间规则已保存", { extra: syncWsSettingsIfOnline });
  }
  if (el.hasAttribute("data-ws-sync-mode")) {
    const syncMode = ["auto", "page_json", "scheduled_csv"].includes(el.value) ? el.value : "auto";
    return wsCfgPatch("切换同步策略", { syncMode }, `工作站同步策略已切换：${syncMode}`, `同步策略已切换为 ${syncMode}`, true);
  }
  if (el.hasAttribute("data-task-pickup")) {
    const uid = el.getAttribute("data-task-pickup") || "", task = STATE.tasks.find((t) => t.raw?.userId === uid);
    if (uid) STATE.pickupChoices.set(uid, el.value);
    if (task) task.pickupChoice = el.value;
    return renderAll();
  }
  if (el.hasAttribute("data-as-child-order")) {
    syncPartialRefundConfirmButton();
    return;
  }
  if (el.hasAttribute("data-settle-fail")) {
    const wid = el.getAttribute("data-settle-fail") || "";
    if (wid) {
      if (el instanceof HTMLInputElement && el.checked) STATE.settleFailedMap.set(wid, true);
      else STATE.settleFailedMap.delete(wid);
    }
    return renderSettlementModalBody();
  }
  if (["csvOrderFile", "csvRefundFile", "csvLogFile", "csvBillFile"].includes(el.id)) {
    return runAction(() => handleCsvFileSelection(/** @type {HTMLInputElement} */ (el)), "解析文件");
  }
  const changeFn = CHANGE_BY_ID[el.id];
  if (changeFn) changeFn(el);
}

/** @param {KeyboardEvent} e */
export function handleGlobalKeydown(e) {
  if (e.key === "Escape" && STATE.envPopoverOpen) {
    e.preventDefault?.();
    STATE.envPopoverOpen = false;
    renderAll();
    $("btnEnvCapsule")?.focus?.();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && String(e.key || "").toLowerCase() === "k") {
    e.preventDefault?.();
    if ($("spotlightModal")?.open) closeDialog("spotlightModal");
    else openSpotlight();
    return;
  }
  if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement)) return;
  if (e.target.id === "spotlightInput" && e.target.value.trim().length >= 6) {
    e.preventDefault();
    void lookupSpotlightOrder(e.target.value);
  } else if (e.target.getAttribute("data-rd-enter") === "1") {
    e.preventDefault();
    const pt = getActivePart(), n = pt.rounds.length;
    pt.rounds.push({ r: `R${n + 1}`, text: "", sts: pt.rounds[n - 1]?.sts || 12, note: "", videoId: "" });
    commitProd();
    const inputs = document.querySelectorAll("[data-rd-enter='1']"), last = inputs[inputs.length - 1];
    if (last instanceof HTMLElement) last.focus();
  } else if (e.target.id === "inpAuthPasscode") {
    e.preventDefault();
    $("btnAdminLoginSubmit")?.click();
  } else if (e.target.id === "inpCsLookupOrder") {
    e.preventDefault();
    void CLICK_BY_ID.btnCsLookupOrder?.(/** @type {HTMLElement} */ (e.target));
  }
}

async function boot() {
  resetWsUpdateTracking();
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
  renderAll();
  await bootstrapEndpoint();
  let bootedWsSnap = /** @type {import("./adminTypes.d.ts").WorkstationSnapshot | null} */ (null);
  const isolatedLocalDev = isIsolatedLocalDevPage();
  const customWsPort = hasCustomLoopbackWorkstationPort();
  if (isLoopbackOriginPage()) {
    const savedBeforeProbe = localStorageGet(DB_MODE_STORAGE_KEY);
    const shouldProbeWorkstation = !isolatedLocalDev || customWsPort || savedBeforeProbe === "prod";
    if (shouldProbeWorkstation) {
      bootedWsSnap = await probeLoopbackWorkstationStatus(1800, { markOnline: false });
    }
    if (bootedWsSnap) {
      const shouldAlignFreshToProd = !isolatedLocalDev && !savedBeforeProbe && bootedWsSnap.cloudEnvStage === "prod";
      const shouldHydrateMissingProd = getActiveDbMode() === "prod" && !isAdminAuthed();
      if (shouldAlignFreshToProd || shouldHydrateMissingProd) {
        await trySilentProdHydrateFromWorkstation({ runSelfCheck: false, ensureAutopilot: false, snapOverride: bootedWsSnap });
      }
    }
  }
  if (!isolatedLocalDev || customWsPort || Boolean(STATE.workstationToken)) {
    connectWsBridge();
  }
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
    addLog(`运营总控台已连上云端（${STATE.adminUser}）`);
    renderAll();
  }, "初始化加载");
  maybeRunAutoLightSelfCheck();
}
if (typeof document !== "undefined") void boot();
