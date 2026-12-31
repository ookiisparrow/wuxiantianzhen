import { html, setHtml, setOuterHtml } from "./safeHtml.js";
import {
  APP_BUILD_DATE, APP_VERSION, DB_MODE_META, FORBIDDEN_TITLE_WORDS, NAV_TABS, RUNTIME_MODE_META, STATE,
  STITCH_VIDEOS, byteLen, calcProductEconomics, computeDualEnvState, fenToInputYuan, fenToYuan,
  formatCstDateTime, formatEndpointShort, getActiveDbMode, getParentNavKey, getYarnLib,
  isAdminAuthed, isLoopbackOriginPage, isValidHttpUrl,
} from "./f3b3Core.js";
import {
  badge, btn, btnSet, byId, cardBox, copyPill, emptyRow, fldGrid, fldIn, foldBox, fx6, getActivePart,
  getSelectedYarns, getSettingsDefaults, getWsScheduleDefaults, grpRow, isPackageEligibleForManualHold,
  labeledInput, optList, popBtn, readyStats, renderUnauthedCard, renderWorkstationExceptionActionsSafe,
  ri, segBar, selBox, subBox, swBtn, taskCard,
} from "./views/viewHelpers.js";
import { renderCsvView, renderSettingsHub } from "./views/settingsViews.js";

export {
  getActivePart, getWsScheduleDefaults, isPackageEligibleForManualHold, readyStats,
  renderWorkstationExceptionActions,
} from "./views/viewHelpers.js";
export {
  patchProductDerivedUI, renderAuthModalBody, renderBagStickerQrModalBody, renderCoolingModalBody,
  renderLightboxContent, renderOfflineShipModalBody, renderPartialRefundChildPicker, renderPhonePreviewHtml,
  renderPhonePreviewModalBody, renderReviewerModalBody, renderSafeStockModalBody, renderSelfCheckModalBody,
  renderSettlementModalBody, renderSpotlightBody, renderVideoPickerModalBody, renderWeaverDrawerBody,
  renderYarnModalBody, syncPartialRefundConfirmButton,
} from "./views/modals.js";

/** @typedef {import("./safeHtml.d.ts").SafeHtml} SafeHtml */
/** @typedef {import("./safeHtml.d.ts").HtmlInterpolant} HtmlInterpolant */

/** @returns {SafeHtml} */
function renderAutopilotBanner() {
  const rs = readyStats(), shipPolicy = getSettingsDefaults().doudian.shipPolicy;
  const ws = STATE.wsSnapshot || null, riskPaused = ws?.riskPaused || null;
  const wsSched = getWsScheduleDefaults(ws?.config);
  const nextShip = shipPolicy === "dual"
    ? `${wsSched.morningDispatchTimeCst} / ${wsSched.dispatchTimeCst}`
    : shipPolicy === "single"
      ? wsSched.dispatchTimeCst
      : "仅手动";
  const riskUrl = riskPaused?.exportPageUrl && isValidHttpUrl(riskPaused.exportPageUrl) ? String(riskPaused.exportPageUrl).trim() : "";
  const frontierOn = Boolean(ws?.frontierStatus?.installed && ws?.frontierStatus?.wsReadyState === 1);
  const rawSyncMode = ws?.config?.syncMode;
  const syncMode = rawSyncMode === "page_json" || rawSyncMode === "scheduled_csv" ? rawSyncMode : "auto";
  const autoOn = ws?.config?.autopilotEnabled !== false, wsRun = Boolean(ws?.running), disWs = !STATE.wsOnline ? html` disabled` : "";
  const openCnt = STATE.tasks.length + (Array.isArray(ws?.exceptions) ? ws.exceptions.length : 0);
  const coolingCnt = (STATE.overview?.coolingOrders || []).length, recon = STATE.overview?.latestReconcileStatus;
  const reconOk = !recon || (recon.ok === true && Number(recon.mismatchCount ?? 0) === 0);
  const ld = ws?.lastDispatch, blocked = Array.isArray(ld?.details) ? ld.details.filter((d) => d.outcome === "blocked") : [];
  const retryIds = [...new Set(blocked.map((d) => d.weaverId).filter(Boolean))];
  const isCloudPause = riskPaused?.source === "cloud", isAuthPause = riskPaused?.kind === "auth_expired";
  const isRed = Boolean(riskPaused), isGreen = !isRed && autoOn && STATE.wsOnline && openCnt === 0 && reconOk;
  const orbCls = isRed ? "is-red" : (!autoOn || !STATE.wsOnline || openCnt > 0 || !reconOk) ? "is-yellow" : "is-green";
  const headline = isRed ? (isCloudPause ? "运营后台登录已过期，自动任务已暂停" : isAuthPause ? "抖店登录已失效，自动发件已暂停" : "抖店需要验证，自动发件已暂停")
    : !STATE.wsOnline ? (openCnt > 0 ? `本机助手未连接 · ${openCnt} 件事待处理` : "本机助手未连接")
      : !autoOn ? "已暂停自动运行" : openCnt === 0 ? "自动运行中 · 没事需要处理" : `自动运行中 · ${openCnt} 件事等你点`;
  const weaverQuick = STATE.showWeaverRows ? html`<div class="bt col g6">${rs.list.length ? rs.list.map((w) => {
    const holdPkgs = (w.packages || []).filter((p) => isPackageEligibleForManualHold({ status: "ready_to_ship", ...p }));
    const pkgRows = holdPkgs.length
      ? html`<div class="col g4" style="padding-left:10px">${holdPkgs.map((p) => {
          const pid = p.packageId || "";
          const ext = (p.externalOrderIds || []).join(" / ") || pid;
          return ri(
            html`<div class="q-sub mono-code">${pid} · ${ext}${p.skuSummary ? ` · ${p.skuSummary}` : ""}</div>`,
            btn("btn-warn btn-xs", "暂挂防自动发件", html`data-hold-pkg="${pid}"`),
          );
        })}</div>`
      : "";
    return html`${ri(
      html`<div><strong>${w.name}</strong>（${w.pkgs} 包） ${badge(w.mixRiskCls, w.mixRisk)}</div>`,
      html`<div class="fx g6">${copyPill(w.orderNos.join(","), "复制单号")}${btn(`${STATE.wsOnline ? "btn-soft" : "btn-warn"} btn-xs`, STATE.wsOnline ? "单发" : "手工发", html`data-ship-weaver="${w.weaverId}"`)}</div>`,
    )}${pkgRows}`;
  }) : html`<div class="q-sub">当前没有待发包裹</div>`}</div>` : "";
  const manualHoldList = Array.isArray(STATE.overview?.manualHoldPackages) ? STATE.overview.manualHoldPackages : [];
  const manualHoldStrip = manualHoldList.length ? html`<div class="bt col g6">${manualHoldList.slice(0, 5).map((p) => {
    const pid = p._id || "";
    const ext = (p.externalOrderIds || []).join(" / ") || p.orderIds?.[0] || pid;
    return ri(
      html`<div class="q-sub mono-code">暂挂 · ${pid} · ${ext}${p.pendingRiskHoldReason ? ` · ${p.pendingRiskHoldReason}` : ""}</div>`,
      html`<div class="fx g6">${btn("btn-primary btn-xs tap-btn", "解除暂挂", html`data-release-hold-pkg="${pid}"`)}${btn("btn-soft btn-xs tap-btn", "改派其他人", html`data-reassign-hold-pkg="${pid}"`)}</div>`,
    );
  })}</div>` : "";
  const scheduledPickups = (STATE.overview?.doudianDispatchGroups || []).flatMap((g) =>
    (g.packages || [])
      .filter((p) => p.shipmentStatus === "pickup_scheduled" && p.trackingNo)
      .map((p) => ({ ...p, weaverId: g.weaverId, weaverNo: g.weaverNo || g.weaverId })),
  );
  const scheduledPickupStrip = scheduledPickups.length ? html`<div class="bt col g6" id="scheduledPickupStrip">
    <div class="fx-b"><span class="q-sub">已约取件待揽收 · <strong class="tabular">${scheduledPickups.length}</strong> 包（若在抖店手动取消寄件，可一键重置待重发）</span></div>
    ${scheduledPickups.slice(0, 8).map((p) => {
      const pid = p.packageId || "", trk = p.trackingNo || "";
      const ext = (p.externalOrderIds || []).join(" / ") || pid;
      return ri(
        html`<div class="q-sub mono-code"><strong>${p.weaverNo || ""}</strong> · ${ext} · 运单 ${trk}${p.bagQrCode ? ` · 袋码 ${p.bagQrCode}` : ""}</div>`,
        html`<div class="fx g6">${copyPill(trk, "复制单号")}${btn("btn-warn btn-xs tap-btn", "抖店已取消·重置重发", html`data-reset-cancelled-pickup="${pid}" data-tracking-no="${trk}"`)}</div>`,
      );
    })}</div>` : "";
  const blockedTxt = blocked.slice(0, 2).map((d) => `${d.weaverNo || d.weaverId}：${d.reason || "地址或规则受阻"}`).join("；");
  const retryAttr = html`data-wave="dispatch_blocked_retry" data-blocked-weavers="${retryIds.join(",")}"`;
  const modeLabel = STATE.mode === "full" ? "全自动" : STATE.mode === "assist" ? "只填单" : "确认后发";
  return html`<section class="auto-banner ${isRed ? "state-red" : isGreen ? "state-green" : ""}" id="dispatchCard" aria-label="自动运行状态">
    <div class="auto-banner-row">
      <div class="fx f1 min0" style="align-items:flex-start;gap:14px">
        <span class="status-orb ${orbCls}" aria-hidden="true"></span>
        <div class="col g6 min0">
          <div class="fx"><h1 class="type-title">${headline}</h1>${frontierOn ? badge("b-ok", "实时推送在线", html`id="wsFrontierBadge"`) : ""}</div>
          <div class="banner-metrics tabular">
            <span>档位 <strong>${autoOn ? modeLabel : `已暂停（${modeLabel}）`}</strong></span><span>下次发件 <strong>${nextShip}</strong></span><span>待发 <strong>${rs.totalPkgs}</strong></span>
            ${ws?.lastOrderPull ? html`<span>拉单 <strong>${Number(ws.lastOrderPull.ordersCount || 0)}</strong></span>` : ""}
            ${coolingCnt > 0 ? html`<button class="copy-pill" data-open-cooling type="button">待派 ${coolingCnt}</button>` : ""}
            <span>对账 <strong class="${reconOk ? "c-ok" : "c-err"}">${reconOk ? "平账" : "有差"}</strong></span>
          </div>
        </div>
      </div>
      <div class="fx shrink0">
        ${wsRun ? html`${badge("b-brand", "执行中")}${btn("btn-ghost tap-btn", "停止（会暂停自动）", html`id="btnWsStopNow" title="停止当前任务，并同时暂停自动运行"`)}` : ""}
        ${rs.totalPkgs > 0 ? btn("btn-primary tap-btn", STATE.wsOnline ? `现在发件（${rs.totalPkgs}）` : `手工发件（${rs.totalPkgs}）`, html`data-wave="dispatch_all"`) : ""}
        ${STATE.wsOnline ? btn("btn-ghost tap-btn", autoOn ? "暂停自动" : "恢复自动", html`data-ws-action="toggle-auto"`) : ""}
        <div class="manual-menu-wrap">
          <button class="btn btn-ghost tap-btn" id="btnManualMenu" data-toggle-manual-menu aria-expanded="${STATE.manualMenuOpen ? "true" : "false"}" type="button">手动执行 ▾</button>
          <div class="glass-popover" id="manualMenuPopover"${STATE.manualMenuOpen ? "" : html` hidden`}>
            ${popBtn("现在拉单", html`data-wave="sync_all"${disWs}`)}
            ${popBtn("现在发件", html`data-wave="dispatch_all"${rs.totalPkgs === 0 ? html` disabled` : ""}`, html`<span class="tabular q-sub">${rs.totalPkgs} 包</span>`)}
            ${popBtn("现在对账", html`data-wave="reconcile"${disWs}`)}
            ${rs.urgentPkgs > 0 ? popBtn("先发加急单", html`data-wave="dispatch_urgent"`, badge("b-err", rs.urgentPkgs)) : ""}
            ${retryIds.length > 0 && STATE.wsOnline ? popBtn(`重发被拦 ${retryIds.length} 人`, retryAttr) : ""}
            <div class="popover-sep"></div>
            <button class="popover-item c-brand" data-tab="csv" type="button"><span>导入订单表格</span></button>
            <details style="padding:2px 6px 4px"><summary class="q-sub" style="cursor:pointer;list-style:none;padding:4px 6px">更多工具 ▾</summary>
              <div class="col g4" style="padding-top:4px">
                ${popBtn(STATE.showWeaverRows ? "收起按人发件" : "按织女单发", html`data-toggle-weavers`, html`<span class="q-sub">${rs.weavers}人</span>`)}
                ${popBtn("更新开播库存", html`data-open-safestock`)}
                <div class="fx-b g6" style="padding:4px 8px"><label for="selWsSyncMode" class="q-sub">读取方式</label>
                  <select id="selWsSyncMode" class="mini-sel" data-ws-sync-mode${disWs}>${optList([["auto", "自动"], ["page_json", "网页直读"], ["scheduled_csv", "定时表格"]], syncMode)}</select></div>
                ${popBtn("读取下载表格", html`data-ws-action="scan-hotfolder"${disWs}`)}
                ${popBtn("导出抖店订单表", html`data-ws-action="trigger-export" data-report-kind="orders"${disWs}`)}
              </div>
            </details>
          </div>
        </div>
      </div>
    </div>
    ${riskPaused ? html`<div class="guard-note col" id="wsRiskPausedAlert" role="alert" style="border-radius:14px;padding:12px 14px">
      <div class="fx-b"><strong>${isCloudPause ? "运营后台登录已过期，自动任务已暂停" : isAuthPause ? "抖店登录已失效，自动发件已暂停" : "抖店需要安全验证，发件已暂停"}</strong>${badge("b-err", "已暂停")}</div>
      <div class="fs-xs" style="line-height:1.5">${riskPaused.reason || (isCloudPause ? "在运营总控台重新登录后会自动恢复，或点下方按钮继续" : "去抖店页面过完验证后，系统会自动恢复或点下方按钮继续")}</div>
      <div class="fx">${riskUrl && !isCloudPause ? html`<a class="btn btn-danger btn-sm" href="${riskUrl}" target="_blank" rel="noopener noreferrer">去抖店过验证 ↗</a>` : ""}
        ${btn("btn-primary btn-sm tap-btn", isCloudPause ? "我已重新登录，检测并恢复" : "我已完成验证，检测并恢复", html`data-ws-action="resume-risk-pause"`)}</div></div>` : ""}
    ${ws?.lastOrderPull?.overflowWarning?.overflow ? html`<div class="guard-note fx-b" style="border-radius:14px">
      <span>单量已达网页读取负荷 ${Number(ws.lastOrderPull.overflowWarning.utilizationPct || 100)}%，建议改用表格导入</span>${btn("btn-soft btn-xs", "去导入表格", html`data-tab="csv"`)}</div>` : ""}
    ${blocked.length > 0 ? html`<div class="fx-b fs-xs warn-strip">
      <span class="c-warn">上次发件成功 ${Number(ld?.dispatchedWeavers || 0)} 人，跳过 ${blocked.length} 人（${blockedTxt}）</span>
      ${retryIds.length > 0 && STATE.wsOnline ? btn("btn-warn btn-xs", `只重发被跳过的 ${retryIds.length} 人`, retryAttr) : ""}</div>` : ""}${weaverQuick}${manualHoldStrip}${scheduledPickupStrip}
  </section>`;
}
const TASK_CAT_MAP = new Map([
  ["address_sync", ["addr", "改地址"]], ["review", ["qc", "看照片"]],
  ["aftersale", ["refund", "退单拦截"]], ["mp_refund", ["refund", "退单拦截"]], ["manual_hold", ["refund", "退单拦截"]],
  ["ticket", ["chat", "买家客服"]], ["ticket_alert", ["chat", "买家客服"]], ["funnel", ["recruit", "新人与发包"]], ["starter_kit", ["recruit", "新人与发包"]],
]);
/** @param {import("./adminTypes.d.ts").AdminInboxTask} t @returns {{ key: string; label: string }} */
const mapTaskCat = (t) => { const [key = "pay", label = "工资与签收"] = TASK_CAT_MAP.get(t.kind) || []; return { key, label }; };

