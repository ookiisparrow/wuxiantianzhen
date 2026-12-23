import { html, renderSafeHtml, setHtml } from "../safeHtml.js";
import {
  DB_MODE_META, FORBIDDEN_TITLE_WORDS, STATE, STITCH_VIDEOS, byteLen, calcProductEconomics,
  computeSafeStockShareAllocation, fenToYuan, formatCstDateTime, getActiveDbMode, getYarnLib,
  isAdminAuthed, renderQrSvg,
} from "../f3b3Core.js";
import {
  badge, btn, btnSet, byId, copyPill, dlgFld, emptyRow, fx6, getActivePart, getDispatchGroups,
  getSelectedYarns, getSettingsDefaults, getTaxMetrics, grpRow, isPackageEligibleForManualHold, kv,
  optList, plainAddrSyncLabel, ri, segBtn, subBox,
} from "./viewHelpers.js";

/** @typedef {import("../safeHtml.d.ts").SafeHtml} SafeHtml */
/** @typedef {import("../safeHtml.d.ts").HtmlInterpolant} HtmlInterpolant */

/** @returns {SafeHtml} */
function renderPhonePreviewSafeHtml() {
  const p = STATE.prod, part = getActivePart(), eco = calcProductEconomics(), yarns = getSelectedYarns();
  if (STATE.previewRole === "weaver") {
    const curRound = part.rounds[p.curPreviewRound] || part.rounds[0];
    const curVid = curRound?.videoId ? STITCH_VIDEOS.find((v) => v.id === curRound.videoId) : null;
    const vidSay = curVid ? curVid.title : "本圈无视频";
    return html`<div class="phone-nav"><span>← 返回</span><span>歌词式图解 · ${part.name}</span><span class="c-ok">防截屏</span></div>
      <div class="phone-body">
        <div class="row-item sm col g4" style="align-items:stretch">
          <div class="fx-b g6"><strong class="fs-sm">${p.skuCode} · 工价 ¥${p.craftFeeYuan}${p.enableCustom ? `（绣字+¥${p.customCraftBonusYuan}）` : ""}</strong>${badge("b-brand", `${p.standardMin} 分钟`)}</div>
          <div class="fx g4">${yarns.map((y) => html`<span class="badge b-muted" style="font-weight:400"><span class="swatch-dot" style="background:${y.hex}"></span>${y.name} ${y.g}g</span>`)}</div>
        </div>
        <div class="fx g4">${(p.parts || []).map((pt, idx) => segBtn(idx === p.activePartIdx, html`data-prod-part="${idx}"`, pt.name))}</div>
        <div class="col g4">${(part.rounds || []).map((rd, i) => {
          const vObj = rd.videoId ? STITCH_VIDEOS.find((v) => v.id === rd.videoId) : null;
          return html`<button class="lyric-line${i === p.curPreviewRound ? " cur" : ""}" data-prev-round="${i}" aria-pressed="${i === p.curPreviewRound ? "true" : "false"}" type="button">
            <div class="fx-b g4"><strong>${rd.r}</strong><span>${vObj ? "▶ 针法视频 · " : ""}${rd.sts} 针</span></div>
            <div>${rd.text}</div>${rd.note ? html`<div class="fs-xs" style="opacity:0.88;margin-top:2px">提示：${rd.note}</div>` : ""}</button>`;
        })}</div>
        <div class="fx g4" style="margin-top:auto">
          ${btn("btn-soft btn-xs f1", curVid?.title ? `▶ ${curVid.title.slice(0, 8)}` : "本圈无视频", html`${curVid ? "" : html`disabled `}data-say="本圈短视频：${vidSay}（零音频焦点抢占）"`)}
          ${btn("btn-primary btn-xs f1", "下一圈 ✓", html`data-next-round`)}
        </div>
      </div>`;
  }
  const matYuan = Math.max(eco.materialCostWithWaste, Number(p.yarnPoolYuan || 0)).toFixed(1);
  return html`<div class="phone-nav"><span>←</span><span>天真市集（买家视角）</span><span>···</span></div>
    <div class="phone-body">
      <div class="col g4 tc phone-cover">${badge(p.isZeroProfitSku ? "b-ok" : "b-brand", p.isZeroProfitSku ? "无利润公开账目专款" : "主图 1:1 实拍封面")}<strong class="fs-sm">${p.skuCode}</strong></div>
      <div><div class="tabular c-brand" style="font-size:var(--fs-xl);font-weight:700">¥${Number(p.priceYuan || 0).toFixed(2)}</div>
        <div class="fs-sm" style="font-weight:600;margin-top:2px;line-height:1.38">${p.title}</div></div>
      <div class="fx g4">
        ${badge("b-muted", String(p.shipMode).startsWith("presale") ? "纯手工预售 5 天发" : "48h 现货直发")}
        ${p.enableCustom ? badge("b-warn", `直绣字母 +¥${p.customExtraYuan}`) : ""}
        ${p.isZeroProfitSku ? badge("b-ok", "公开透明账目") : ""}
        ${p.isCreatorCollab && p.creatorName ? badge("b-brand", `联名：${p.creatorName}`) : ""}
      </div>
      ${p.isZeroProfitSku
        ? html`<div class="transparent-box tabular"><strong>公开透明成本拆解（无利润专款）：</strong><br/>手艺人净工价 ¥${p.craftFeeYuan} · 毛线与辅料 ¥${matYuan} · 运费补贴 ¥${p.shipShareYuan} · 通道费 ¥${eco.platformFee.toFixed(1)}</div>`
        : html`<div class="row-item sm fs-xs c-mid">手艺人纯手工制作 · 随袋附工号护照卡 · 配色：${yarns.map((y) => y.name).join(" / ") || "基础配色"}</div>`}
      ${btn("btn-ok btn-sm w100", `微信立即支付 ¥${p.priceYuan}`, html`data-say="模拟预览：买家点击后将拉起微信支付" style="margin-top:auto"`)}
    </div>`;
}

