import {
  HHMM_RE, STATE, addLog, callAdmin, captureEnvGuard, downloadTextFile, encodePairingCode,
  errMsg, fenToYuan, loadCatalogStudio, loadRecruitState, loadSettings, loadTickets, loadWeaversAndReviewers,
  parseBoundedInt, parseHHMMMinutes, refreshOverview, yuanToFenInt,
} from "../f3b3Core.js";
import {
  getActivePart, renderAll, renderBagStickerQrModalBody, renderCoolingModalBody, renderPartialRefundChildPicker,
  renderSettlementModalBody, renderYarnModalBody, syncPartialRefundConfirmButton,
} from "../f3b3Views.js";
import { setDictEntry } from "../safeHtml.js";
import { buildCourierClaimPayload } from "./csvChunking.js";
import { clearProductDraftLocally, initFreshProductDraft, restoreProductDraftLocally, saveProductDraftLocally } from "./productDraft.js";
import {
  $, applySettingsPatch, closeDialog, commitProd, downloadCsvAdmin, handleActionError, omitKey,
  openConfirmDialog, openModal, refreshDrawerIfOpen, refreshOpenLookupCardsForPackage, runAction, runAdminAction,
  safeRenderAll, saveSettingsPatch, showToast, switchTab, syncUrlFromState, val,
} from "./uiFeedback.js";
import {
  callWsSnap, maybeAutoRetryBlockedWeaver, syncWorkstationAddress, syncWsSettingsIfOnline,
  updateWorkstationTokenAndReconnect,
} from "./workstationBridgeController.js";

/** @typedef {import("../adminTypes.d.ts").AdminInboxTask} AdminInboxTask */

/** @param {AdminInboxTask} task @param {string} doneText @param {string} logMsg @param {string} toastMsg @param {boolean} [syncSel] */
async function finishInboxTask(task, doneText, logMsg, toastMsg, syncSel = true) {
  STATE.tasks = STATE.tasks.filter((t) => t.id !== task.id);
  STATE.rejectChips.clear();
  STATE.kitTrackingById = omitKey(STATE.kitTrackingById, task.id);
  STATE.kitTrackErrorById = omitKey(STATE.kitTrackErrorById, task.id);
  const resolved = { ...task, done: true, doneText };
  STATE.resolvedToday.unshift(resolved);
  if (STATE.resolvedToday.length > 30) STATE.resolvedToday.length = 30;
  STATE.selectedId = STATE.tasks[0]?.id || resolved.id;
  syncUrlFromState();
  if (logMsg) addLog(logMsg);
  if (toastMsg) showToast(toastMsg);
  await refreshOverview();
  if (syncSel && STATE.tasks[0] && !STATE.tasks.some((t) => t.id === STATE.selectedId)) {
    STATE.selectedId = STATE.tasks[0].id;
    syncUrlFromState();
  }
  renderAll();
}

/** @template {import("@wxtz/shared").AdminCloudAction} A @param {AdminInboxTask} task @param {A} action @param {import("@wxtz/shared").CloudCallPayload<A>} payload @param {string} done @param {string} log @param {string} toast @param {boolean} [syncSel] */
const runInbox = async (task, action, payload, done, log, toast, syncSel = true) => {
  await callAdmin(action, payload);
  return finishInboxTask(task, done, log, toast, syncSel);
};

/** @template {import("@wxtz/shared").AdminCloudAction} A @param {AdminInboxTask} task @param {A} action @param {import("@wxtz/shared").CloudCallPayload<A>} payload @param {string} done @param {string} log @param {string} toast @param {boolean} [syncSel] @returns {() => Promise<void>} */
const inboxStep = (task, action, payload, done, log, toast, syncSel = true) => () => runInbox(task, action, payload, done, log, toast, syncSel);

/** @param {string} packageId @param {AdminInboxTask | null} [task] @returns {Promise<void>} */
export async function handleConfirmPendingAftersaleRefund(packageId, task = null) {
  const pid = String(packageId || "").trim();
  if (!pid) return;
  const c = (STATE.overview?.aftersaleCases || []).find((x) => x.packageId === pid) || null;
  const extIds = Array.isArray(c?.externalOrderIds) ? c.externalOrderIds.filter(Boolean) : [];
  /** @param {string[] | undefined} confirmedExternalOrderIds */
  const execConfirm = (confirmedExternalOrderIds) => {
    const payload = confirmedExternalOrderIds && confirmedExternalOrderIds.length > 0
      ? { packageId: pid, confirmedExternalOrderIds }
      : { packageId: pid };
    const suffix = confirmedExternalOrderIds && confirmedExternalOrderIds.length > 0
      ? `（子单 ${confirmedExternalOrderIds.join("、")}）`
      : "";
    if (task) {
      return runInbox(
        task,
        "admin.confirmPendingAftersaleRefund",
        payload,
        `已确认退单并按阶段流转止损${suffix}`,
        `确认待审退单：${confirmedExternalOrderIds?.join(" / ") || c?.externalOrderIds?.[0] || pid}`,
        `已确认退单并按阶段止损${suffix}`,
      );
    }
    return runAdminAction(
      "确认待审退单",
      "admin.confirmPendingAftersaleRefund",
      payload,
      `已确认退单并止损 ${pid}${suffix}`,
      { log: `确认待审退单：${pid}${suffix}` },
    );
  };
  if (extIds.length > 1 && $("confirmModal") && $("cfmTitle") && $("cfmDetails") && $("btnCfmOk")) {
    openConfirmDialog({
      title: `多件合包局部退单确认（${pid}）`,
      desc: "请勾选买家实际退单的子订单号；未勾选的健康子单将自动拆单保留并解除冻结。",
      details: [],
      okLabel: "确认拆单退单",
      danger: true,
      onConfirm: async () => {
        const checked = [...document.querySelectorAll("#cfmDetails input[data-as-child-order]:checked")]
          .map((el) => (el instanceof HTMLInputElement ? el.value.trim() : ""))
          .filter(Boolean);
        if (checked.length === 0) {
          showToast("请至少勾选 1 个需要确认退单的子订单");
          return;
        }
        if (task) await runAction(() => execConfirm(checked), "确认待审退单");
        else await execConfirm(checked);
      },
    });
    renderPartialRefundChildPicker({ packageId: pid, aftersaleCase: c });
    syncPartialRefundConfirmButton();
    $("confirmModal")?.addEventListener?.("close", () => {
      const okBtn = $("btnCfmOk");
      if (okBtn) okBtn.disabled = false;
    }, { once: true });
    return;
  }
  return execConfirm(undefined);
}