function getDedupedOpenTickets() {
  const alertIds = new Set(
    (STATE.tasks || []).filter((t) => t.kind === "ticket_alert" || t.kind === "ticket")
      .map((t) => String(t.raw?._id || t.id.replace(/^tkt:/, ""))).filter(Boolean),
  );
  return (STATE.tickets || []).filter((t) => t.status !== "resolved" && !alertIds.has(String(t._id || "")));
}

/** @returns {SafeHtml} */
function renderInboxView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const open = STATE.tasks, wsSnap = STATE.wsSnapshot || null;
  const wsExc = Array.isArray(wsSnap?.exceptions) ? wsSnap.exceptions : [], openTkts = getDedupedOpenTickets();
  const cur = open.find((t) => t.id === STATE.selectedId) || open[0] || null;
  if (cur && STATE.selectedId !== cur.id) STATE.selectedId = cur.id;
  const counts = new Map([["all", open.length + wsExc.length + openTkts.length]]);
  for (const t of open) { const k = mapTaskCat(t).key; counts.set(k, (counts.get(k) || 0) + 1); }
  if (wsExc.length) counts.set("alert", wsExc.length);
  if (openTkts.length) counts.set("chat", (counts.get("chat") || 0) + openTkts.length);
  if (STATE.inboxFilter !== "all" && !counts.get(STATE.inboxFilter)) STATE.inboxFilter = "all";
  const filters = [["all", "全部"], ["alert", "助手提醒"], ["addr", "改地址"], ["qc", "看照片"], ["refund", "退单拦截"], ["chat", "买家客服"], ["recruit", "新人与发包"], ["pay", "工资与签收"]]
    .filter(([k = ""]) => k === "all" || (counts.get(k) || 0) > 0);
  const filterHtml = (counts.get("all") || 0) > 0 ? html`<div class="filter-pills" role="tablist" aria-label="按类别筛选待处理">${filters.map(([k = "", lbl = ""]) =>
    html`<button class="filter-pill tap-btn${STATE.inboxFilter === k ? " active" : ""}" data-inbox-filter="${k}" role="tab" aria-selected="${STATE.inboxFilter === k ? "true" : "false"}" type="button">${lbl} ${counts.get(k) || 0}</button>`,
  )}</div>` : "";
  /** @type {SafeHtml[]} */
  const cards = [];
  if (STATE.inboxFilter === "all" || STATE.inboxFilter === "alert") {
    for (const ex of wsExc) {
      const isCritical = ex.severity === "critical" || ex.kind === "daily_slot_exhausted";
      const sevBadge = isCritical ? badge("b-err", "需要处理") : badge("b-warn", "提醒");
      const copyValue = ex.evidenceCopy || (Array.isArray(ex.orderIds) && ex.orderIds.length ? ex.orderIds.join(",") : "");
      const actions = renderWorkstationExceptionActionsSafe(ex);
      cards.push(taskCard(
        html`${sevBadge}<h3 class="type-heading">${ex.title || "需要核对"}</h3>${copyValue ? copyPill(String(copyValue), "复制详情") : ""}`,
        ex.detail || "", actions,
      ));
    }
  }
  const selfShipYuan = fenToInputYuan(getSettingsDefaults().entity.selfShipReimbFen);
  for (const t of open) {
    const cat = mapTaskCat(t);
    if (STATE.inboxFilter !== "all" && STATE.inboxFilter !== cat.key) continue;
    const isSel = STATE.selectedId === t.id, defCnt = isSel && t.rejectChips ? STATE.rejectChips.size : 0, tid = t.id;
    const copyVal = t.addrSmartText || t.raw?.externalOrderIds?.[0] || t.raw?.trackingNo || "";
    const copyLbl = t.kind === "aftersale" ? (t.raw?.trackingNo ? `单号 ${t.raw.trackingNo}` : "复制话术")
      : t.addrSmartText ? "复制地址" : (t.raw?.trackingNo ? `单号 ${t.raw.trackingNo}` : "复制单号");
    const photoStrip = t.photos ? fx6(html`${btn("btn-ghost btn-xs tap-btn", "看大图对比", html`data-zoom-idx="0" data-zoom-task="${tid}"`)}${(t.rejectChips || []).map((r) => {
      const picked = isSel && STATE.rejectChips.has(r);
      return btn(`${picked ? "btn-err" : "btn-ghost"} btn-xs tap-btn`, r, html`data-chip-task="${tid}" data-chip="${r}"${picked ? "" : html` style="font-weight:400"`}`);
    })}`) : "";
    const kitErr = STATE.kitTrackErrorById?.[t.id] ?? "";
    const kitInput = t.kind === "starter_kit" ? html`<div class="fx"><label for="kitTrack_${tid}" class="sr-only">快递单号</label>
      <input id="kitTrack_${tid}" data-kit-track="${tid}" class="grouped-input" style="max-width:240px" value="${STATE.kitTrackingById?.[t.id] ?? ""}" placeholder="填快递单号，如 ZT7580098877" />
      ${kitErr ? html`<span class="field-err" id="kitTrackErr_${tid}" role="alert">${kitErr}</span>` : ""}</div>` : "";
    const pickupChoice = t.pickupChoice ? html`<div class="fx">${[
      ["auto_pickup", "快递可上门取件", "发抖店订单"], ["self_dropoff", "自己去网点寄", `每单补 ¥${selfShipYuan} 运费`],
    ].map(([v, h, sub]) => html`<label class="radio-card${t.pickupChoice === v ? " selected" : ""}"><input type="radio" name="pickup_${tid}" value="${v}"
      data-task-pickup="${t.raw.userId || ""}"${t.pickupChoice === v ? html` checked` : ""} /><div><strong>${h}</strong><div class="q-sub">${sub}</div></div></label>`)}</div>` : "";
    const useAutofill = t.kind === "address_sync" && STATE.wsOnline && !t.missingSendAddr;
    /** @type {Array<[SafeHtml, string]>} */
    const moreItems = [];
    if (useAutofill) moreItems.push([html`data-resolve="${tid}"`, "抖店已改好，标记完成"]);
    if (t.secondaryLabel) moreItems.push([html`data-secondary="${tid}"`, t.secondaryLabel]);
    if (t.hasRetakeBtn) moreItems.push([html`data-retake="${tid}"`, "退回重拍照片"]);
    if (t.hasStationReturnBtn) moreItems.push([html`data-as-station-inbox="${t.raw.packageId || ""}"`, "改退回余货站（先付 50%）"]);
    if (t.kind === "aftersale") moreItems.push([html`data-open-aftersales`, "去售后详情页"]);
    if (t.kind === "address_sync") moreItems.push([html`data-settings-sec="weaver"`, "去织女名册查看"]);
    const revMeta = t.kind === "review" ? (STATE.overview?.escalatedReviews || []).find((r) => r._id === t.raw._id) : null;
    const revSlaBadge = revMeta && revMeta.status === "pending" && Number(revMeta.slaAlertedAt || 0) > 0 ? badge("b-err", "审照超时待仲裁") : "";
    const revItemsLine = revMeta?.itemsSummary ? html`<div class="q-sub">包裹明细：${revMeta.itemsSummary}</div>` : "";
    const more = moreItems.map(([a, l]) => html`<button class="popover-item" ${a} type="button">${l}</button>`);
    cards.push(taskCard(
      html`<span class="task-tag-pill">${cat.label}</span>${revSlaBadge}<h3 class="type-heading">${t.title}</h3>${copyVal ? copyPill(copyVal, copyLbl, "tap-btn") : ""}`,
      `${t.sub || ""}${t.missingSendAddr ? " · 织女还没在小程序填发货地址" : ""}`,
      html`<div class="fx g10">${useAutofill
        ? html`${btn("btn-primary tap-btn", "去抖店填地址", html`data-inbox-autofill-addr="${t.raw.userId || ""}"`)}<span class="q-sub">存完自动补发</span>`
        : btn("btn-primary tap-btn", t.primaryLabel, html`data-resolve="${tid}"${defCnt > 0 || t.missingSendAddr ? html` disabled` : ""}`)}
        ${t.kind === "manual_hold" ? btn("btn-soft tap-btn", "解除暂挂", html`data-release-hold-pkg="${t.raw._id || ""}"`) : ""}
        ${defCnt > 0 ? btn("btn-danger tap-btn", `打回重做（${defCnt}）`, html`data-secondary="${tid}"`) : ""}</div>${more.length ? html`<details class="card-more-details"><summary>更多</summary><div class="card-more-menu">${more}</div></details>` : ""}`,
      html`${revItemsLine}${photoStrip}${kitInput}${pickupChoice}`,
    ));
  }
  if (STATE.inboxFilter === "all" || STATE.inboxFilter === "chat") {
    for (const tk of openTkts) cards.push(taskCard(
      html`${badge("b-warn", "买家客服")}<h3 class="type-heading">${tk.senderName || tk.weaverName || tk.title || "待回复消息"}</h3>`,
      (tk.messages || []).slice(-1)[0]?.text || tk.summary || "等待回复", btn("btn-primary btn-sm tap-btn", "去回复", html`data-open-ticket="${tk._id}"`),
    ));
  }
  const mergedLogs = [
    ...STATE.logs, ...STATE.resolvedToday.slice(0, 8).map((d) => ({ t: "本次", txt: `${d.title} · ${d.doneText}` })),
    ...(wsSnap?.recentLogs || []).slice(0, 12).map((l) => ({ t: formatCstDateTime(l.ts).slice(11), txt: l.text || l.txt || l.msg || "" })),
  ].slice(0, 20);
  const logRows = mergedLogs.length
    ? mergedLogs.map((l) => html`<div class="auto-log-row"><span class="shrink0 mono-sub">${l.t}</span><span>${l.txt}</span></div>`)
    : html`<div class="auto-log-row"><span class="q-sub">今天还没有记录</span></div>`;
  return html`<div class="page-wrap">${renderAutopilotBanner()}${filterHtml}
    ${cards.length ? html`<div class="task-cards-stack">${cards}</div>` : html`<div class="zen-empty-card">
      <div class="zen-check-ring" aria-hidden="true">✓</div><div class="type-heading">今天的事都处理完了</div>
      <div class="q-sub">系统会继续自动发件和对账，有新情况会弹窗提醒你</div>
      <div class="fx" style="margin-top:6px;justify-content:center">${btnSet([["btn-ghost", "刷新状态", html`data-refresh-overview`], ["btn-ghost", "去产品管理", html`data-tab="product"`]], "btn-sm tap-btn")}</div></div>`}
    <details class="auto-log-fold">
      <summary><span class="fx"><span class="dot-ok" aria-hidden="true"></span><span>今天自动与操作记录（<strong class="tabular">${mergedLogs.length}</strong> 条）</span></span><span class="q-sub">查看记录 ▾</span></summary>
      <div class="auto-log-list tabular">${logRows}</div></details></div>`;
}
/** @type {Map<string, readonly [string, string, (p: string) => ReadonlyArray<readonly [string, string, SafeHtml]>]>} */
const AS_STAGE = new Map([
  ["pending_review", ["待审冻结", "b-warn", (p) => [
    ["btn-primary", "确认已退单（按阶段止损）", html`data-as-confirm-refund="${p}"`], ["btn-soft", "买家撤回 / 解除冻结", html`data-as-release="${p}"`],
  ]]],
  ["cancel_pickup_pending", ["待撤快递", "b-err", (p) => [
    ["btn-primary", "确认已撤件（转余货）", html`data-as-pickup-outcome="cancelled" data-as-pkg="${p}"`],
    ["btn-danger", "已被揽收 → 转在途拦截", html`data-as-pickup-outcome="already_picked_up" data-as-pkg="${p}"`],
  ]]],
  ["in_transit_intercept", ["在途拦截", "b-err", (p) => [
    ["btn-primary", "拦截退回织女余货", html`data-as-transit-outcome="return_to_weaver_stock" data-as-pkg="${p}"`],
    ["btn-warn", "改退平台站点（50%预付）", html`data-as-transit-outcome="return_to_station" data-as-pkg="${p}"`],
    ["btn-ghost", "拦截失败 → 签收退货", html`data-as-transit-outcome="failed_to_signed_return" data-as-pkg="${p}"`],
    ["btn-danger", "快递丢件立项", html`data-as-loss="${p}"`],
  ]]],
  ["signed_return_pending", ["签收退货", "b-warn", (p) => [
    ["btn-primary", "登记退货到站（50%预付）", html`data-as-return-station="${p}"`],
    ["btn-danger", "快递丢件立项", html`data-as-loss="${p}"`], ["btn-soft", "解除冻结（恢复结算）", html`data-as-release="${p}"`],
  ]]],
]);