/** @returns {string} */
export function renderPhonePreviewHtml() {
  return renderSafeHtml(renderPhonePreviewSafeHtml());
}

export function patchProductDerivedUI() {
  const p = STATE.prod, eco = calcProductEconomics(), bLen = byteLen(p.title);
  const hits = FORBIDDEN_TITLE_WORDS.filter((w) => String(p.title || "").includes(w));
  const titleOk = bLen >= 15 && bLen <= 60 && hits.length === 0, hasOut = eco.outOfStockYarns.length > 0;
  /** @param {string} id @param {string} cls @param {string} txt */
  const setBadge = (id, cls, txt) => { const el = byId(id); if (el) { el.className = `badge ${cls} tabular`; el.textContent = txt; } };
  setBadge("titleByteBadge", titleOk ? "b-ok" : "b-err", hits.length ? `含禁用词：${hits.join("、")}` : `${bLen} / 60 字节`);
  setBadge("yarnCostBadge", eco.yarnPoolDeficit ? "b-err" : "b-brand", `线费 ¥${eco.rawYarnCost.toFixed(2)} · 含损耗 ¥${eco.materialCostWithWaste.toFixed(2)}`);
  const gm = byId("yarnPoolGuardMount");
  if (gm) {
    setHtml(gm, html`${hasOut ? html`<div class="guard-note" role="alert">包含已断色毛线（${eco.outOfStockYarns.join("、")}），请先取消勾选或去「毛线断色」恢复后再上架。</div>` : ""}${eco.yarnPoolDeficit ? html`<div class="guard-note" role="alert">毛线补贴（¥${Number(p.yarnPoolYuan || 0).toFixed(2)}）低于实际用线成本（¥${eco.materialCostWithWaste.toFixed(2)}），请调高毛线补贴。</div>` : ""}`);
  }
  const blocked = eco.yarnPoolDeficit || hasOut || !titleOk;
  for (const id of ["btnProdPubAll", "btnProdPubMini"]) { const b = byId(id); if (b) b.disabled = blocked; }
  const dlXlsx = byId("btnProdDownloadXlsx");
  if (dlXlsx) {
    dlXlsx.disabled = blocked;
    if (!blocked) dlXlsx.removeAttribute("title");
  }
  const mb = byId("marginBarMount");
  if (mb) {
    const warn = (!p.isZeroProfitSku && eco.marginPct < 20) || eco.yarnPoolDeficit;
    const head = p.isZeroProfitSku ? `零利润款结余 ¥${eco.netProfit.toFixed(2)}` : `每件毛利 ¥${eco.netProfit.toFixed(2)}（${eco.marginPct.toFixed(1)}%）`;
    setHtml(mb, html`<strong class="${warn ? "c-err" : "c-ok"}">${head}</strong>
      <span class="q-sub">工钱 ¥${p.craftFeeYuan} · 线费 ¥${p.yarnPoolYuan} · 运费 ¥${p.shipShareYuan} · 辅料 ¥${p.accessoryYuan}</span>`);
  }
  const pm = byId("phonePreviewMount") || byId("phonePreviewBody"), pmModal = byId("phonePreviewModal");
  if (pm && (!pmModal || pmModal.open)) setHtml(pm, html`<div class="phone-frame">${renderPhonePreviewSafeHtml()}</div>`);
}

export function renderCoolingModalBody() {
  const cfg = getSettingsDefaults().doudian, list = STATE.overview?.coolingOrders || [], coolTitle = byId("coolTitle");
  if (coolTitle) coolTitle.textContent = `新单冷静期队列（预售 ${Number(cfg.presaleCoolMin)} 分 / 现货 ${Number(cfg.spotCoolMin)} 分 · 共 ${list.length} 笔）`;
  setHtml(byId("coolingList"), list.length ? html`${list.map((o) => ri(
    html`<div><strong>${o.externalOrderIds?.[0] || o.packageId} · ${o.skuSummary || ""}</strong>
      <div class="q-sub">渠道 ${o.channel || ""} · ${o.remainMin > 0 ? `预计剩余 ${o.remainMin} 分钟自动派单` : "冷静期已满，等待下一轮派单"}</div></div>`,
    fx6(html`${badge(o.remainMin > 0 ? "b-brand" : "b-ok", o.remainMin > 0 ? "冷静观察中" : "待下轮派单")}${btn("btn-primary btn-xs tap-btn", "立即放行派单", html`data-release-cooling="${o.packageId}"`)}${btn("btn-warn btn-xs tap-btn", "暂挂防自动发件", html`data-hold-pkg="${o.packageId}"`)}`), "",
  ))}` : html`<div class="q-sub">当前无处于冷静期等待中的订单包裹。</div>`);
}