/** @param {AdminInboxTask} task */
export async function executeInboxPrimary(task) {
  const r = task.raw, pkgId = String(r.packageId || ""), docId = String(r._id || ""), pid = pkgId || docId, uid = String(r.userId || "");
  /** @type {Record<string, (() => Promise<void>) | undefined>} */
  const asDirect = {
    pending_review: () => handleConfirmPendingAftersaleRefund(pkgId, task),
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
    if (!track) {
      setDictEntry(STATE.kitTrackErrorById, task.id, "请先填写开工套装快递单号后再确认寄出");
      renderAll();
      $(`kitTrack_${task.id}`)?.focus();
      return;
    }
    return runInbox(task, "admin.shipStarterKit", { userId: uid, trackingNo: track }, `开工套装已寄出（单号 ${track}）`, `寄出新手包：${uid} (${track})`, `已标记寄出开工套装 ${track}`);
  }
  if (task.kind === "payout") {
    STATE.activeSettleBatchId = task.batchId || "";
    STATE.settleFailedMap.clear();
    return openModal("settlementModal", renderSettlementModalBody);
  }
  await refreshOverview();
  renderAll();
}

/** @param {AdminInboxTask} task @param {boolean} [isRetakeOnly] */
export async function executeInboxSecondary(task, isRetakeOnly = false) {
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
      reviewId: docId,
      approve: false,
      rejectPartTags: isRetakeOnly ? ["重拍照片"] : (chips.length ? chips : ["细节返工"]),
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
    addLog(`重下打款 CSV：${bid}`);
    return showToast(`已下载批次 ${bid} 打款 CSV`);
  }
  if (task.kind === "ticket_alert") {
    STATE.csSelectedId = r._id || "";
    return switchTab("cs");
  }
  const idx = STATE.tasks.findIndex((t) => t.id === task.id);
  const nextTask = STATE.tasks.length > 1 ? STATE.tasks[(idx + 1) % STATE.tasks.length] : undefined;
  if (nextTask) {
    STATE.selectedId = nextTask.id;
    syncUrlFromState();
    renderAll();
  }
  showToast("已跳过当前条目，留在待办队列");
}

const WS_AUTO_CFG_IDS = [
  "cfgWsPrimaryCarrier", "cfgWsFallbackCarrier", "cfgWsMaxFreightYuan",
  "cfgWsReconcileTime", "cfgWsMorningDispatchTime", "cfgWsDispatchTime",
];
const hasWsAutoConfigInputs = () => WS_AUTO_CFG_IDS.some((id) => Boolean($(id)));