/** @returns {SafeHtml} */
function renderAftersaleKanbanView() {
  const ov = STATE.overview, cases = Array.isArray(ov?.aftersaleCases) ? ov.aftersaleCases : [];
  const station = Array.isArray(ov?.returnStationItems) ? ov.returnStationItems : [], refunds = Array.isArray(ov?.pendingRefunds) ? ov.pendingRefunds : [];
  const filter = STATE.aftersaleFilter || "all";
  /** @param {string} st @returns {number} */
  const cnt = (st) => cases.filter((c) => c.aftersaleState === st).length;
  const visible = filter === "station_and_mp" ? [] : cases.filter((c) => filter === "all" || c.aftersaleState === filter);
  const showStMp = filter === "all" || filter === "station_and_mp";
  const filterBar = segBar([
    ["all", `全部 (${cases.length + station.length + refunds.length})`], ["pending_review", `待审冻结 (${cnt("pending_review")})`],
    ["cancel_pickup_pending", `待撤快递 (${cnt("cancel_pickup_pending")})`], ["in_transit_intercept", `在途拦截 (${cnt("in_transit_intercept")})`],
    ["signed_return_pending", `签收退货 (${cnt("signed_return_pending")})`], ["station_and_mp", `站点与小程序 (${station.length + refunds.length})`],
  ], filter, "data-as-filter");
  return html`<div class="secondary-wrap"><div class="card g10">
    <div class="fx-b">
      <div><strong class="fs-md">全阶段售后与退货看板</strong><div class="q-sub">覆盖未发货待审冻结、已预约待撤快递、已揽收在途拦截、签收7天退货与站点待重售</div></div>
      <div class="fx g6">${filterBar}</div>
    </div>
    ${!visible.length && (!showStMp || (!station.length && !refunds.length)) ? emptyRow("当前筛选下没有待处理售后或退货案件。", "28px 16px") : ""}
    ${visible.map((c) => {
      const asKey = c.aftersaleState || "", pid = c.packageId || "";
      const [lbl, bCls, mkBtns] = AS_STAGE.get(asKey) || [asKey, "b-muted", () => /** @type {ReadonlyArray<readonly [string, string, SafeHtml]>} */ ([])];
      const contact = [c.trackingNo && `运单 ${c.trackingNo}`, c.courierName && `快递员 ${c.courierName}`, c.courierPhone, c.stationPhone && `网点 ${c.stationPhone}`].filter(Boolean).join(" · ");
      return subBox(html`<div class="fx-b">
          <div class="fx g6">${badge(bCls, lbl)}${badge("b-muted", c.status || "")}<strong>${c.skuSummary || pid}</strong><span class="q-sub mono-code">${pid}</span></div>
          <span class="q-sub">${c.weaverNo ? `织女 ${c.weaverNo}` : "未派织女"} · 工价 ¥${fenToYuan(c.craftFeeFen || 0)}</span></div>
        <div class="q-sub">外部单号：${(c.externalOrderIds || []).join(" / ") || pid}${contact ? ` · ${contact}` : ""}</div>
        ${c.aftersaleNote ? html`<div class="q-sub c-mid">说明：${c.aftersaleNote}</div>` : ""}
        <div class="fx g6">
          ${labeledInput(
            `asTrack_${pid}`,
            "买家退回运单号",
            html`<input id="asTrack_${pid}" class="grouped-input fs-xs" style="width:210px;height:30px;padding:4px 8px;border-radius:6px" placeholder="登记买家退回运单号…" value="${c.aftersaleReturnTrackingNo || ""}" />`,
            { srOnlyLabel: true },
          )}
          ${btn("btn-ghost btn-xs", "保存退回单号", html`data-as-save-track="${pid}"`)}
          ${c.safeProofText ? btn("btn-soft btn-xs", "复制无敏话术", html`data-copy-txt="${c.safeProofText}" data-copy-lbl="无敏举证话术"`) : ""}</div>
        <div class="fx g6 bt" style="padding-top:6px">${btnSet(mkBtns(pid))}</div>`);
    })}
    ${showStMp && refunds.length ? html`<div class="sec-lbl" style="margin-top:4px"><span>小程序待审退款 (${refunds.length})</span>${badge("b-err", "待人工拍板")}</div>
      ${refunds.map((rf) => {
        const rid = rf._id;
        return ri(html`<div><strong>${rid} · ¥${fenToYuan(rf.amountFen || 0)}</strong><div class="q-sub">订单 ${rf.orderId || ""} · 包裹 ${rf.packageId || ""} · ${rf.trigger || ""} · ${rf.reason || ""}</div></div>`,
          fx6(btnSet([["btn-primary", "同意退款", html`data-mp-refund-act="approve" data-mp-refund-id="${rid}"`], ["btn-danger", "驳回", html`data-mp-refund-act="reject" data-mp-refund-id="${rid}"`]])), "");
      })}` : ""}
    ${showStMp && station.length ? html`<div class="sec-lbl" style="margin-top:4px"><span>平台退货站点待重售 (${station.length})</span>${badge("b-brand", "已付50% · 重售后补尾款")}</div>
      ${station.map((it) => ri(
        html`<div><strong>退款单 ${it._id} · 包裹 ${it.packageId || ""}</strong>
          <div class="q-sub">已预付 ¥${fenToYuan(it.returnAdvanceFen || 0)} · 待补尾款 ¥${fenToYuan(it.returnBalanceFen || 0)} · 状态 ${it.returnStationStatus || "pending_resale"}</div></div>`,
        btn("btn-soft btn-xs", "去财务页核销重售尾款 →", html`data-tab="finance"`), "",
      ))}` : ""}
  </div></div>`;
}