export function renderAuthModalBody() {
  const el = byId("authModalBody"), cfg = getSettingsDefaults(), dbMode = getActiveDbMode();
  const modeMeta = DB_MODE_META[dbMode] || DB_MODE_META.local;
  const envBadge = badge(modeMeta.badgeCls, modeMeta.label);
  const showPersist30d = dbMode !== "local" || STATE.pendingProdSwitchAfterLogin;
  const errHtml = STATE.authInlineError
    ? html`<div id="authInlineError" class="field-error" role="alert">${STATE.authInlineError}</div>`
    : "";
  const defaultPersist30d = Boolean(STATE.wsOnline && (dbMode === "prod" || STATE.pendingProdSwitchAfterLogin));
  const persistChecked = STATE.authIssue30dDevice === true || (STATE.authIssue30dDevice === undefined && defaultPersist30d);
  const persistHtml = showPersist30d
    ? html`<label class="inline-chk fs-xs"><input type="checkbox" id="chkAuthPersist30d"${persistChecked ? html` checked` : ""} /><span>同时签发 30 天免密设备凭证并写入本机电脑助手</span></label>`
    : "";
  const submitLabel = STATE.pendingProdSwitchAfterLogin ? "验证口令并切回正式云端" : "验证口令并登录";
  setHtml(el, isAdminAuthed()
    ? html`${subBox(html`${kv("当前数据库", envBadge)}${kv("当前登录账号", html`<strong>${STATE.adminUser}</strong>`)}
        ${kv("后台网关地址", html`<span class="mono-code">${STATE.endpointUrl}</span>`)}
        ${kv("当前抖店驱动通道", badge("b-brand", cfg.doudian.driver === "ego_cdp" ? "个体店浏览器 (ego_cdp)" : "有限公司官方 API (doudian_openapi)"))}
        ${kv("有效授权设备", html`<strong>${cfg.devices.filter((d) => d.active).length} 台</strong>`)}`)}
      <div class="fx-e">${btn("btn-soft btn-sm", "去管理设备配对", html`id="btnAuthGoSettings"`)}${btn("btn-danger btn-sm", "退出登录 / 锁屏", html`id="btnAdminLogout"`)}</div>`
    : html`<div class="kv-line"><span class="q-sub">目标数据库</span>${envBadge}</div>
      ${dlgFld("inpAuthPasscode", "运营口令（Passcode）", html`<input id="inpAuthPasscode" type="password" placeholder="输入运营口令（至少 8 位）" autocomplete="current-password"${STATE.authInlineError ? html` class="has-err" aria-invalid="true"` : ""} />${errHtml}`)}
      ${persistHtml}
      <details><summary class="q-sub" style="cursor:pointer;user-select:none">高级：查看或修改后台网关地址</summary>
        <div style="margin-top:6px">${dlgFld("inpAuthEndpoint", "CloudBase / 本地 HTTP 网关地址", html`<input id="inpAuthEndpoint" value="${STATE.endpointUrl || `${location.origin}/wxtz-api`}" />`)}</div></details>
      <div class="fx-e">${btn("btn-primary btn-sm", submitLabel, html`id="btnAdminLoginSubmit"`)}</div>`);
}

export function renderSafeStockModalBody() {
  const s = STATE.safeStock, tax = getTaxMetrics(), entries = s.plan ? Object.entries(s.plan) : [];
  const rem = Math.max(0, tax.brakeYuan - tax.salesYuan);
  /** @param {number} n @param {number} [d] @returns {string} */
  const fmt = (n, d = 0) => n.toLocaleString("zh-CN", { minimumFractionDigits: d, maximumFractionDigits: d });
  const wsDis = !STATE.wsOnline ? html`disabled title="需先连接本机电脑助手"` : null;
  const planHtml = entries.length ? html`<div class="section-split">${entries.map(([sku, v]) =>
    subBox(html`<div class="kv-line"><strong>${sku}</strong>${badge("b-brand", `推荐可售 ${v.totalSafeQty} 件`)}</div><div class="q-sub">现货余货 ${v.readyStock} + 排产净产能 ${v.craftCapacity}</div>`),
  )}</div>` : html`<div class="q-sub">点击「重新实时演算可售库存」读取实时产能与余货上限。</div>`;
  const weightAlloc = computeSafeStockShareAllocation(STATE.studioAssets?.styles, s.sasaWeightPct);
  setHtml(byId("safeStockBody"), html`<div class="form-grid-2">
      ${dlgFld("inpSsHorizon", "制作窗口天数 H（天，上限 14 天）", html`<input id="inpSsHorizon" type="number" min="1" max="14" value="${Math.min(14, Math.max(1, Number(s.horizonDays || 5)))}" />`)}
      ${dlgFld("inpSsWeight", weightAlloc.label, html`<input id="inpSsWeight" type="number" min="0" max="100" step="5" value="${s.sasaWeightPct}" />`)}
    </div><div class="fx">${btn("btn-soft btn-xs", "重新实时演算可售库存", html`id="btnSsCalc"`)}${btn("btn-ghost btn-xs", "下载官方 .xlsx 库存表", html`id="btnSsXlsx"`)}</div>${planHtml}
    <div class="${tax.salesYuan >= tax.warnYuan ? "guard-note" : "transparent-box"}">本月已卖 ¥${fmt(tax.salesYuan, 2)} · 提醒线 ¥${fmt(tax.warnYuan)} · 刹车线 ¥${fmt(tax.brakeYuan)}（距刹车还剩 ¥${fmt(rem)}）</div>
    <div class="modal-foot">${btn("btn-ghost btn-sm", "关闭", html`id="btnSsCancel"`)}${btn("btn-primary btn-sm", "通过本机助手同步库存到抖店", wsDis ? html`id="btnSsPush" ${wsDis}` : html`id="btnSsPush"`)}</div>`);
}

export function renderOfflineShipModalBody() {
  const w = getDispatchGroups().find((x) => x.weaverId === STATE.offlineShipWeaverId);
  if (!w) return;
  /** @param {string} lbl @param {string} val @param {string} copyLbl @param {boolean} [brk] @returns {SafeHtml} */
  const row = (lbl, val, copyLbl, brk = false) => html`<div class="kv-line"><span class="q-sub">${lbl}</span>${btn("btn-soft btn-compact", "一键复制", html`data-copy-txt="${val}" data-copy-lbl="${copyLbl}"`)}</div>
    <div class="mono-code${brk ? " break" : ""}">${val || "无"}</div>`;
  setHtml(byId("offlineShipBody"), html`${subBox(html`<div class="kv-line"><strong>${w.weaverNo}（${w.pkgs} 包）</strong>${badge(w.mixRiskCls, w.mixRisk)}</div>
    ${row("1. 逗号分隔订单号串", w.orderNos.join(","), "逗号订单号串", true)}${row("2. 织女短码", w.weaverNo, "织女短码")}${row("3. 抖店动态发件别名", w.senderAlias, "动态发件别名")}`)}
    <div class="fx-e">${btn("btn-ghost btn-sm", "关闭", html`id="btnOffShipCancel"`)}</div>`);
}