export function readWsAutoConfigPatch() {
  const patch = /** @type {Partial<import("../adminTypes.d.ts").WorkstationConfig>} */ ({});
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

export async function handleSaveWsAutoSettings() {
  if (!STATE.wsOnline) throw new Error("本机电脑助手未连接，无法保存本机快递与钟点配置");
  const patch = readWsAutoConfigPatch();
  if (Object.keys(patch).length === 0) throw new Error("未检测到可保存的快递或钟点字段");
  const guard = captureEnvGuard();
  await callWsSnap("/api/workstation/config", patch);
  if (!guard.isCurrent()) return;
  addLog(`已更新本机快递与钟点：${patch.primaryCarrier || "-"}/${patch.fallbackCarrier || "-"} · 上限 ¥${fenToYuan(patch.maxFreightFen ?? 600)} · ${patch.reconcileTimeCst || ""}/${patch.morningDispatchTimeCst || ""}/${patch.dispatchTimeCst || ""}`);
  showToast("快递规则与自动钟点已保存");
  renderAll();
}

export function handleSaveAllScheduleSettings() {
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
      dispatchStart,
      dispatchEnd,
      reviewSlaHours: pI("cfgRevSla", "审照超时升运营", 1, 24),
      miniappHorizonDays: pI("cfgHorMini", "小程序排队上限", 1, 30),
      douyinHorizonDays: pI("cfgHorDy", "抖店预售排队上限", 1, 30),
      cancelFreeHours: pI("cfgCancelFree", "无责退单窗", 1, 72),
      stallPingHours: pI("cfgStallPing", "队首询问小时", 6, 96),
      stallReclaimHours: pI("cfgStallReclaim", "超时收回小时", 1, 48),
      stockClearDays: pI("cfgClearDays", "余货提醒天数", 1, 90),
    },
    yarn: {
      skeinRedeemUnitFen: pF("cfgSkeinVal", "每团毛线折算", 50, 50_000),
      minShipSkeins: pI("cfgMinSkein", "起发团数", 1, 100),
      shippingFeeInProvFen: pF("cfgYarnIn", "省内运费", 0, 20_000),
      shippingFeeCrossProvFen: pF("cfgYarnOut", "跨省运费", 0, 20_000),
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

export function handleSaveEntitySettings() {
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

/** @param {string} batchId */
export const confirmVoidBatch = (batchId) => openConfirmDialog({
  title: `作废未打款工资批次 ${batchId}`,
  desc: "作废后该批次所有织女金额将原路退回待结余额，不会写入已打款复式账本。",
  okLabel: "确认作废",
  danger: true,
  onConfirm: () => runAdminAction("作废批次", "admin.voidSettlementBatch", { batchId, reason: "运营后台作废未汇出批次" }, `批次 ${batchId} 已作废`, { close: "settlementModal", log: `已作废工资批次：${batchId}` }),
});

/** @template {import("@wxtz/shared").AdminCloudAction} A @param {string} label @param {A} action @param {import("@wxtz/shared").CloudCallPayload<A>} payload @param {string} log @param {string} toast @param {boolean} [alsoOv] @param {(() => unknown) | undefined} [extraAfter] */
const runWeaverAct = (label, action, payload, log, toast, alsoOv = false, extraAfter = undefined) => runAdminAction(label, action, payload, toast, {
  log,
  reload: alsoOv ? () => Promise.all([loadWeaversAndReviewers(), refreshOverview()]) : loadWeaversAndReviewers,
  after: () => { refreshDrawerIfOpen(); extraAfter?.(); },
});

/** @param {string} refundId @param {boolean} isBad */
export const handleCourierClaim = (refundId, isBad) => runAction(async () => {
  const rawYuan = $(`inpClaim_${refundId}`)?.value, claimRefNo = val(`inpClaimRef_${refundId}`);
  await callAdmin("admin.recordCourierClaimRecovery", buildCourierClaimPayload({ refundId, isBad, rawYuan, claimRefNo }));
  addLog(`快递丢件理赔核销：${refundId} (${isBad ? "坏账" : `¥${rawYuan} · 单号 ${claimRefNo}`})`);
  showToast(isBad ? "已登记快递理赔坏账核销" : "快递赔付到账核销完成");
  await refreshOverview();
  renderAll();
}, "理赔核销");

/** @param {string} field @param {number} mins @param {string} label */
export const updateDoudianCool = (field, mins, label) =>
  saveSettingsPatch(`保存${label}`, { doudian: { [field]: mins } }, `调整${label}：${mins} 分钟`, `${label}已保存为 ${mins} 分钟`, { extra: syncWsSettingsIfOnline });

/** @param {string} label @param {Partial<import("../adminTypes.d.ts").RecruitAdminState>} patch @param {string} log @param {string} toast */
const runRecruitCfg = (label, patch, log, toast) => runAdminAction(label, "admin.setConfig", {
  key: "recruitPolicy",
  value: { passPercentile: STATE.recruitState.passPercentile, regionGates: STATE.recruitState.regionGates, quizBank: STATE.recruitState.quizBank, ...patch },
}, toast, { refresh: false, log, after: () => {
  if (patch.passPercentile !== undefined) STATE.recruitState.passPercentile = patch.passPercentile;
  if (patch.quizBank !== undefined) STATE.recruitState.quizBank = patch.quizBank;
  if (patch.waitingByRegion !== undefined) STATE.recruitState.waitingByRegion = patch.waitingByRegion;
  if (patch.regionGates !== undefined) STATE.recruitState.regionGates = patch.regionGates;
} });

export async function handlePruneOtherDevices() {
  const keepDeviceId = STATE.wsOnline ? String(STATE.wsSnapshot?.config?.deviceId || "").trim() : "";
  const res = await callAdmin("admin.revokeDeviceSession", { revokeAll: true, ...(keepDeviceId ? { keepDeviceId } : {}) });
  const count = Number(res?.revokedCount || 0);
  if (count > 0 && STATE.issuedDeviceBanner && STATE.issuedDeviceBanner.deviceId !== keepDeviceId) STATE.issuedDeviceBanner = null;
  await loadSettings();
  safeRenderAll();
  const msg = count > 0
    ? `已清理 ${count} 台多余授权设备${keepDeviceId ? "（已保留当前本机工作站）" : ""}`
    : "当前没有多余的授权设备";
  addLog(msg);
  showToast(msg);
}

export const handleIssueDevice = () => runAction(async () => {
  const deviceType = "win11_helper", deviceLabel = val("inpDevName") || "Win11 电脑助手";
  STATE.newDeviceType = deviceType;
  STATE.newDeviceName = "";
  const data = await callAdmin("admin.issueDeviceSession", { deviceLabel, deviceType, replaceExisting: true });
  const pairingCode = encodePairingCode(STATE.endpointUrl, data);
  STATE.issuedDeviceBanner = { deviceId: data.deviceId, pairingCode, label: deviceLabel };
  await loadSettings();
  addLog(`签发 30 天免密设备凭证：${deviceLabel} (${data.deviceId})`);
  showToast("已签发 30 天免密配对码");
  renderAll();
}, "签发配对码");

/** @param {string} inputId @param {string} setLog @param {string} clrLog @param {string} setToast @param {string} clrToast @param {boolean} [shouldRender] */
export function applyWorkstationTokenInput(inputId, setLog, clrLog, setToast, clrToast, shouldRender = false) {
  const tok = val(inputId);
  addLog(tok ? setLog : clrLog);
  showToast(tok ? setToast : clrToast);
  updateWorkstationTokenAndReconnect(tok);
  if (shouldRender) renderAll();
}

export function handleCsSend() {
  const ticketId = STATE.csSelectedId, reply = val("csInputBox", STATE.csDraft);
  if (!ticketId || !reply) return handleActionError(new Error(ticketId ? "请输入回复内容" : "请先选择一条工单"), "工单结案");
  return runAdminAction("工单结案", "admin.resolveTicket", { ticketId, reply, nextStatus: "resolved" }, "回复已提交并结案", {
    log: `客服回复并结案工单：${ticketId}`,
    reload: () => { STATE.csDraft = ""; return Promise.all([loadTickets(), refreshOverview()]); },
  });
}

export const handleCsLookupOrder = () => runAction(async () => {
  const externalOrderId = val("inpCsLookupOrder", STATE.csLookupQuery);
  STATE.csLookupQuery = externalOrderId;
  if (!externalOrderId) throw new Error("请输入抖店订单号");
  STATE.csLookupCard = await callAdmin("admin.lookupOrderFulfillmentCard", { externalOrderId });
  renderAll();
}, "订单透视");

export function handleProdClone() {
  const s = String(Date.now());
  STATE.activeProdKey = "";
  STATE.prod = JSON.parse(JSON.stringify(STATE.prod));
  Object.assign(STATE.prod, {
    skuCode: `${String(STATE.prod.skuCode || "TZ-NEW").replace(/-\d+$/, "")}-${s.slice(-3)}`,
    patternId: `pat_clone_${s.slice(-4)}`,
    title: `${String(STATE.prod.title || "新款手工挂件").slice(0, 22)}新款`,
  });
  STATE.prodNameError = "";
  commitProd("已复制当前款为新草稿");
}

export function handleRevSave() {
  const displayName = val("inpRevName"), username = val("inpRevAcc"), password = val("inpRevPwd"), boundUserId = val("selRevBound");
  if (!displayName || !username) return handleActionError(new Error("请填写审核员姓名与登录账号"), "保存审核员");
  return runAdminAction("保存审核员", "admin.upsertReviewer", { username, displayName, ...(password ? { password } : {}), boundUserId }, `审核员 ${displayName} 已保存`,
    { close: "reviewerModal", log: `保存专职审核员：${username}`, reload: loadWeaversAndReviewers });
}

export function handleExportYarnCsv() {
  const weekKey = val("yarnWeekKey", STATE.yarnWeekKey);
  if (!weekKey) return handleActionError(new Error("请填写周次（如 2026W48）"), "导出毛线表");
  STATE.yarnWeekKey = weekKey;
  return downloadCsvAdmin("导出毛线表", "admin.exportSupplierYarnCsv", { weekKey }, (r) => `supplier_yarn_${r.exportBatchId || weekKey}.csv`,
    (r) => `已导出 ${weekKey} 供应商毛线发货表（${r.exportedClaimCount ?? 0} 笔）`,
    { refresh: false, log: (r) => `导出毛线发货 CSV：${weekKey}（${r.exportedClaimCount ?? 0} 笔）` });
}

export function handleRedownloadYarnCsv() {
  const exportBatchId = val("yarnWeekKey", STATE.yarnWeekKey);
  return downloadCsvAdmin("重下毛线表", "admin.redownloadSupplierYarnCsv", { exportBatchId }, (r) => `supplier_yarn_${r.exportBatchId || exportBatchId}.csv`,
    `已重下批次 ${exportBatchId} 毛线表`, { refresh: false, log: false });
}

/** @param {string} msg */
function setPayoutErrorBanner(msg) {
  if (typeof document === "undefined") return;
  document.querySelectorAll("[data-payout-error-banner]").forEach((el) => el.remove());
  if (!msg) return;
  const host = $("btnExportBankPayout")?.closest?.(".grouped-list") ?? $("appRoot");
  if (!host?.parentNode) return;
  const banner = document.createElement("div");
  banner.className = "transparent-box c-err";
  banner.setAttribute("role", "alert");
  banner.setAttribute("data-payout-error-banner", "1");
  banner.textContent = msg;
  host.parentNode.insertBefore(banner, host.nextSibling);
}

export function handleExportBankPayout() {
  return runAction(async () => {
    setPayoutErrorBanner("");
    /** @type {import("@wxtz/shared").CloudActionOutput<"admin.exportBankPayoutCsv">} */
    let r;
    try {
      r = await callAdmin("admin.exportBankPayoutCsv", {});
    } catch (err) {
      const msg = errMsg(err);
      const alertText = `生成打款表失败（已中止建批）：${msg}`;
      setPayoutErrorBanner(alertText);
      addLog(`⚠️ ${alertText}`);
      showToast(alertText, 8000);
      return;
    }
    const failed = Array.isArray(r?.decryptFailedWeavers) ? r.decryptFailedWeavers : [];
    if (failed.length > 0) {
      const summary = failed.slice(0, 5).map((f) => `${f.weaverId}(${f.reason || "解密失败"})`).join("、");
      const alertText = `银行卡解密失败（共 ${failed.length} 人：${summary}${failed.length > 5 ? " 等" : ""}），已拦截导出，请检查密钥或通知织女重绑银行卡`;
      setPayoutErrorBanner(alertText);
      addLog(`⚠️ ${alertText}`);
      showToast(alertText, 8000);
      return;
    }
    const unbound = Array.isArray(r?.skippedUnboundWeavers) ? r.skippedUnboundWeavers.length : 0;
    const suffix = unbound > 0 ? `（另有 ${unbound} 人未绑卡暂留余额）` : "";
    downloadTextFile(`bank_payout_${r.batchId}.csv`, String(r.csvContent || "").replace(/^\uFEFF/, ""));
    addLog(`生成 14 天工资打款表：${r.batchId}（${r.payeeCount} 人 · ¥${fenToYuan(r.totalAmountFen || 0)}）${suffix}`);
    showToast(`已生成批次 ${r.batchId}（${r.payeeCount} 人 · ¥${fenToYuan(r.totalAmountFen || 0)}）${suffix}`);
    await refreshOverview();
    renderAll();
  }, "生成打款表");
}

export function handleSettleConfirm() {
  const batchId = STATE.activeSettleBatchId, failedWeaverIds = [...STATE.settleFailedMap.keys()];
  return batchId && runAdminAction("工资核销", "admin.confirmBankPayoutPaid", { batchId, ...(failedWeaverIds.length ? { failedWeaverIds } : {}) },
    (r) => `已核销落复式账本：成功 ${r.paidPayees} 人，退票 ${r.failedPayees} 人`,
    { close: "settlementModal", log: (r) => `工资核销落账：${batchId}（成功 ${r.paidPayees} 人 / 退票 ${r.failedPayees} 人）` });
}

export function handleViewUnusedBagStickers() {
  const weaverId = val("selBagWeaver", STATE.bagBindWeaver);
  if (!weaverId) return handleActionError(new Error("请先选择织女"), "查看未用袋码");
  return runAction(async () => {
    const res = await callAdmin("admin.listWeaverUnusedBagStickers", { weaverId, limit: 50 });
    STATE.bagStickerModal = { ...res, selectedCode: Array.isArray(res?.items) && res.items[0]?.code ? res.items[0].code : "" };
    openModal("bagStickerQrModal", renderBagStickerQrModalBody);
  }, "查看未用袋码");
}

export function handleGenBagStickers() {
  const weaverId = val("selBagWeaver", STATE.bagBindWeaver);
  if (!weaverId) return handleActionError(new Error("请先选择织女"), "生成袋码");
  let qty;
  try {
    qty = parseBoundedInt($("selBagQty")?.value ?? STATE.bagBindQty, "袋码数量", 1, 500);
  } catch (err) {
    return handleActionError(err, "生成袋码");
  }
  return downloadCsvAdmin("生成袋码", "admin.generateBagStickers", { weaverId, qty }, (r) => `bag_stickers_${r.batchId}.csv`,
    (r) => `已生成并下载 ${r.createdCount} 枚专属袋码 CSV`,
    { log: (r) => `生成织女专属袋码：${r.weaverNo || weaverId} × ${r.createdCount} 枚`, reload: loadSettings });
}

export function handleSaveLegalCfg() {
  const contractVersion = val("cfgLegalVersion"), contractTitle = val("cfgLegalTitle");
  if (!contractVersion || !contractTitle) return handleActionError(new Error("请填写协议版本号与标题"), "保存协议");
  return saveSettingsPatch("保存协议", {
    legal: { contractVersion, contractTitle, contractSummary: val("cfgLegalSummary"), contractBody: String($("cfgLegalBody")?.value ?? "") },
  }, `更新法务协议版本：${contractVersion}`, `法务协议版本 ${contractVersion} 已保存`, { extra: () => { STATE.showLegalEditor = false; } });
}

/** @param {string} uid */
export function handleInboxAutofillAddr(uid) {
  const t = STATE.tasks.find((x) => x.kind === "address_sync" && x.raw?.userId === uid);
  return t && runAction(async () => {
    if (!STATE.wsOnline) throw new Error("本机助手未在线，无法自动打开抖店填表");
    const w = t.raw, a = w.address || {};
    const res = await syncWorkstationAddress({
      kind: "prefill_new",
      weaverId: w.userId,
      weaverNo: w.weaverNo,
      alias: w.doudianAddressAlias || w.weaverNo,
      contactPhone: a.contactPhone || "",
      province: a.province || "",
      city: a.city || "",
      district: a.district || "",
      detail: a.detail || "",
      smartFillLine: w.smartFillLine || "",
      ...(w?.doudianAddrSyncState === "dirty_addr_changed" ? { allowDirtyAddressReplace: true } : {}),
    }, { timeoutMs: 60_000 });
    if (!res?.readyForSmsInput && !res?.syncedDirectly) throw new Error(res?.blockReason || "抖店新址弹窗预填未就绪，请先核查地址库或老地址");
    if (res?.syncedDirectly) {
      await callAdmin("admin.syncWeaverDoudianAddress", { userId: uid, state: "synced" });
      addLog(`已通过接口直建并同步织女地址：${w.doudianAddressAlias || w.weaverNo}`);
      showToast("已直接同步到抖店地址库并标记就绪", 5000);
      await refreshOverview();
      return;
    }
    addLog(`已在抖店预填新织女地址：${w.doudianAddressAlias || w.weaverNo}`);
    showToast(res?.detail || "已在抖店填好地址，请切到浏览器收短信验证码保存后回这里点确认", 6000);
  }, "抖店自动填址");
}

/** @param {string} packageId @param {HTMLElement} btn */
export function handleHoldPkg(packageId, btn) {
  if (!packageId) return;
  const reason = String(btn?.getAttribute?.("data-hold-reason") || "").trim() || "运营后台手动暂挂防自动发件";
  const execHold = () => runAdminAction("暂挂防自动发件", "admin.holdPackage", { packageId, reason }, `包裹 ${packageId} 已暂挂防自动发件（转入人工改派）`,
    { log: `手动暂挂包裹防自动发件：${packageId}`, after: async () => { if ($("coolingModal")?.open) renderCoolingModalBody(); await refreshOpenLookupCardsForPackage(packageId); } });
  if ($("confirmModal") && $("cfmTitle") && $("btnCfmOk")) {
    return openConfirmDialog({
      title: `暂挂包裹 ${packageId} 防自动发件`,
      desc: "暂挂后将立即从自动发件波次和派单队列移出，转入人工改派（manual_hold），不会自动预约快递。",
      details: [{ k: "包裹编号", v: packageId }, { k: "暂挂原因", v: reason }],
      okLabel: "确认暂挂",
      danger: true,
      onConfirm: execHold,
    });
  }
  return execHold();
}

/** @param {string} packageId @param {HTMLElement} btn */
export function handleReleaseHoldPkg(packageId, btn) {
  if (!packageId) return;
  const reason = String(btn?.getAttribute?.("data-release-reason") || "").trim() || "运营后台确认恢复原状态";
  return runAdminAction("解除暂挂", "admin.releaseManualHold", { packageId, reason }, `包裹 ${packageId} 已解除暂挂，恢复原状态`,
    { log: `解除包裹人工暂挂：${packageId}`, after: () => refreshOpenLookupCardsForPackage(packageId) });
}

/** @param {string} packageId @param {HTMLElement} btn */
export function handleResetCancelledPickup(packageId, btn) {
  if (!packageId) return;
  const trackingNo = String(btn?.getAttribute?.("data-tracking-no") || "").trim();
  const execReset = () => runAdminAction("重置已取消运单", "admin.resetCancelledDouyinPickup",
    { packageId, ...(trackingNo ? { trackingNo } : {}), reason: "运营确认抖店已手动取消寄件，重置待重发" },
    (r) => r?.alreadyReset ? `包裹 ${packageId} 已是待重发状态` : `已解绑作废运单 ${trackingNo || r?.voidedTrackingNo || ""}，包裹重回待发队列`,
    { log: `重置抖店已取消运单：${packageId}${trackingNo ? ` (${trackingNo})` : ""}`, after: () => refreshOpenLookupCardsForPackage(packageId) });
  if ($("confirmModal") && $("cfmTitle") && $("btnCfmOk")) {
    return openConfirmDialog({
      title: `确认重置已取消运单（${packageId}）`,
      desc: "仅在确认该运单已在抖店手动取消寄件后执行。重置后旧运单号将记入作废列表，包裹重新回到待发队列，可重新自动预约取件。",
      details: [{ k: "包裹编号", v: packageId }, ...(trackingNo ? [{ k: "已取消运单号", v: trackingNo }] : [])],
      okLabel: "确认重置待重发",
      danger: true,
      onConfirm: execReset,
    });
  }
  return execReset();
}

/** @param {string} code */
export function handleToggleYarnStock(code) {
  const y = (STATE.studioAssets.yarns || []).find((x) => x._id === code);
  if (!y) return;
  const next = /** @type {"active" | "out_of_stock"} */ (y.status === "active" ? "out_of_stock" : "active");
  const itemType = y.itemType === "accessory_kit" || y.itemType === "material_pack" ? y.itemType : "yarn";
  return runAdminAction("切换毛线状态", "admin.upsertYarn", {
    _id: y._id,
    name: y.name || y._id,
    itemType,
    unitWeightG: Number(y.unitWeightG ?? 50),
    unitCostFen: Number(y.unitCostFen ?? 400),
    supplierSkuCode: y.supplierSkuCode || y._id,
    ...(y.brand !== undefined ? { brand: y.brand } : {}),
    ...(y.isBase12 !== undefined ? { isBase12: y.isBase12 } : {}),
    ...(y.isMaterialPack !== undefined ? { isMaterialPack: y.isMaterialPack } : {}),
    ...(y.packItems !== undefined ? { packItems: y.packItems } : {}),
    ...(y.supplierId !== undefined ? { supplierId: y.supplierId } : {}),
    status: next,
  }, `${y.name} 已切为${next === "active" ? "有货" : "断色"}`, { log: `毛线库存切换：${code} -> ${next}`, reload: loadCatalogStudio, after: () => { if ($("yarnModal")?.open) renderYarnModalBody(); } });
}

/** @param {string} tid */
export function handleProdSwitch(tid) {
  if (tid === "chkProdZeroProfit") STATE.prod.isZeroProfitSku = !STATE.prod.isZeroProfitSku;
  else if (tid === "chkProdAutoSyncStock") STATE.prod.autoSyncDoudianStock = STATE.prod.autoSyncDoudianStock === false;
  else if (tid === "chkProdCustom") STATE.prod.enableCustom = !STATE.prod.enableCustom;
  commitProd();
}

export function handleNewProd() {
  if ((STATE.activeProdKey || !STATE.prodDraftRestored) && restoreProductDraftLocally({ onlyUnsavedNew: true })) {
    renderAll();
    return showToast("已恢复上次未发布的新商品草稿");
  }
  clearProductDraftLocally();
  initFreshProductDraft();
  renderAll();
  showToast("已初始化新款式草稿");
}

export function handleResetProdDraft() {
  clearProductDraftLocally();
  initFreshProductDraft();
  renderAll();
  showToast("已清空本地草稿并重置");
}

/** @param {string} code */
export function handleToggleYarn(code) {
  if (code in STATE.prod.selectedYarns) {
    if (Object.keys(STATE.prod.selectedYarns).length <= 1) return showToast("至少保留 1 种毛线色号");
    STATE.prod.selectedYarns = omitKey(STATE.prod.selectedYarns, code);
  } else {
    setDictEntry(STATE.prod.selectedYarns, code, 15);
  }
  commitProd();
}

export function handleProdAddModule() {
  STATE.prod.parts.push({
    name: "标准圆头",
    rounds: [
      { r: "R1", text: "环形起针 6X", sts: 6, note: "拉紧收口", videoId: "vid_magic_ring" },
      { r: "R2", text: "6V 加针", sts: 12, note: "均匀紧实", videoId: "" },
      { r: "R3", text: "6(X,V)", sts: 18, note: "", videoId: "" },
    ],
  });
  STATE.prod.activePartIdx = STATE.prod.parts.length - 1;
  commitProd("已插入「标准圆头」复用部件");
}

export function handleProdAddPart() {
  STATE.prod.parts.push({ name: `部件 ${STATE.prod.parts.length + 1}`, rounds: [{ r: "R1", text: "环形起针 6X", sts: 6, note: "", videoId: "" }] });
  STATE.prod.activePartIdx = STATE.prod.parts.length - 1;
  commitProd();
}

export function handleProdAddRound() {
  const pt = getActivePart();
  pt.rounds.push({ r: `R${pt.rounds.length + 1}`, text: "不加不减短针", sts: 12, note: "", videoId: "" });
  commitProd();
}

/** @param {string} v */
export function handleProdRoundOp(v) {
  const [op, idxStr] = v.split(":"), idx = Number(idxStr), rds = getActivePart().rounds;
  const curRd = rds[idx], prevRd = rds[idx - 1], nextRd = rds[idx + 1];
  if (op === "up" && idx > 0 && curRd && prevRd) rds.splice(idx - 1, 2, curRd, prevRd);
  else if (op === "down" && idx >= 0 && curRd && nextRd) rds.splice(idx, 2, nextRd, curRd);
  else if (op === "ins") rds.splice(idx + 1, 0, { r: `R${idx + 2}`, text: "不加不减短针", sts: curRd?.sts || 12, note: "", videoId: "" });
  else if (op === "del" && rds.length > 1) {
    const [removed] = rds.splice(idx, 1);
    if (!removed) return;
    STATE.lastUndo = { kind: "round_delete", partIdx: STATE.prod.activePartIdx, idx, round: removed };
    saveProductDraftLocally();
    renderAll();
    return showToast(`已删除 ${removed.r || `第 ${idx + 1} 圈`}`, 5200, { canUndo: true });
  }
  commitProd();
}

/** @param {string} vid */
export function handlePickVid(vid) {
  const t = STATE.vidPickTarget, rd = t && STATE.prod.parts[t.partIdx]?.rounds?.[t.roundIdx];
  if (rd) rd.videoId = vid;
  closeDialog("videoPickerModal");
  commitProd();
}

/** @param {string} v */
export const handlePassPct = (v) => {
  const pct = Number(v);
  return runRecruitCfg("保存分位线", { passPercentile: pct }, `调整招募分位放行线：前 ${pct}%`, `已保存分位放行线：前 ${pct}%`);
};

/** @param {string} rkey */
export const handleToggleRegion = (rkey) => runRecruitCfg(
  "切换大区",
  { regionGates: (STATE.recruitState.regionGates || []).map((g) => (g.key === rkey ? { ...g, open: !g.open } : g)) },
  `切换大区招募开关：${rkey}`,
  "大区开放状态已持久化保存",
);

/** @param {string} rkey */
export function handleReleaseWait(rkey) {
  const uid = String(STATE.recruitState.waitingByRegion?.[rkey]?.[0] ?? "");
  return uid && runAdminAction("开闸放行", "admin.funnelReleaseWaitCapacity", { userId: uid }, `已放行 ${uid} 进入待签约阶段`, {
    log: `大区 ${rkey} 开闸放行等候池织女：${uid}`,
    reload: () => Promise.all([loadRecruitState(), refreshOverview()]),
  });
}

/** @param {string} v */
export function handleResyncAddr(v) {
  const [userId, rawState] = v.split(":");
  const state = rawState === "pending_sync" || rawState === "synced" || rawState === "dirty_addr_changed" || rawState === "cold_evicted" || rawState === "retired" ? rawState : null;
  return userId && state && runWeaverAct(
    "同步地址态",
    "admin.syncWeaverDoudianAddress",
    { userId, state },
    `织女地址态变更：${userId} -> ${state}`,
    state === "synced" ? "已确认地址已同步" : "已更新地址状态",
    true,
    () => { if (state === "synced") maybeAutoRetryBlockedWeaver(userId, (STATE.weavers || []).find((x) => x.userId === userId)?.weaverNo); },
  );
}

/** @param {string} v */
export function handlePreflightDel(v) {
  const [userId, weaverNo] = v.split(":");
  if (!userId || !weaverNo) return;
  const w = STATE.weavers.find((x) => x.userId === userId);
  const dirtyFlag = w?.doudianAddrSyncState === "dirty_addr_changed" ? { allowDirtyAddressReplace: true } : {};
  return runAction(async () => {
    if (STATE.wsOnline) {
      const guard = captureEnvGuard();
      const res = await syncWorkstationAddress({ kind: "verify_delete_3locks", weaverId: userId, weaverNo, senderAlias: w?.doudianAddressAlias || weaverNo, ...dirtyFlag });
      if (!guard.isCurrent()) return;
      const locks = Array.isArray(res?.locks) ? res.locks.map((/** @type {{ passed?: boolean; label?: string }} */ l) => `${l.passed ? "✅" : "⛔"} ${l.label}`).join(" · ") : "";
      const summary = res?.blockReason || locks || (res?.safeToDelete ? "检查通过，可安全删址" : "存在阻塞项，暂不能删址");
      STATE.lastDeletePreflight = { weaverNo, ok: Boolean(res?.safeToDelete), summary };
      showToast(`删址检查：${summary}`, 5000);
    } else {
      const res = await callAdmin("admin.checkWeaverAddressDeletePreflight", { userId, ...dirtyFlag }), ok = Boolean(res?.canDelete ?? false);
      const reason = res?.reason || (Array.isArray(res?.inFlightPackageIds) && res.inFlightPackageIds.length ? `存在 ${res.inFlightPackageIds.length} 个在途/待撤抖店包裹` : "") || (ok ? "云端检查通过（助手离线，删前请核对非默认退货址）" : "存在在途单或未结包裹，暂不能删址");
      STATE.lastDeletePreflight = { weaverNo, ok, summary: reason };
      showToast(`删址检查：${reason}`);
    }
    renderAll();
    refreshDrawerIfOpen();
  }, "删址检查");
}

/** @param {string} v */
export const handleCreditDelta = (v) => {
  const [userId, s] = v.split(":");
  return userId && runWeaverAct("调整信用分", "admin.manageWeaverStatus", { userId, creditScore: Number(s) }, `调整织女信用分：${userId} -> ${s}`, `信用分已调整为 ${s}`);
};

/** @param {string} v */
export const handleSwitchPool = (v) => {
  const [userId, rawPool] = v.split(":"), pool = rawPool === "live" ? "live" : rawPool === "mp" ? "mp" : null;
  return userId && pool && runWeaverAct("切换渠道", "admin.promoteWeaverPool", { userId, pool }, `织女切池：${userId} -> ${pool}`, `已切换为${pool === "live" ? "可接抖店" : "仅小程序"}`, true);
};

/** @param {string} v */
export const handleToggleTaking = (v) => {
  const [userId, f] = v.split(":"), on = f === "1";
  return userId && runWeaverAct("切换接单开关", "admin.manageWeaverStatus", { userId, acceptingOrders: on }, `切换织女接单开关：${userId} -> ${on ? "开" : "关"}`, `已${on ? "开启" : "暂停"}该织女接单`);
};

/** @param {string} v */
export const handleToggleStyle = (v) => {
  const [weaverId, skuCode, f] = v.split(":"), cert = f === "1";
  return weaverId && skuCode && runWeaverAct("款式认证", "admin.toggleStyleEnrollment", { weaverId, skuCode, certified: cert }, `${cert ? "开通" : "撤销"}款式认证：${weaverId} · ${skuCode}`, `已${cert ? "认证" : "撤销"} ${skuCode}`);
};

/** @param {string} rid */
export function handleToggleRev(rid) {
  const rev = STATE.reviewers.find((r) => r._id === rid);
  if (!rev) return;
  const next = /** @type {"active" | "disabled"} */ (rev.status === "active" ? "disabled" : "active");
  return runAdminAction("切换审核员", "admin.upsertReviewer", { username: rev.username, displayName: rev.displayName, status: next },
    `审核员 ${rev.displayName} 已${next === "active" ? "恢复启用" : "停用"}`, { log: `切换审核员状态：${rev.username} -> ${next}`, reload: loadWeaversAndReviewers });
}

/** @param {string} refundId */
export function handleResaleSettle(refundId) {
  const resaleOrderId = val(`inpResale_${refundId}`);
  if (!resaleOrderId) return handleActionError(new Error("请填写二次售出新订单号"), "重售补尾款");
  return runAdminAction("重售补尾款", "admin.completeReturnStationResale", { refundId, resaleOrderId }, "已完成退货站点重售补尾款", { log: `退货站点重售补尾款：${refundId} -> ${resaleOrderId}` });
}

/** @param {string} v */
export const handleBagReplenish = (v) => {
  const [weaverId, rawMode] = v.split(":"), mode = rawMode === "solo" ? "solo" : rawMode === "yarn" ? "yarn" : null;
  return weaverId && mode && downloadCsvAdmin("袋码补寄", "admin.recordBagStickerReplenish", { weaverId, mode }, (r) => `bag_replenish_${r.batchId}.csv`,
    (r) => `已登记补寄 ${r.createdCount} 枚并下载印刷 CSV`, { log: (r) => `登记织女袋码补寄：${r.weaverNo || weaverId} (${mode})`, reload: loadSettings, requireContent: true });
};