/** @returns {SafeHtml} */
function renderCsView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const tickets = STATE.tickets || [], ov = STATE.overview;
  const asTotal = (ov?.aftersaleCases?.length || 0) + (ov?.returnStationItems?.length || 0) + (ov?.pendingRefunds?.length || 0);
  const modeBar = html`<div class="fx-b" style="margin-bottom:8px"><div class="fx g6">
    ${segBar([["tickets", `工单沟通 (${tickets.length})`], ["aftersales", `售后退货看板 (${asTotal})`]], STATE.csViewMode === "aftersales" ? "aftersales" : "tickets", "data-cs-mode")}
  </div>${btn("btn-ghost btn-xs", "刷新售后状态", html`data-refresh-overview`)}</div>`;
  if (STATE.csViewMode === "aftersales") return html`<div class="col" style="height:100%;overflow:auto">${modeBar}${renderAftersaleKanbanView()}</div>`;
  /** @type {Record<string, string>} */
  const TKT_TYPES = { order_issue: "订单异常", after_sale: "售后咨询", yarn_issue: "毛线申领", pattern_bug: "图解反馈", other: "常规工单" };
  const filtered = tickets.filter((t) => STATE.csFilter === "all"
    || (STATE.csFilter === "weaver" ? t.role === "weaver" : STATE.csFilter === "wechat" ? t.role === "buyer" : (t.type === "order_issue" || Boolean(t.relatedId))));
  const cur = filtered.find((t) => t._id === STATE.csSelectedId) || filtered[0] || null;
  if (cur && STATE.csSelectedId !== cur._id) STATE.csSelectedId = cur._id;
  const quick = [
    ["插入进度说明", "您好，您的手工定制件正在按排产队列制作中，质检合格后会第一时间安排发出。"],
    ["确认补寄耗材", "收到，已为您登记补寄专属袋码与封条，发出后小程序将同步运单号。"],
    ["已处理结案", "您反馈的问题已处理完毕，如有其他需要随时留言。"],
  ];
  const card = STATE.csLookupCard;
  /** @param {string} k @param {HtmlInterpolant} v @returns {SafeHtml} */
  const csRow = (k, v) => html`<div class="row-item col g4" style="align-items:flex-start"><span class="q-sub">${k}</span>${v}</div>`;
  return html`<div class="col" style="height:100%">${modeBar}<div class="cs-grid f1 min0">
    <aside class="pane-box" aria-label="客服会话列表">
      <div class="fx g4" style="padding:8px 9px;border-bottom:1px solid var(--line)">${segBar([["all", "全部"], ["weaver", "织女工单"], ["wechat", "微信买家"], ["douyin", "抖店联动"]], STATE.csFilter, "data-cs-f")}</div>
      <div class="f1" style="overflow-y:auto">${filtered.length ? filtered.map((t) => {
        const b1 = badge(t.role === "weaver" ? "b-brand" : "b-ok", t.role === "weaver" ? "织女工单" : "买家咨询");
        const b2 = badge(t.status === "resolved" ? "b-ok" : "b-err", t.status === "resolved" ? "已结案" : "待处理");
        return html`<div class="q-item no-leading${cur?._id === t._id ? " active" : ""}">
          <button class="q-row-btn" data-cs-pick="${t._id}" aria-current="${cur?._id === t._id ? "true" : "false"}" type="button">
            <div class="fx-b g6 w100" style="margin-bottom:2px">${b1}${b2}</div>
            <div class="q-title">${t.userId || t._id} · ${TKT_TYPES[t.type || ""] || t.type || "常规工单"}</div>
            <div class="q-sub">${t.content || ""}</div></button></div>`;
      }) : emptyRow("当前无待处理工单，所有织女/买家工单已清空。", "18px 12px")}</div>
    </aside>
    <section class="pane-box cs-chat-wrap" aria-label="会话沟通区">
      ${cur ? html`<div class="cs-head">
          <div><strong class="fs-md">${cur.userId || cur._id}（${cur._id}）</strong><div class="q-sub">创建于 ${formatCstDateTime(cur.createdAt)} · 状态 ${cur.status || ""}</div></div>
          ${badge(cur.status === "resolved" ? "b-ok" : "b-warn", cur.status === "resolved" ? "已结案" : "处理中")}</div>
        <div class="cs-messages">
          <div class="msg msg-in"><div class="msg-meta">${cur.userId || "用户"} · ${formatCstDateTime(cur.createdAt)}</div><div>${cur.content || ""}</div></div>
          ${(cur.reply || cur.adminReply) ? html`<div class="msg msg-out"><div class="msg-meta">运营回复 · ${formatCstDateTime(cur.updatedAt)}</div><div>${cur.reply || cur.adminReply}</div></div>` : ""}
        </div>
        <div class="cs-composer">
          <div class="fx g4">${quick.map(([l, txt]) => btn("btn-soft btn-xs", `+ ${l}`, html`data-cs-quick="${txt}"`))}</div>
          <div class="fx g6" style="align-items:flex-end"><label for="csInputBox" class="sr-only">客服回复输入框</label>
            <textarea id="csInputBox" rows="2" class="f1 fs-sm cs-textarea" placeholder="输入回复内容并提交 admin.resolveTicket…">${STATE.csDraft}</textarea>
            <button class="btn btn-primary btn-sm" id="btnCsSend" type="button">回复并结案</button></div></div>`
        : emptyRow("当前无活跃工单。你也可以在右侧输入抖店订单号进行无敏履约 X 光透视查询。", "36px 20px")}
    </section>
    <aside class="pane-box col" style="padding:11px 12px" aria-label="订单履约透视卡">
      <div class="sec-lbl"><span>抖店订单 X 光履约透视</span>${badge("b-muted", "只读无敏")}</div>
      <div class="filter-bar">${labeledInput(
        "inpCsLookupOrder",
        "抖店订单号",
        html`<input id="inpCsLookupOrder" class="f1" value="${STATE.csLookupQuery || ""}" placeholder="输入抖店订单号查询…" />`,
        { srOnlyLabel: true },
      )}${btn("btn-soft btn-xs", "透视", html`id="btnCsLookupOrder"`)}</div>
      ${card ? html`${csRow("查询结果", html`<strong>${card.found ? (card.externalOrderId || "命中") : "未找到对应订单"}</strong>`)}${card.found ? html`${csRow("包裹状态", html`<strong class="c-brand">${card.packageStatus || "-"}</strong>`)}
          ${csRow("匿名手艺人（无敏）", html`<strong>${[card.weaverRegion, card.weaverNo].filter(Boolean).join(" · ") || "待派单"}</strong>`)}
          ${btn("btn-soft btn-sm", "一键复制无敏举证", html`data-copy-txt="${card.safeProofText || `订单 ${card.externalOrderId || ""} 当前状态：${card.packageStatus || ""}`}" data-copy-lbl="无敏举证话术"`)}
          ${isPackageEligibleForManualHold(card) ? btn("btn-warn btn-sm", "暂挂防自动发件", html`data-hold-pkg="${card.packageId || ""}"`) : ""}
          ${card.packageStatus === "manual_hold" ? html`<div class="fx g6">${btn("btn-primary btn-xs tap-btn", "解除暂挂", html`data-release-hold-pkg="${card.packageId || ""}"`)}${btn("btn-soft btn-xs tap-btn", "改派其他人", html`data-reassign-hold-pkg="${card.packageId || ""}"`)}</div>` : ""}` : ""}`
        : html`<div class="q-sub">输入抖店单号可即时查询真实钩织进度与无敏飞鸽举证话术（admin.lookupOrderFulfillmentCard）。</div>`}
      ${btn("btn-ghost btn-sm", "去系统配置补印袋码 →", html`data-tab="settings"`)}
    </aside>
  </div></div>`;
}