export function renderSettlementModalBody() {
  const all = [...(STATE.overview?.openSettlementBatches || []), ...(STATE.overview?.settledBatches || [])];
  const b = all.find((x) => x._id === STATE.activeSettleBatchId) || all[0];
  if (!b) return;
  const bid = b._id || "", items = Array.isArray(b.items) ? b.items : [], totalFen = Number(b.totalAmountFen || 0);
  const failed = items.filter((it) => STATE.settleFailedMap.has(it.weaverId));
  const okFen = Math.max(0, totalFen - failed.reduce((s, it) => s + Number(it.amountFen || 0), 0));
  const isOpen = b.status === "exported" || b.status === "confirming", disAttr = !isOpen ? html` disabled` : "";
  const stBadge = badge(b.status === "paid" ? "b-ok" : b.status === "voided" ? "b-muted" : "b-warn", b.status || "");
  setHtml(byId("settlementBody"), html`${subBox(html`<div class="kv-line"><strong>批次 ${bid}</strong>${stBadge}</div>
      <div class="kv-line"><span>原始批次总额：¥${fenToYuan(totalFen)}（${b.payeeCount || items.length} 人）</span><strong>本次核销落账：¥${fenToYuan(okFen)}（剔除退票 ${failed.length} 人）</strong></div>`)}
    ${items.length ? html`<div class="sec-lbl"><span>勾选网银退票失败织女（failedWeaverIds，自动退回待结余额）</span></div><div class="col g6">${items.map((it) => {
      const f = STATE.settleFailedMap.has(it.weaverId);
      return ri(html`<label class="fx" style="cursor:pointer"><input type="checkbox" data-settle-fail="${it.weaverId}"${f ? html` checked` : ""}${disAttr} />
        <div><strong>${it.weaverNo || it.weaverId} · ${it.realName || ""}</strong><div class="q-sub">应发 ¥${fenToYuan(it.amountFen || 0)}</div></div></label>`, badge(f ? "b-err" : "b-ok", f ? "退票剔除" : "正常汇出"));
    })}</div>` : html`<div class="q-sub">点击下方按钮确认整批 ¥${fenToYuan(totalFen)} 已完成对公网银汇出并写入复式账本。</div>`}
    <div class="fx-b bt">${btn("btn-err btn-sm", "作废整批（voidSettlementBatch）", html`id="btnSettleVoid"${disAttr}`)}
      <div class="fx">${btn("btn-ghost btn-sm", "取消", html`id="btnSettleCancel"`)}${btn("btn-primary btn-sm", `确认核销 ¥${fenToYuan(okFen)} 并写复式账本`, html`id="btnSettleConfirm"${disAttr}`)}</div></div>`);
}

export function renderReviewerModalBody() {
  const rev = (STATE.reviewers || []).find((r) => r._id === STATE.editingReviewerId), revTitle = byId("revModalTitle");
  if (revTitle) revTitle.textContent = rev ? `编辑专职审核员 · ${rev.displayName}` : "新增专职审核员账号";
  setHtml(byId("reviewerModalBody"), html`${dlgFld("inpRevName", "审核员姓名", html`<input id="inpRevName" value="${rev ? rev.displayName : ""}" placeholder="例如：周岚" />`)}
    ${dlgFld("inpRevAcc", "织女端隐藏入口登录账号", html`<input id="inpRevAcc" value="${rev ? rev.username : ""}"${rev ? html` readonly` : ""} placeholder="例如：reviewer_zhou" />`)}
    ${dlgFld("inpRevPwd", rev ? "重置登录口令（留空不修改）" : "初始登录口令", html`<input id="inpRevPwd" type="password" placeholder="${rev ? "留空不修改" : "设置至少 6 位口令"}" />`)}
    ${dlgFld("selRevBound", "防自审绑定织女（boundUserId，禁止审核该织女成品）",
      html`<select id="selRevBound"><option value="">无关联织女（外部专职审核员）</option>${optList((STATE.weavers || []).map((w) => [w.userId, `${w.weaverNo} · ${w.name || ""}（${w.region || ""}）`]), rev?.boundUserId)}</select>`)}
    <div class="fx-e" style="padding-top:6px">${btnSet([["btn-ghost", "取消", html`id="btnRevCancel"`], ["btn-primary", "保存审核员配置", html`id="btnRevSave"`]], "btn-sm")}</div>`);
}

export function renderVideoPickerModalBody() {
  const t = STATE.vidPickTarget, part = t ? STATE.prod.parts[t.partIdx] : null, rd = t && part?.rounds?.[t.roundIdx];
  if (!t || !part || !rd) return;
  const vidTitle = byId("vidPickTitle");
  if (vidTitle) vidTitle.textContent = `为 ${part.name} · ${rd.r} 挂载针法短视频`;
  setHtml(byId("videoPickerBody"), html`<div class="q-sub">挂载后织女端歌词式图解仅在这一圈亮起短视频图标，播放时不抢听书音频焦点。</div>
    ${STITCH_VIDEOS.map((v) => ri(html`<div><strong>${v.title}</strong><div class="q-sub">${v.id}</div></div>`,
      btn(`${rd.videoId === v.id ? "btn-primary" : "btn-soft"} btn-xs`, rd.videoId === v.id ? "当前已挂 ✓" : "选择挂载", html`data-pick-vid="${v.id}"`)))}
    <div class="fx-b" style="padding-top:6px">${btnSet([["btn-ghost", "清除本圈短视频", html`data-pick-vid=""`], ["btn-ghost", "关闭", html`id="btnVidPickDone"`]])}</div>`);
}

export function renderLightboxContent() {
  const lb = byId("lbBody"), ok = byId("btnLbApprove"), ref = byId("btnLbToggleRef");
  const task = [...STATE.tasks, ...STATE.resolvedToday].find((t) => t.id === STATE.lbTaskId);
  if (!task?.photos) return;
  const ph = task.photos[STATE.lbPhotoIdx] || task.photos[0];
  if (!ph) return;
  const lbTitle = byId("lbTitle"), lbChk = byId("lbChecklist");
  if (lbTitle) lbTitle.textContent = `实拍放大 · ${ph.label}（${STATE.lbPhotoIdx + 1} / ${task.photos.length}）`;
  if (ref) {
    ref.textContent = STATE.lbCompareRef ? "隐藏标准参考图" : "并排对照标准参考图";
    ref.className = `btn ${STATE.lbCompareRef ? "btn-primary" : "btn-soft"} btn-xs`;
  }
  if (lbChk) lbChk.textContent = "必检：尺寸比例 · 五官对称 · 填充饱满无露棉 · 收口无线头";
  if (lb) {
    lb.className = `lightbox-grid${STATE.lbCompareRef ? " split" : ""}`;
    setHtml(lb, html`<div class="lightbox-img">${badge("b-brand", `织女实拍 · ${ph.label}`)}${ph.url ? html`<img src="${ph.url}" alt="${ph.label}" />` : html`<strong class="fs-md">${ph.cap}</strong>`}</div>
    ${STATE.lbCompareRef ? html`<div class="lightbox-img ref">${badge("b-ok", ph.refTitle)}<strong class="fs-md">${ph.refCap}</strong><span class="fs-xs c-ok">来源：产品图解台 SKU 质检标准基准</span></div>` : ""}`);
  }
  const locked = task.done || (task.id === STATE.selectedId && Boolean(task.rejectChips) && STATE.rejectChips.size > 0);
  if (ok) {
    ok.disabled = locked;
    ok.textContent = task.done ? "本单已处理" : locked ? `已选 ${STATE.rejectChips.size} 项瑕疵（无法放行）` : task.primaryLabel;
  }
}

export function renderSelfCheckModalBody() {
  const el = byId("selfCheckModalBody");
  if (!el) return;
  const sc = STATE.selfCheckReport || STATE.wsSnapshot?.lastSelfCheck || null;
  const busy = Boolean(STATE.selfCheckRunning || STATE.wsSnapshot?.phase === "self_check"), rerun = byId("btnSelfCheckRerunFull");
  if (rerun) { rerun.disabled = busy || !STATE.wsOnline; rerun.textContent = busy ? "正在全量体检…" : "立即全量体检"; }
  const recon = STATE.overview?.latestReconcileStatus, reconOk = !recon || (recon.ok === true && Number(recon.mismatchCount ?? 0) === 0);
  const hs = STATE.health?.status || "green", dlq = STATE.deadLetters?.length || Number(STATE.health?.checks?.deadLetters?.metrics?.openCount ?? 0);
  const frontierOn = Boolean(STATE.wsSnapshot?.frontierStatus?.installed && STATE.wsSnapshot?.frontierStatus?.wsReadyState === 1);
  /** @param {string} lbl @param {string} bCls @param {string} bTxt @param {string} desc @returns {SafeHtml} */
  const card = (lbl, bCls, bTxt, desc) =>
    html`<div class="status-summary-card"><div class="kv-line"><span class="q-sub">${lbl}</span>${badge(bCls, bTxt)}</div><div class="c-mid" style="font-size:11px">${desc}</div></div>`;
  const curDbMode = getActiveDbMode(), curDbLabel = (DB_MODE_META[curDbMode] || DB_MODE_META.local).label;
  const strip = html`<div class="status-summary-grid">
      ${card("本机电脑助手", STATE.wsOnline ? "b-ok" : "b-warn", STATE.wsOnline ? "已连接" : "未连接", STATE.wsOnline ? (frontierOn ? "实时消息推送在线" : "工作站就绪待机") : "可点下方按钮重启或重连")}
      ${card("云端与异常队列", hs === "red" ? "b-err" : dlq > 0 || hs === "yellow" ? "b-warn" : "b-ok", hs === "red" ? "异常" : dlq > 0 ? `待查 ${dlq}` : "正常", `当前连：${curDbLabel}`)}
      ${card("账本对账", reconOk ? "b-ok" : "b-err", reconOk ? "平账" : "有差", reconOk ? "最近一次对账无差异" : "建议去设置核对账单")}
    </div>
    <div class="fx">${!STATE.wsOnline ? btn("btn-primary btn-xs tap-btn", "重新连接本机助手", html`id="btnModalReconnectWs"`) : ""}
      ${btn("btn-ghost btn-xs tap-btn", "去设置查看云端体检", html`data-jump-health`)}</div>`;
  if (!STATE.wsOnline) { setHtml(el, html`${strip}${subBox(html`<strong class="fs-sm">本机电脑助手未连接</strong><div class="q-sub">启动助手后点右上角「全面检查」可测一遍流程（不会真的发件）。</div>`)}`); return; }
  if (STATE.selfCheckError) { setHtml(el, html`${strip}<div class="guard-note">系统体检调用失败：${STATE.selfCheckError}</div>`); return; }
  if (!sc) { setHtml(el, html`${strip}${subBox(html`<div class="q-sub">${busy ? "正在运行本机与抖店只读体检，请稍候…" : "尚未运行系统体检，点击右上角「全面检查」开始检查。"}</div>`)}`); return; }
  const stMap = new Map([["pass", ["通过", "b-ok"]], ["warn", ["提醒", "b-warn"]], ["fail", ["异常", "b-err"]], ["skip", ["跳过", "b-muted"]]]);
  const LAYERS = { L1: "1. 本地与云端连接状态", L2: "2. 抖店登录态与防风控状态", L3: "3. 抖店地址余量、待发匹配与退单核对", L4: "4. 在线寄件页面与真单填单演练" };
  const grouped = Object.entries(LAYERS).map(([ly, title]) => {
    const list = (sc.items || []).filter((it) => it.layer === ly);
    return list.length ? subBox(html`<strong class="fs-xs c-mid">${title}</strong>${list.map((it) => {
      const [sl = "通过", scCls = "b-ok"] = stMap.get(it.status) || [];
      return html`<div class="row-item sm" style="align-items:flex-start"><div class="f1 min0">
        ${fx6(html`<strong>${it.label}</strong>${badge(scCls, sl)}<span class="q-sub">${Number(it.durationMs || 0)} ms</span>`)}
        <div class="fs-xs" style="margin-top:3px">${it.summary || ""}</div>
        ${it.detail ? html`<div class="q-sub break" style="margin-top:2px">${it.detail}</div>` : ""}
        ${it.hint ? html`<div class="c-brand" style="font-size:11px;margin-top:3px">建议：${it.hint}</div>` : ""}</div></div>`;
    })}`, html`style="gap:6px"`) : "";
  });
  const dr = sc.dryRunReadback, estF = dr && dr.estimatedFreightFen !== null ? `¥${fenToYuan(dr.estimatedFreightFen)}` : "未读到";
  const drBadge = dr ? badge(dr.allGatesGreen && !dr.submitted ? "b-ok" : "b-err", dr.submitted ? "异常：误提交" : dr.allGatesGreen ? "5 锁全绿 · 未提交" : "5 锁未过 · 未提交") : "";
  const drHtml = dr ? subBox(html`<div class="kv-line"><strong>真单「填单不提交」回读证据（单号 ${dr.orderId}）</strong>${drBadge}</div>
    <div class="q-sub">织女 ${dr.weaverNo} · 命中发件址：${dr.selectedAddressText || "未命中"}</div>
    <div class="q-sub">快递：${dr.selectedCarrierText || "未选中"} · 试算运费：${estF}（上限 ¥${fenToYuan(dr.maxFreightFen)}）· 页面已重置：${dr.resetDone ? "是" : "否"}</div>
    ${dr.blockingReasons?.length ? html`<div class="field-error">${dr.blockingReasons.join("；")}</div>` : ""}`) : "";
  const scBadge = badge(sc.status === "green" ? "b-ok" : sc.status === "yellow" ? "b-warn" : "b-err", sc.status === "green" ? "绿灯可发" : sc.status === "yellow" ? "黄灯提醒（不阻断）" : "红灯异常（建议先处理）");
  setHtml(el, html`${strip}${subBox(html`<div class="kv-line"><strong>${sc.mode === "full" ? "全量体检结果" : "开屏快速体检结果"}${sc.fromCache ? "（5 分钟内缓存）" : ""}</strong>${scBadge}</div>
    <div class="q-sub">${sc.summaryText || ""} · 耗时 ${Number(sc.durationMs || 0)} ms · 体检于 ${formatCstDateTime(sc.checkedAt)}${busy ? " · 正在重新体检…" : ""}</div>`)}${drHtml}${grouped}`);
}