/** @returns {SafeHtml} */
function renderProductStudioView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const p = STATE.prod, part = getActivePart(), eco = calcProductEconomics(), lib = getYarnLib();
  const outCnt = lib.filter((y) => !y.active).length, styles = STATE.studioAssets.styles || [];
  const bLen = byteLen(p.title), hits = FORBIDDEN_TITLE_WORDS.filter((w) => String(p.title || "").includes(w));
  const titleOk = bLen >= 15 && bLen <= 60 && hits.length === 0;
  const blocked = eco.yarnPoolDeficit || eco.outOfStockYarns.length > 0 || !titleOk;
  const yarns = getSelectedYarns(), mainYarn = yarns[0] || { code: lib[0]?.code || "YARN-WHITE-01", name: lib[0]?.name || "奶白", g: 20 };
  const marginWarn = (!p.isZeroProfitSku && eco.marginPct < 20) || eco.yarnPoolDeficit;
  /** @param {string} lbl @returns {SafeHtml} */
  const draftBtn = (lbl) => html`<button class="btn btn-ghost btn-compact" data-reset-prod-draft type="button" style="min-height:22px;padding:0 7px;margin-left:4px">${lbl}</button>`;
  const titleBadge = !titleOk
    ? html`<span id="titleByteBadge" class="field-err tabular">${hits.length ? `含禁用词：${hits.join("、")}` : `需 15–60 字节（当前 ${bLen}）`}</span>`
    : html`<span id="titleByteBadge" class="sr-only">${bLen} / 60 字节</span>`;
  const extraYarns = yarns.length > 1
    ? html`<div class="price-grid-3">${fldGrid(yarns.slice(1).map((y) => [`yarnG_${y.code}`, `${y.name}（克）`, y.g, html`type="number" inputmode="numeric" min="1" max="200" data-yarn-g="${y.code}"`]))}</div>` : "";
  const partTabs = (p.parts || []).length > 1 ? html`<div class="part-tabs">${(p.parts || []).map((pt, idx) => {
    const act = idx === p.activePartIdx;
    return html`<button class="part-tab${act ? " active" : ""}" data-prod-part="${idx}" type="button"><span>${pt.name}</span>${badge(act ? "b-ok" : "b-muted", `${(pt.rounds || []).length}圈`)}</button>`;
  })}${btn("btn-ghost btn-xs", "+ 加部件", html`data-add-part`)}</div>` : "";
  /** @type {ReadonlyArray<readonly [string, string, number, SafeHtml]>} */
  const custFields = p.enableCustom ? [
    ["inpProdCustomExtra", "绣字买家加价（元）", p.customExtraYuan, html`type="number" step="1" min="0"`],
    ["inpProdCustomBonus", "绣字织女加钱（元）", p.customCraftBonusYuan, html`type="number" step="0.5" min="0"`],
  ] : [];
  const creatorFields = p.isCreatorCollab ? html`<div class="price-grid-3">${fldGrid([
    ["inpProdCreatorName", "创作者编号", p.creatorName],
    ["inpProdRoyalty", "版权费（元）", p.royaltyYuan, html`type="number" step="0.5" min="0"`],
    ["inpProdTraffic", "分润（%）", p.trafficPct, html`type="number" min="0" max="50"`],
  ])}</div>` : "";
  /** @type {ReadonlyArray<readonly [string, string, string, boolean]>} */
  const prodSwitches = [
    ["lblProdCustom", `支持绣字母定制（+¥${p.customExtraYuan}）`, "chkProdCustom", p.enableCustom],
    ["lblProdZero", "设为引流测试款（零利润）", "chkProdZeroProfit", p.isZeroProfitSku],
    ["lblProdAutoSyncStock", "抖店安全库存自动补库", "chkProdAutoSyncStock", p.autoSyncDoudianStock !== false],
  ];
  return html`<div class="page-wrap">
    <div class="fx-b g12">
      <div><h1 class="type-title">产品管理</h1><div class="q-sub tabular" style="margin-top:3px">共 ${styles.length} 款 · ${outCnt > 0 ? `${outCnt} 色毛线断货` : `${lib.length} 色毛线全有货`}</div></div>
      <div class="fx">
        <button class="btn btn-card tap-btn" id="btnOpenYarnModal" type="button"><span>毛线断色</span>${badge(`${outCnt > 0 ? "b-err" : "b-ok"} tabular`, outCnt > 0 ? `${outCnt} 断` : "全有货")}</button>
        ${btn("btn-card tap-btn", "复制当前款", html`id="btnProdClone"`)}
        ${btn("btn-card tap-btn c-brand", "+ 新建商品", html`style="border-color:var(--brand);font-weight:600" data-new-prod`)}
      </div>
    </div>
    <div class="two-col-shell">
      <aside class="grouped-list" aria-label="商品清单">
        ${styles.length ? styles.map((st) => {
          const po = (STATE.studioAssets.products || []).find((x) => x.skuCode === st._id);
          const firstY = Array.isArray(st.yarnBom) ? (st.yarnBom[0]?.yarnCode || "") : (Object.keys(st.yarnBom || {})[0] || "");
          const hex = lib.find((y) => y.code === firstY)?.hex || "#CFD7E8", live = po ? po.isOnSale !== false : true;
          return html`<button class="prod-list-btn tap-btn${STATE.activeProdKey === st._id ? " active" : ""}" data-load-prod="${st._id}" type="button">
            <span class="fx g10 f1 min0"><span class="yarn-swatch" style="background:${hex}" aria-hidden="true"></span>
              <span class="f1 min0"><strong class="fs-md trunc" style="display:block;color:var(--ink)">${po?.title || st._id}</strong>
              <span class="q-sub tabular trunc" style="display:block;margin-top:2px">售价 ¥${fenToInputYuan(po?.priceFen || 0)} · 工钱 ¥${fenToInputYuan(st.craftFeeFen || 0)}</span></span></span>
            ${badge(`${live ? "b-ok" : "b-muted"} shrink0`, live ? "在售" : "草稿")}</button>`;
        }) : html`<div class="tc q-sub" style="padding:20px">暂无商品，点右上角「+ 新建商品」开始</div>`}
      </aside>
      <main class="col g16 min0">
        <div class="grouped-list">
          ${grpRow(html`<label for="inpProdTitle" class="shrink0">商品名称</label>`, html`<div class="col g4 f1" style="align-items:flex-end;min-width:220px;max-width:340px">
            <input id="inpProdTitle" class="grouped-input w100" value="${p.title}" placeholder="比如：泡泡花钥匙扣" />${titleBadge}
            <div class="field-err" id="prodNameError" role="alert"${STATE.prodNameError ? "" : html` hidden`}>${STATE.prodNameError || ""}</div></div>`)}
          <div class="grouped-row" style="display:block"><div class="price-grid-3">${fldGrid([
            ["inpProdPrice", "售价（元）", p.priceYuan, html`type="number" inputmode="decimal" step="1" min="1" style="font-weight:600"`],
            ["inpProdCraft", "织女工钱（元）", p.craftFeeYuan, html`type="number" inputmode="decimal" step="0.5" min="0" style="font-weight:600"`],
            [`yarnG_${mainYarn.code}`, "主用线量（克）", mainYarn.g, html`type="number" inputmode="numeric" min="1" max="200" data-yarn-g="${mainYarn.code}" style="font-weight:600"`],
          ])}</div></div>
          <div class="grouped-row col g10" style="align-items:stretch">
            <div class="fx-b"><span class="grouped-row-label">主用毛线颜色</span>
              <span id="yarnCostBadge" class="q-sub tabular">${yarns.map((y) => y.name).join(" / ")} · 线费 ¥${eco.materialCostWithWaste.toFixed(2)}</span></div>
            <div class="fx g6">${lib.map((y) => {
              const on = y.code in (p.selectedYarns || {});
              return html`<button class="copy-pill tap-btn${on ? " is-on" : ""}" style="${!y.active ? "opacity:0.45" : ""}" data-toggle-yarn="${y.code}" aria-pressed="${on ? "true" : "false"}" type="button">
                <span class="yarn-swatch" style="width:10px;height:10px;background:${y.hex}" aria-hidden="true"></span><span>${y.name}</span></button>`;
            })}</div>${extraYarns}
            <div id="yarnPoolGuardMount">
              ${eco.outOfStockYarns.length ? html`<div class="guard-note" role="alert">包含已断色毛线（${eco.outOfStockYarns.join("、")}），请取消勾选或去「毛线断色」恢复。</div>` : ""}
              ${eco.yarnPoolDeficit ? html`<div class="guard-note" role="alert">毛线补贴（¥${Number(p.yarnPoolYuan || 0).toFixed(2)}）低于用线成本（¥${eco.materialCostWithWaste.toFixed(2)}），请在下方展开调高毛线补贴。</div>` : ""}
            </div>
          </div>
          ${prodSwitches.map(([lid, lbl, cid, on]) => grpRow(
            html`<span id="${lid}" class="grouped-row-label">${lbl}</span>`,
            swBtn(on, html`aria-labelledby="${lid}" data-prod-switch="${cid}"`),
          ))}
        </div>
        ${cardBox(html`<div class="fx-b"><strong class="fs-md">织女图解圈数</strong>
            <div class="fx">${btn("btn-ghost btn-xs tap-btn", "预览织女手机页", html`id="btnOpenPhonePreview"`)}${btn("btn-ghost btn-xs tap-btn", "+ 加一圈", html`data-add-round`)}</div></div>${partTabs}
          <div class="col">${(part.rounds || []).map((rd, i) => {
            const vObj = rd.videoId ? STITCH_VIDEOS.find((v) => v.id === rd.videoId) : null;
            return html`<div class="round-simple-row"><span class="round-simple-label tabular">第 ${i + 1} 圈</span>
              <input class="grouped-input f1 min0" value="${rd.text}" data-rd-f="${i}:text" data-rd-enter="${i === part.rounds.length - 1 ? "1" : "0"}" placeholder="写这一圈怎么钩…" aria-label="第 ${i + 1} 圈钩法" />
              <div class="round-simple-actions">${btn("btn-ghost btn-xs tap-btn", vObj ? "▶ 视频" : "+ 视频", html`data-open-vid-pick="${i}"`)}${part.rounds.length > 1 ? btn("btn-ghost btn-xs tap-btn", "删除", html`data-rd-op="del:${i}" aria-label="删除第 ${i + 1} 圈"`) : ""}</div></div>`;
          })}</div><div class="q-sub">在最后一圈按回车可直接加下一圈</div>`)}
        ${foldBox("抖店发布参数与成本明细（默认继承全店设置）", html`<div id="marginBarMount" class="tabular q-sub fx-b g6">
            <strong class="${marginWarn ? "c-err" : "c-ok"}">${p.isZeroProfitSku ? `零利润款结余 ¥${eco.netProfit.toFixed(2)}` : `每件毛利 ¥${eco.netProfit.toFixed(2)}（${eco.marginPct.toFixed(1)}%）`}</strong>
            <span>工钱 ¥${p.craftFeeYuan} · 线费 ¥${p.yarnPoolYuan} · 运费 ¥${p.shipShareYuan} · 辅料 ¥${p.accessoryYuan}</span></div>
          <div class="price-grid-3">${fldIn("inpProdSku", "款式编号", p.skuCode)}
            <label class="fld"><span class="q-sub">发货时间</span>${selBox("selProdShip", [["presale_5", "预售 5 天"], ["presale_7", "预售 7 天"], ["spot_48", "现货 48 小时"], ["spot_24", "现货 24 小时"]], p.shipMode)}</label>
            ${fldGrid([
              ["inpProdMin", "标准工时（分钟）", p.standardMin, html`type="number" min="10" max="600"`],
              ["inpProdYarnPool", "毛线补贴（元）", p.yarnPoolYuan, html`type="number" step="0.5" min="0"`],
              ["inpProdShipShare", "运费补贴（元）", p.shipShareYuan, html`type="number" step="0.5" min="0"`],
              ["inpProdWaste", "毛线损耗（%）", Math.round((p.wasteRateBp || 1000) / 100), html`type="number" step="1" min="0" max="30"`],
              ["inpProdAcc", "辅料成本（元）", p.accessoryYuan, html`type="number" step="0.1" min="0"`],
              ["inpProdDyTpl", "抖店模板商品号", p.douyinTemplateId], ["inpProdLeafCid", "抖店类目编号", p.leafCategoryId], ...custFields,
            ])}</div>
          <div class="fx g12">
            <label class="inline-chk"><span class="q-sub">发到抖店时</span>${selBox("selProdPubMode", [["save_draft", "先存草稿"], ["pause_before_publish", "发布前停下核对"], ["submit_publish", "直接提交审核"]], p.publishMode)}</label>
            ${btn("btn-ghost btn-xs", "+ 套用圆头模板", html`data-add-module`)}${btn("btn-ghost btn-xs", "+ 新增部件", html`data-add-part`)}
            <label class="inline-chk"><input type="checkbox" id="chkProdCreator"${p.isCreatorCollab ? html` checked` : ""} /> 联名款</label>
          </div>${creatorFields}`)}
        <div class="fx-b g10" style="padding-top:4px">
          <span class="q-sub" id="prodDraftStatus">${STATE.prodDraftRestored ? html`已恢复本地草稿 ${draftBtn("重置")}` : STATE.prodDraftSavedAt ? html`刚刚已自动存草稿 ${draftBtn("清空草稿")}` : "草稿会自动保存在本地"}</span>
          <div class="fx">
            <button class="btn btn-ghost tap-btn" id="btnProdDownloadXlsx"${blocked ? html` disabled` : ""} type="button">下载表格</button>
            <button class="btn btn-card tap-btn" id="btnProdPubMini"${blocked ? html` disabled` : ""} type="button">仅发小程序</button>
            <button class="btn btn-primary tap-btn" id="btnProdPubAll"${blocked ? html` disabled` : ""} type="button">保存并上架</button>
          </div>
        </div>
      </main>
    </div>
  </div>`;
}