export function renderYarnModalBody() {
  const el = byId("yarnModalBody");
  if (!el) return;
  setHtml(el, html`<div class="yarn-grid-modal">${getYarnLib().map((y) => html`<button class="btn ${y.active ? "btn-ghost" : "btn-danger"} btn-sm tap-btn" style="justify-content:space-between;padding:8px 10px" data-toggle-yarn-stock="${y.code}" type="button">
      <span class="fx min0" style="display:inline-flex"><span class="yarn-swatch" style="background:${y.hex}" aria-hidden="true"></span><span class="trunc">${y.name}</span></span>
      ${badge(y.active ? "b-ok" : "b-err", y.active ? "有货" : "断色")}</button>`)}</div>`);
}

export function renderPhonePreviewModalBody() {
  const el = byId("phonePreviewBody"), tb = byId("btnPrevRoleToggle");
  if (tb) tb.textContent = STATE.previewRole === "weaver" ? "切买家视角" : "切织女视角";
  if (el) setHtml(el, html`<div class="phone-frame">${renderPhonePreviewSafeHtml()}</div>`);
}

export function renderWeaverDrawerBody() {
  const titleEl = byId("weaverDrawerTitle"), bodyEl = byId("weaverDrawerBody");
  if (!bodyEl) return;
  const w = (STATE.weavers || []).find((x) => x.userId === STATE.activeDrawerWeaverId);
  if (!w) { setHtml(bodyEl, html`<div class="q-sub">未找到织女信息</div>`); return; }
  if (titleEl) titleEl.textContent = `${w.name || w.weaverNo} · ${w.weaverNo}`;
  const hasPapa = (w.certifiedStyles || []).includes("TZ-PAPA-01"), uid = w.userId;
  /** @type {ReadonlyArray<readonly [string, HtmlInterpolant]>} */
  const rows = [
    ["所在地区", html`<strong>${w.region || "-"}</strong>`], ["接单渠道", html`<strong>${w.pool === "live" ? "可接抖店 + 小程序" : "仅小程序"}</strong>`],
    ["寄件方式", html`<strong>${w.shippingMode === "self_ship_reimb" ? "村镇自寄补贴" : "快递上门取件"}</strong>`],
    ["抖店地址状态", badge(w.doudianAddrSyncState === "synced" ? "b-ok" : "b-warn", plainAddrSyncLabel(w.doudianAddrSyncState))],
    ["信用分 / 完工", html`<strong>${w.creditScore} 分 · ${w.completedCount ?? 0} 件（手头 ${w.inHandCount ?? 0} 件）</strong>`],
  ];
  const addrRow = w.smartAddr ? grpRow(html`<span class="q-sub">收寄件地址</span><span class="fs-sm">${w.smartAddr}</span>`, copyPill(w.smartAddr, "复制地址", "tap-btn"), "col g4", "align-items:flex-start") : "";
  /** @type {ReadonlyArray<readonly [string, string, SafeHtml]>} */
  const actions = [
    ["btn-soft", "信用 +5", html`data-credit-delta="${uid}:${Math.min(130, w.creditScore + 5)}"`],
    ["btn-ghost", "信用 -5", html`data-credit-delta="${uid}:${Math.max(0, w.creditScore - 5)}"`],
    ["btn-soft", w.pool === "live" ? "改为仅小程序" : "开通抖店接单", html`data-switch-pool="${uid}:${w.pool === "live" ? "mp" : "live"}"`],
    [hasPapa ? "btn-ok" : "btn-ghost", hasPapa ? "已认证趴趴款" : "认证趴趴款", html`data-toggle-style="${uid}:TZ-PAPA-01:${hasPapa ? 0 : 1}"`],
    ["btn-primary", "标为地址已同步", html`data-resync-addr="${uid}:synced"`], ["btn-ghost", "删址前检查", html`data-preflight-del="${uid}:${w.weaverNo}"`],
  ];
  setHtml(bodyEl, html`<div class="grouped-list tabular">${rows.map(([k, v]) => grpRow(html`<span class="q-sub">${k}</span>`, v))}${addrRow}</div>
    ${STATE.lastDeletePreflight?.weaverNo === w.weaverNo ? html`<div class="transparent-box">${STATE.lastDeletePreflight.ok ? "检查通过，可删地址" : "暂不能删地址"}：${STATE.lastDeletePreflight.summary}</div>` : ""}
    <div class="fx">${btnSet(actions, "btn-xs tap-btn")}</div>`);
}

export function renderSpotlightBody() {
  const el = byId("spotlightBody");
  if (!el) return;
  const q = String(STATE.spotlightQuery || "").trim(), ql = q.toLowerCase();
  /** @type {SafeHtml[]} */
  const rows = [];
  const c = STATE.spotlightLookupCard;
  if (c) {
    const cBadge = badge(c.found ? "b-ok" : "b-muted", c.found ? (c.packageStatus || "已找到") : "未找到");
    const cProof = c.safeProofText ? html`<button class="copy-pill tap-btn" style="align-self:flex-start" data-copy-inline="${c.safeProofText}" type="button">复制给买家的进度回复</button>` : "";
    const cHold = c.found && isPackageEligibleForManualHold(c)
      ? btn("btn-warn btn-xs tap-btn", "暂挂防自动发件", html`data-hold-pkg="${c.packageId || ""}"`)
      : c.found && c.packageStatus === "manual_hold"
        ? html`${btn("btn-primary btn-xs tap-btn", "解除暂挂", html`data-release-hold-pkg="${c.packageId || ""}"`)}${btn("btn-soft btn-xs tap-btn", "改派其他人", html`data-reassign-hold-pkg="${c.packageId || ""}"`)}`
        : "";
    rows.push(html`<div class="sub-panel" style="margin:6px"><div class="kv-line"><strong>订单查询：${c.externalOrderId || q}</strong>${cBadge}</div>
      ${c.found ? html`<div class="q-sub">手艺人：${[c.weaverRegion, c.weaverNo].filter(Boolean).join(" · ") || "待派单"}</div><div class="fx g6">${cProof}${cHold}</div>` : ""}</div>`);
  }
  /** @param {SafeHtml} attr @param {HtmlInterpolant} title @param {HtmlInterpolant} sub @param {HtmlInterpolant} right @returns {SafeHtml} */
  const sRow = (attr, title, sub, right) => html`<button class="spotlight-row" ${attr} type="button"><span>${title}<div class="q-sub">${sub}</div></span>${right}</button>`;
  if (q.length >= 6 && /^[a-z0-9_-]+$/i.test(q)) rows.push(sRow(html`data-spot-lookup="${q}"`, html`<strong>按订单号查云端进度：${q}</strong>`, "回车即可直接查实时钩织与物流状态", badge("b-brand", "查询")));
  for (const t of (STATE.tasks || []).filter((x) => !ql || `${x.title} ${x.sub} ${x.id}`.toLowerCase().includes(ql)).slice(0, 4)) {
    rows.push(sRow(html`data-spot-task="${t.id}"`, html`<strong>${t.title}</strong>`, t.sub || "", badge("b-warn", "待处理")));
  }
  for (const w of (STATE.weavers || []).filter((x) => !ql || `${x.name} ${x.weaverNo} ${x.region}`.toLowerCase().includes(ql)).slice(0, 4)) {
    rows.push(sRow(html`data-spot-weaver="${w.userId}"`, html`<strong>${w.name || w.weaverNo}</strong> <span class="q-sub">${w.weaverNo} · ${w.region || ""}</span>`, "", badge("b-muted", "织女")));
  }
  const shortcuts = [
    ["inbox", "", "待处理", "看系统状态和处理异常卡片"], ["product", "", "产品管理", "新建商品、改价格图解与毛线断色"],
    ["settings", "auto", "设置 · 自动规则", "开关自动发件、退单撤回和桌面提醒"], ["settings", "weaver", "设置 · 织女与袋码", "花名册、接单开关和袋码补印"],
    ["settings", "money", "设置 · 财务与打款", "毛线发货表、半月工资与退款"], ["settings", "device", "设置 · 电脑助手", "本机连接状态和 30 天免登录授权"],
    ["csv", "", "手动导入抖店表格", "爆单或离线时的手动兜底导表"],
  ].filter(([, , l, d]) => !ql || `${l} ${d}`.toLowerCase().includes(ql));
  for (const [tab, sec, l, d] of shortcuts.slice(0, 5)) rows.push(sRow(html`data-spot-nav="${tab}:${sec}"`, html`<strong>${l}</strong>`, d, html`<span class="q-sub">前往 ▸</span>`));
  setHtml(el, rows.length ? html`${rows}` : emptyRow("没有找到匹配项，可输入完整抖店订单号按回车查询", "18px"));
}