/** @param {HTMLElement} root */
function captureActiveFocus(root) {
  /** @type {(Element & import("./adminTypes.d.ts").AdminControlFields) | null} */
  const el = document.activeElement;
  if (!el || !root.contains(el) || !el.id) return null;
  const isTxt = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
  return { id: el.id, start: isTxt && typeof el.selectionStart === "number" ? el.selectionStart : null, end: isTxt && typeof el.selectionEnd === "number" ? el.selectionEnd : null };
}
/** @param {{ id: string; start: number | null; end: number | null } | null} snap */
function restoreActiveFocus(snap) {
  const next = snap && byId(snap.id);
  if (!next || typeof next.focus !== "function") return;
  next.focus({ preventScroll: true });
  if (snap.start !== null && typeof next.setSelectionRange === "function") {
    try { next.setSelectionRange(snap.start, snap.end ?? snap.start); }
    catch (err) { console.warn("[admin] restoreActiveFocus selection skipped:", err); }
  }
}

function computeUnifiedStatus() {
  const recon = STATE.overview?.latestReconcileStatus, reconOk = !recon || (recon.ok === true && Number(recon.mismatchCount ?? 0) === 0);
  const hs = STATE.health?.status || "unknown", dlq = STATE.deadLetters?.length || Number(STATE.health?.checks?.deadLetters?.metrics?.openCount ?? 0);
  const iqCnt = Number(STATE.health?.checks?.deadLetters?.metrics?.quarantineOpenCount ?? 0);
  const sc = STATE.selfCheckReport || STATE.wsSnapshot?.lastSelfCheck || null, rp = STATE.wsSnapshot?.riskPaused || null;
  const exc = Array.isArray(STATE.wsSnapshot?.exceptions) ? STATE.wsSnapshot.exceptions : [];
  if (rp) return { cls: "is-err", label: rp.source === "cloud" ? "后台掉登录" : rp.kind === "auth_expired" ? "抖店掉登录" : "待人工验证", title: rp.reason || (rp.source === "cloud" ? "运营后台登录已过期，请重新登录" : "抖店触发验证，点开查看并恢复") };
  if (!reconOk || hs === "red" || sc?.status === "red" || exc.length > 0) {
    return { cls: "is-err", label: !reconOk ? "账本有差" : sc?.status === "red" ? "体检异常" : exc.length ? `拦截 ${exc.length}` : "云端异常", title: "存在需要查看的运行异常，点开总览处理" };
  }
  if (!STATE.wsOnline) return { cls: "is-offline", label: "助手离线", title: "本机电脑助手未连接，点开查看状态或一键重启" };
  if (hs === "yellow" || dlq > 0 || sc?.status === "yellow") {
    const lbl = iqCnt > 0 && dlq === iqCnt ? `隔离(${iqCnt})` : iqCnt > 0 && dlq > iqCnt ? `预警(${dlq}·隔离${iqCnt})` : dlq > 0 ? `预警(${dlq})` : "有预警";
    const ttl = iqCnt > 0 ? `运行存在 ${iqCnt} 条单单隔离死信（共 ${Math.max(dlq, iqCnt)} 条预警，已保护健康订单），点开查看详情` : "运行存在提醒项，点开查看详情";
    return { cls: "is-offline", label: lbl, title: ttl };
  }
  return { cls: "", label: "运行正常", title: "云端账本、抖店会话与本机助手均运行正常，点开查看体检总览" };
}

export function renderWorkstationRailOnly() {
  document.body.classList.toggle("helper-offline", !STATE.wsOnline);
  const pill = byId("btnHelperStatus");
  if (pill) {
    const st = computeUnifiedStatus(), short = st.label === "运行正常" ? "正常" : st.label;
    pill.classList.toggle("is-offline", st.cls === "is-offline"); pill.classList.toggle("is-err", st.cls === "is-err");
    pill.title = st.title; pill.setAttribute("aria-label", `查看系统状态：${short}`);
    const lbl = pill.querySelector("span:last-child");
    if (lbl) lbl.textContent = short;
  }
  const banner = byId("dispatchCard");
  if (banner && isAdminAuthed() && STATE.tab === "inbox") { const snap = captureActiveFocus(banner); setOuterHtml(banner, renderAutopilotBanner()); restoreActiveFocus(snap); }
}

const ICO_LOCK = html`<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;
const ICO_CHEV = html`<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>`;
const ICO_ALERT = html`<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`;
const ICO_SHIELD = html`<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/></svg>`;
const ICO_CHECK = html`<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><path d="M20 6 9 17l-5-5"/></svg>`;

/** @param {import("./adminTypes.d.ts").DualEnvState} dual @param {boolean} hasProd @returns {SafeHtml} */
function renderEnvCapsuleAndPopover(dual, hasProd) {
  const dbMode = dual.webMode;
  const prodTitle = hasProd
    ? "线上正式库（生产环境，允许全部真实抖店写操作）"
    : "正式云环境尚未配置（在 .env.prod.local 填入 WXTZ_PROD_API_URL 后启用）";
  const runtimeMeta = RUNTIME_MODE_META[dual.runtimeMode] || RUNTIME_MODE_META.dev_sim;
  let capCls = "st-prod";
  let capLabel = dual.wsOnline ? "线上正式 · 助手同步" : "线上正式";
  if (STATE.envSwitching) {
    capCls = "st-switching";
    capLabel = "正在切回正式云端…";
  } else if (dual.kind === "split_ws_on_local") {
    capCls = "st-split";
    capLabel = `脑裂异常 · 助手卡在 ${dual.wsEndpointShort || "测试口"}`;
  } else if (dual.kind === "prod_heartbeat_stale") {
    capCls = "st-split";
    capLabel = `线上正式 · 助手失联 ${dual.heartbeatAgeMin} 分`;
  } else if (dual.kind === "split_web_local_ws_prod") {
    capCls = "st-brand";
    capLabel = "网页本机 · 助手锁在正式";
  } else if (dual.kind === "local_drill" && dual.runtimeMode === "test_shop") {
    capCls = "st-brand";
    capLabel = dual.activeShopLabel ? `备店实测 · ${dual.activeShopLabel}` : "备店实测 · 本机库";
  } else if (dual.kind === "local_drill") {
    capCls = "st-local";
    capLabel = "本地仿真 · 抖店禁写";
  }
  const showLock = !STATE.envSwitching && dual.prodLocked && (dual.kind === "prod_synced" || dual.kind === "split_web_local_ws_prod");
  const webMeta = /** @type {Record<string, { shortLabel: string; label: string; badgeCls: string }>} */ (DB_MODE_META)[dbMode] || DB_MODE_META.local;
  const webShort = formatEndpointShort(STATE.endpointUrl);
  let wsBadgeCls = "b-muted";
  let wsBadgeTxt = "未连接";
  if (STATE.envSwitching) {
    wsBadgeCls = "b-brand"; wsBadgeTxt = "切换中";
  } else if (!dual.wsOnline) {
    wsBadgeCls = dual.heartbeatStale ? "b-err" : "b-muted";
    wsBadgeTxt = dual.heartbeatStale ? `失联 ${dual.heartbeatAgeMin} 分` : "未连接";
  } else if (dual.kind === "split_ws_on_local") {
    wsBadgeCls = "b-err"; wsBadgeTxt = "脑裂异常";
  } else if (dual.wsStage === "prod") {
    wsBadgeCls = "b-ok"; wsBadgeTxt = "线上正式";
  } else if (dual.runtimeMode === "test_shop") {
    wsBadgeCls = "b-brand"; wsBadgeTxt = "备店实测";
  } else if (dual.wsStage === "local") {
    wsBadgeCls = "b-warn"; wsBadgeTxt = "本地仿真";
  } else {
    wsBadgeCls = "b-ok"; wsBadgeTxt = "在线";
  }
  const lockRow = STATE.wsOnline
    ? html`<div class="env-lock-row">
        <div class="min0">
          <div class="fs-xs" style="font-weight:700;color:var(--ink)">生产防劫持锁</div>
          <div class="q-sub" style="font-size:11px">锁定后，本地测试页不再静默改写助手网关</div>
        </div>
        ${swBtn(dual.prodLocked, html`id="swProdEndpointLock" data-ws-bool="prodEndpointLocked" aria-label="生产防劫持锁"`)}
      </div>`
    : "";
  const switchGroupHtml = isLoopbackOriginPage()
    ? html`<div class="env-switch env-switch-full" id="envSwitchGroup" role="group" aria-label="切换数据库环境">
        <button class="env-btn is-local${dbMode === "local" ? " active" : ""}" data-switch-db="local" aria-pressed="${dbMode === "local" ? "true" : "false"}" type="button" title="本机测试库（支持本地仿真或已锁定测试备店实测，严禁操作主店）">本机测试</button>
        <button class="env-btn is-prod${dbMode === "prod" ? " active" : ""}" data-switch-db="prod" aria-pressed="${dbMode === "prod" ? "true" : "false"}" type="button"${hasProd ? "" : html` disabled`} title="${prodTitle}">线上正式</button>
      </div>`
    : "";
  const activeShopSlot = String(STATE.wsSnapshot?.activeShopProfile?.logicalShopId || STATE.wsSnapshot?.config?.doudianShopId || "D1").trim().toUpperCase();
  const isFleverActive = dual.runtimeMode === "test_shop" || activeShopSlot === "FLEVER";
  const shopSwitchHtml = isLoopbackOriginPage() && dbMode === "local" && STATE.wsOnline
    ? html`<div class="col g4">
        <div class="kv-line"><span class="q-sub" style="font-size:11px;font-weight:600">切换操作抖店店铺</span><span class="q-sub" style="font-size:11px">${isFleverActive ? "真店实测已锁定备店" : "主店仅仿真禁写"}</span></div>
        <div class="env-switch env-switch-full" id="envShopSwitchGroup" role="group" aria-label="切换操作抖店店铺">
          <button class="env-btn is-local${!isFleverActive ? " active" : ""}" data-switch-shop="D1" aria-pressed="${!isFleverActive ? "true" : "false"}" type="button" title="主店 D1（本机测试库下严禁真实操作抖店）">主店 D1（本地仿真）</button>
          <button class="env-btn${isFleverActive ? " active" : ""}" data-switch-shop="FLEVER" aria-pressed="${isFleverActive ? "true" : "false"}" type="button" title="切到已绑定数字店铺 ID 的备店 FLEVER 进行真店实测">备店 FLEVER（真店实测）</button>
        </div>
        <button class="btn btn-ghost btn-compact w100 tap-btn" data-open-flever-panel type="button">配置备店档案与实测台</button>
      </div>`
    : "";
  const curMode = STATE.mode === "full" ? "full" : STATE.mode === "assist" ? "assist" : "confirm";
  const wsAutoOn = STATE.wsSnapshot ? STATE.wsSnapshot.config?.autopilotEnabled !== false : true;
  const canClickGear = STATE.wsOnline || isLoopbackOriginPage();
  const modeHint = dbMode === "local" && STATE.wsOnline && !wsAutoOn
    ? "本机测试期已暂停抓真店单"
    : STATE.wsOnline
      ? (wsAutoOn ? "运行中 · 一键切档" : "已暂停 · 点档位一键启动")
      : isLoopbackOriginPage()
        ? "点击自动唤醒本机助手"
        : "连接助手后可切换";
  const pauseActive = STATE.wsOnline && !wsAutoOn;
  /** @param {"assist" | "confirm" | "full"} key @returns {boolean} */
  const gearActive = (key) => (!STATE.wsOnline || wsAutoOn) && curMode === key;
  const gearDisAttr = canClickGear ? "" : html` disabled`;
  const modeSwitchHtml = html`<div class="col g4">
      <div class="kv-line"><span class="q-sub" style="font-size:11px;font-weight:600">自动发件档位</span><span class="q-sub" style="font-size:11px">${modeHint}</span></div>
      <div class="env-switch env-switch-full" id="envAutopilotModeGroup" role="group" aria-label="切换自动发件档位">
        <button class="env-btn is-local${pauseActive ? " active" : ""}" data-mode="pause" aria-pressed="${pauseActive ? "true" : "false"}" type="button"${gearDisAttr} title="暂停定时抓单、库存巡航与自动发件">暂停</button>
        <button class="env-btn${gearActive("assist") ? " active" : ""}" data-mode="assist" aria-pressed="${gearActive("assist") ? "true" : "false"}" type="button"${gearDisAttr} title="助手只帮你在抖店填好地址选好快递，不点提交">只填单</button>
        <button class="env-btn${gearActive("confirm") ? " active" : ""}" data-mode="confirm" aria-pressed="${gearActive("confirm") ? "true" : "false"}" type="button"${gearDisAttr} title="自动抓单拦退单，到点弹卡片等你点一次确认再发件">确认后发</button>
        <button class="env-btn is-prod${gearActive("full") ? " active" : ""}" data-mode="full" aria-pressed="${gearActive("full") ? "true" : "false"}" type="button"${gearDisAttr} title="抓单、拦退单、到点检查无误后全自动下单发件">全自动</button>
      </div>
    </div>`;
  const showOneClickCta = hasProd && (dual.kind !== "prod_synced" || !STATE.wsOnline);
  const oneClickCta = showOneClickCta
    ? html`<button class="btn ${dual.kind === "split_ws_on_local" ? "btn-danger" : "btn-ok"} btn-sm w100 tap-btn" data-one-click-prod type="button"${STATE.envSwitching ? html` disabled` : ""}>${STATE.envSwitching ? "正在切回正式云端…" : "一键切回正式云端"}</button>`
    : "";
  const pairRow = !isLoopbackOriginPage() && !STATE.wsOnline
    ? html`<div class="env-pair-box">
        <div class="q-sub" style="font-size:11px">线上 HTTPS 绑定本机电脑助手（:3881）</div>
        <div class="env-pair-row">
          <input id="inpPairWsToken" class="grouped-input" type="password" value="${STATE.workstationToken || ""}" placeholder="粘贴本机 wxtz_ws_token" aria-label="本机电脑助手访问令牌" />
          <button class="btn btn-primary btn-xs shrink0 tap-btn" id="btnSavePairWsToken" data-save-pair-ws-token type="button">配对</button>
        </div>
      </div>`
    : "";
  return html`<div class="env-capsule-wrap" id="envCapsuleWrap">
    <button class="env-capsule tap-btn ${capCls}" id="btnEnvCapsule" data-toggle-env-popover aria-expanded="${STATE.envPopoverOpen ? "true" : "false"}" aria-haspopup="dialog" aria-controls="envCapsulePopover" type="button" title="点击查看或切换双端环境状态">
      <span class="env-pulse-dot" aria-hidden="true"></span>
      <span class="env-capsule-lbl">${capLabel}</span>
      ${showLock ? ICO_LOCK : ""}
      ${ICO_CHEV}
    </button>
    <div class="env-popover glass-popover" id="envCapsulePopover" role="dialog" aria-label="双端环境连接状态"${STATE.envPopoverOpen ? "" : html` hidden`}>
      <div class="kv-line">
        <strong class="fs-xs">双端环境连接状态</strong>
        ${badge(isLoopbackOriginPage() ? "b-muted" : "b-brand", isLoopbackOriginPage() ? "本机入口" : "线上 HTTPS")}
      </div>
      <div class="env-dual-box">
        <div class="env-dual-row">
          <span class="env-dual-k">网页总控台</span>
          <div class="env-dual-v">
            ${badge(webMeta.badgeCls, webMeta.shortLabel)}
            <span class="mono-code">${webShort}</span>
          </div>
        </div>
        <div class="env-dual-row">
          <span class="env-dual-k">本机电脑助手 (:3881)</span>
          <div class="env-dual-v">
            <div class="fx g4" style="justify-content:flex-end">
              ${badge(wsBadgeCls, wsBadgeTxt)}
              ${dual.hasProdRefresh ? badge("b-ok", "30 天免密") : ""}
            </div>
            <span class="mono-code">${dual.wsOnline ? (dual.wsEndpointShort || "未配置") : "未连接"}</span>
          </div>
        </div>
        <div class="env-dual-row">
          <span class="env-dual-k">运行模式</span>
          <div class="env-dual-v">
            ${badge(runtimeMeta.badgeCls, runtimeMeta.label)}
            ${dual.activeShopLabel ? html`<span class="mono-code">${dual.activeShopLabel}</span>` : ""}
          </div>
        </div>
      </div>
      ${lockRow}
      ${switchGroupHtml}
      ${shopSwitchHtml}
      ${modeSwitchHtml}
      ${oneClickCta}
      ${pairRow}
    </div>
  </div>`;
}

/** @param {import("./adminTypes.d.ts").DualEnvState} dual @param {boolean} hasProd @returns {SafeHtml | string} */
function renderEnvRescueBanner(dual, hasProd) {
  if (STATE.envSwitching) {
    return html`<div id="envRescueBanner" class="env-rescue-banner is-brand" role="status" aria-live="polite">
      <div class="env-rescue-inner">
        <div class="env-rescue-left">${ICO_SHIELD}<div class="env-rescue-text"><strong class="env-rescue-title">正在一键切回正式云端：${STATE.envSwitchStepText || "正在校验凭证并执行自检…"}</strong></div></div>
      </div>
    </div>`;
  }
  if (dual.kind === "split_ws_on_local") {
    const portLabel = dual.wsEndpointShort || dual.wsEndpointUrl || "测试端口";
    const staleNote = dual.heartbeatAgeMin > 0 ? `，云端心跳已失联 ${dual.heartbeatAgeMin} 分钟` : "";
    const subNote = dual.hasProdRefresh
      ? "检测到本机持有 30 天正式凭证，点击右侧将自动切回正式云端、开启生产防劫持锁、清扫测试残留并自检。"
      : "点击右侧将切回正式云端、开启生产防劫持锁并执行 L1–L3 轻量自检。";
    return html`<div id="envRescueBanner" class="env-rescue-banner is-err" role="alert">
      <div class="env-rescue-inner">
        <div class="env-rescue-left">${ICO_ALERT}<div class="env-rescue-text"><strong class="env-rescue-title">双端脑裂异常：本机电脑助手当前卡在 ${portLabel}${staleNote}</strong><span class="env-rescue-sub">${subNote}</span></div></div>
        <div class="fx g6 shrink0"><button class="btn btn-danger btn-xs tap-btn" id="btnOneClickSwitchProd" data-one-click-prod type="button"${hasProd ? "" : html` disabled`}>一键切回正式云端</button></div>
      </div>
    </div>`;
  }
  if (dual.kind === "prod_heartbeat_stale") {
    return html`<div id="envRescueBanner" class="env-rescue-banner is-warn" role="alert">
      <div class="env-rescue-inner">
        <div class="env-rescue-left">${ICO_ALERT}<div class="env-rescue-text"><strong class="env-rescue-title">正式云端检测到电脑助手已失联 ${dual.heartbeatAgeMin} 分钟</strong><span class="env-rescue-sub">助手可能未启动、掉在测试端口或尚未完成本机配对，请点右侧面板检查连接。</span></div></div>
        <div class="fx g6 shrink0"><button class="btn btn-warn btn-xs tap-btn" data-toggle-env-popover type="button">打开环境面板连接助手</button></div>
      </div>
    </div>`;
  }
  if (dual.kind === "local_drill") {
    const isTestShop = dual.runtimeMode === "test_shop";
    const bannerCls = isTestShop ? "is-brand" : "is-warn";
    const bannerTitle = isTestShop
      ? `当前为备店实测模式${dual.activeShopLabel ? `（${dual.activeShopLabel}）` : ""} · 数据落本机测试库，正式主店与正式云库已隔离`
      : "当前为本地仿真演练 · 真实抖店巡航与写操作已自动暂停隔离（正式 30 天免密凭证独立保留）";
    return html`<div id="envRescueBanner" class="env-rescue-banner ${bannerCls}">
      <div class="env-rescue-inner">
        <div class="env-rescue-left">${ICO_SHIELD}<div class="env-rescue-text"><strong class="env-rescue-title">${bannerTitle}</strong></div></div>
        ${hasProd ? html`<div class="fx g6 shrink0"><button class="btn btn-ok btn-xs tap-btn" id="btnOneClickSwitchProd" data-one-click-prod type="button">一键切回正式云端</button></div>` : ""}
      </div>
    </div>`;
  }
  if (dual.kind === "split_web_local_ws_prod") {
    return html`<div id="envRescueBanner" class="env-rescue-banner is-brand">
      <div class="env-rescue-inner">
        <div class="env-rescue-left">${ICO_SHIELD}<div class="env-rescue-text"><strong class="env-rescue-title">当前网页查看本机测试库 · 本机电脑助手仍安全锁定在线上正式云端</strong></div></div>
        <div class="fx g6 shrink0">
          ${hasProd ? html`<button class="btn btn-ok btn-xs tap-btn" id="btnOneClickSwitchProd" data-one-click-prod type="button">网页切回线上正式</button>` : ""}
          <button class="btn btn-ghost btn-xs tap-btn" data-switch-db="local" type="button">助手也切来本机演练</button>
        </div>
      </div>
    </div>`;
  }
  if (STATE.envRecoveredBannerText) {
    return html`<div id="envRescueBanner" class="env-rescue-banner is-ok" role="status">
      <div class="env-rescue-inner">
        <div class="env-rescue-left">${ICO_CHECK}<div class="env-rescue-text"><strong class="env-rescue-title">${STATE.envRecoveredBannerText}</strong></div></div>
        <div class="fx g6 shrink0"><button class="btn btn-ghost btn-xs tap-btn" data-dismiss-env-recovered type="button">知道了</button></div>
      </div>
    </div>`;
  }
  return "";
}

export function renderAll() {
  document.body.classList.toggle("helper-offline", !STATE.wsOnline);
  const root = byId("appRoot"), focusSnap = root ? captureActiveFocus(root) : null;
  const recFold = byId("foldWeaverRecruit");
  if (recFold) STATE.showWeaverRecruitFold = Boolean(recFold.open);
  const openCnt = STATE.tasks.length + (Array.isArray(STATE.wsSnapshot?.exceptions) ? STATE.wsSnapshot.exceptions.length : 0) + getDedupedOpenTickets().length;
  const st = computeUnifiedStatus(), short = st.label === "运行正常" ? "正常" : st.label;
  const tabs = new Map([
    ["inbox", renderInboxView], ["product", renderProductStudioView], ["media", renderProductStudioView], ["csv", renderCsvView],
    ["cs", () => html`<div class="page-wrap" style="max-width:1160px"><div class="fx-b"><h1 class="type-title">客服与售后</h1>${btn("btn-ghost btn-sm tap-btn", "← 返回待处理", html`data-tab="inbox"`)}</div>${renderCsView()}</div>`],
    ["people", () => renderSettingsHub("weaver")], ["funnel_cfg", () => renderSettingsHub("weaver")],
    ["finance", () => renderSettingsHub("money")], ["analytics", () => renderSettingsHub("more")],
  ]);
  const tabHtml = (tabs.get(STATE.tab) || renderSettingsHub)();
  const primaryTabs = NAV_TABS.filter((x) => x.primary), activeParent = getParentNavKey(STATE.tab), dbMode = getActiveDbMode();
  const hasProd = Boolean(STATE.prodApiUrl);
  const dual = computeDualEnvState();
  const envHtml = renderEnvCapsuleAndPopover(dual, hasProd);
  const rescueBannerHtml = renderEnvRescueBanner(dual, hasProd);
  const navBtns = primaryTabs.map((item) => {
    const act = activeParent === item.key, pill = item.key === "inbox" && openCnt > 0 ? html`<span class="nav-count-pill tabular">${openCnt}</span>` : "";
    return html`<button class="seg-nav-btn tap-btn${act ? " active" : ""}" data-tab="${item.key}" aria-current="${act ? "page" : "false"}" type="button"><span>${item.lbl}</span>${pill}</button>`;
  });
  setHtml(root, html`<header class="glass-topbar app-topbar env-is-${dbMode}${dual.kind === "split_ws_on_local" ? " env-is-split" : ""} tabular" id="topChromeHeader">
    <div class="glass-topbar-inner">
      <div class="topbar-brand-group"><span class="topbar-brand-title">无限天真</span><span class="topbar-version-tag tabular" id="appVersionBadge" title="前端版本 v${APP_VERSION} · 构建日期 ${APP_BUILD_DATE} · 当前：${dbMode === "local" ? "开发版" : "正式版"}">v${APP_VERSION}</span>${envHtml}</div>
      <nav class="seg-nav desktop-nav-seg" aria-label="主导航">${navBtns}</nav>
      <div class="topbar-actions-group">
        <button class="topbar-chip tap-btn" id="btnOpenSpotlight" type="button" aria-label="搜索单号、织女或设置" title="搜订单号、快递号、织女或设置 (⌘K)">
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.6-3.6"/></svg>
          <span class="hide-sm">搜索</span><kbd class="hide-sm">⌘K</kbd></button>
        <button class="topbar-status-btn tap-btn${st.cls ? ` ${st.cls}` : ""}" id="btnHelperStatus" type="button" aria-label="查看系统状态：${short}" title="${st.title}">
          <span class="helper-dot" aria-hidden="true"></span><span class="hide-sm">${short}</span></button>
        <button class="topbar-chip tap-btn" id="btnOpenAuth" type="button" title="管理员账号与退出">${isAdminAuthed() ? "账号" : "登录"}</button>
      </div>
    </div>
    <nav class="mobile-nav-row" aria-label="移动端主导航"><div class="seg-nav">${navBtns}</div></nav>
  </header>${rescueBannerHtml}<div class="main-shell"><div class="workspace-pane">${tabHtml}</div></div>`);
  if (typeof window !== "undefined" && window.scrollY > 4) byId("topChromeHeader")?.classList.add("is-scrolled");
  restoreActiveFocus(focusSnap);
}