/** @param {string} text @param {number} [sizePx] @returns {SafeHtml} */
function renderSafeQrSvg(text, sizePx = 220) {
  const raw = renderQrSvg(text, sizePx);
  const m = /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="(\d+)" height="(\d+)" viewBox="0 0 (\d+) (\d+)"[^>]*><rect [^>]*\/><path fill="#111" d="([M0-9,hvz-]+)"\/><\/svg>$/.exec(raw);
  if (!m) {
    const msgMatch = /^<div class="q-sub">([^<]+)<\/div>$/.exec(raw);
    return html`<div class="q-sub">${msgMatch ? msgMatch[1] : "二维码生成失败"}</div>`;
  }
  const clean = String(text ?? "").trim();
  return html`<svg xmlns="http://www.w3.org/2000/svg" width="${m[1]}" height="${m[2]}" viewBox="0 0 ${m[3]} ${m[4]}" shape-rendering="crispEdges" role="img" aria-label="袋码二维码 ${clean}" style="display:block;border-radius:8px;background:#fff"><rect width="${m[3]}" height="${m[4]}" fill="#fff"/><path fill="#111" d="${m[5]}"/></svg>`;
}

export function renderBagStickerQrModalBody() {
  const titleEl = byId("bagQrTitle"), bodyEl = byId("bagStickerQrBody");
  if (!bodyEl) return;
  const data = STATE.bagStickerModal;
  if (!data) {
    setHtml(bodyEl, html`<div class="q-sub">请先选择一位织女查看未用袋码。</div>`);
    return;
  }
  const items = Array.isArray(data.items) ? data.items : [];
  if (titleEl) titleEl.textContent = `${data.weaverNo || data.weaverId || "织女"} 未用袋码（余 ${Number(data.unusedCount || 0)} 枚）`;
  if (!items.length) {
    setHtml(bodyEl, html`<div class="sub-panel"><div class="q-sub">这位织女当前没有未使用的专属袋码，请先点「生成并下载袋码表」。</div></div>`);
    return;
  }
  const firstItem = items[0];
  if (!firstItem) return;
  const selectedCode = data.selectedCode && items.some((x) => x.code === data.selectedCode) ? data.selectedCode : firstItem.code;
  data.selectedCode = selectedCode;
  const listHtml = items.map((it) => {
    const active = it.code === selectedCode;
    return html`<button class="row-item sm tap-btn" data-pick-bag-qr="${it.code}" type="button" style="width:100%;text-align:left;cursor:pointer;${active ? "border-color:var(--brand);background:var(--brand-soft)" : ""}">
      <span class="mono-code fs-xs"><strong>${it.code}</strong></span>
      <span class="q-sub fs-xs">${it.batchId || ""}${active ? " · 当前显示" : ""}</span>
    </button>`;
  });
  setHtml(bodyEl, html`
    <div class="sub-panel col g8" style="align-items:center;padding:14px">
      ${renderSafeQrSvg(selectedCode, 220)}
      <div class="mono-code fs-md"><strong>${selectedCode}</strong></div>
      <div class="fx g6">${copyPill(selectedCode, "复制当前袋码")}<span class="q-sub fs-xs">织女小程序直接扫此码即可完成封袋</span></div>
    </div>
    <div class="q-sub fs-xs">点击下方任意未用袋码可切换二维码（共显示前 ${items.length} / ${Number(data.unusedCount || items.length)} 枚）：</div>
    <div class="col g4" style="max-height:220px;overflow-y:auto">${listHtml}</div>`);
}

/** @param {{ packageId: string; aftersaleCase: { externalOrderIds?: string[]; pendingAftersaleOrderIds?: string[]; skuSummary?: string; aftersaleNote?: string } | null }} opts */
export function renderPartialRefundChildPicker({ packageId, aftersaleCase }) {
  const detailsEl = byId("cfmDetails");
  if (!detailsEl) return;
  const extIds = Array.isArray(aftersaleCase?.externalOrderIds) ? aftersaleCase.externalOrderIds.filter(Boolean) : [];
  const pendingIds = Array.isArray(aftersaleCase?.pendingAftersaleOrderIds) ? aftersaleCase.pendingAftersaleOrderIds.filter(Boolean) : [];
  const note = String(aftersaleCase?.aftersaleNote || "");
  const isAmbiguous = note.includes("多SKU合成子单") || pendingIds.length === 0 || pendingIds.length >= extIds.length;
  const prechecked = new Set(isAmbiguous ? [] : pendingIds);
  setHtml(detailsEl, html`
    ${subBox(html`
      <div class="kv-line"><span class="q-sub">包裹编号</span><strong class="mono-code fs-xs">${packageId}</strong></div>
      ${aftersaleCase?.skuSummary ? html`<div class="kv-line"><span class="q-sub">合包商品</span><strong class="fs-xs">${aftersaleCase.skuSummary}</strong></div>` : ""}
      ${note ? html`<div class="q-sub fs-xs">${note}</div>` : ""}
    `)}
    <div class="sec-lbl"><span>勾选要确认退单的子订单号（共 ${extIds.length} 笔）</span></div>
    <div class="col g6">${extIds.map((extId) => {
      const checked = prechecked.has(extId);
      const isPendingHint = !isAmbiguous && prechecked.has(extId);
      return html`<label class="row-item sm fx g8" style="cursor:pointer;justify-content:space-between">
        <span class="fx g8 min0">
          <input type="checkbox" data-as-child-order="${extId}" value="${extId}"${checked ? html` checked` : ""} />
          <span class="mono-code fs-xs trunc">${extId}</span>
        </span>
        ${badge(isPendingHint ? "b-warn" : "b-muted", isPendingHint ? "待审退单" : "可选子单")}
      </label>`;
    })}</div>
    <div class="q-sub fs-xs">仅拆分并退回勾选的子订单；未勾选的健康兄弟子单将保留并自动解除售后冻结。</div>`);
}

export function syncPartialRefundConfirmButton() {
  const okBtn = byId("btnCfmOk");
  if (!okBtn || typeof document === "undefined") return;
  const checkedCount = document.querySelectorAll("#cfmDetails input[data-as-child-order]:checked").length;
  okBtn.disabled = checkedCount === 0;
  okBtn.textContent = checkedCount > 0 ? `确认拆单退单（已选 ${checkedCount} 笔）` : "请先勾选要退单的子订单";
}
