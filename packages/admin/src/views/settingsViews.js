import {
  DEVICE_TYPE_LABELS, STATE, computeDualEnvState, fenToInputYuan, fenToYuan, formatCstDateTime,
  getActiveDbMode, isAdminAuthed, isLoopbackOriginPage,
} from "../f3b3Core.js";
import { html } from "../safeHtml.js";
import {
  badge, btn, btnSet, cardBox, carrierOptionsWithCurrent, emptyRow, fldGrid, fldIn, foldBox, fx6,
  getSettingsDefaults, getTaxMetrics, getWsScheduleDefaults, grpRow, isPackageEligibleForManualHold,
  labeledInput, optList, pillBar, plainAddrSyncLabel, renderUnauthedCard, ri, selBox, subBox, swBtn,
} from "./viewHelpers.js";

/** @typedef {import("../safeHtml.d.ts").SafeHtml} SafeHtml */
/** @typedef {import("../safeHtml.d.ts").HtmlInterpolant} HtmlInterpolant */
/** @typedef {ReturnType<typeof getSettingsDefaults>} SettingsDefaults */

let selectedCsvShopId = "D1";
/** @returns {"D1" | "D2"} */
export const getSelectedCsvShopId = () => (selectedCsvShopId === "D2" ? "D2" : "D1");
/** @param {unknown} raw */
export function setSelectedCsvShopId(raw) {
  selectedCsvShopId = String(raw || "").trim().toUpperCase() === "D2" ? "D2" : "D1";
}

/** @param {SettingsDefaults} cfg @returns {SafeHtml} */
function renderSettingsAutoSection(cfg) {
  const wsCfg = /** @type {import("../adminTypes.d.ts").WorkstationConfig} */ (STATE.wsSnapshot?.config || {});
  const dis = !STATE.wsOnline;
  const wsSched = getWsScheduleDefaults(wsCfg);
  const cloudWh = cfg.alertWebhook || null;
  /** @type {ReadonlyArray<readonly [string, string, "autopilotEnabled" | "enableAutoStockCruise" | "autoCancelUnpickedRefunds" | "autoSkipBadAddress" | "autoResumeAfterVerify" | "autoReconcileDaily" | "desktopNotifyEnabled" | "alertWebhookEnabled"]>} */
  const switches = [
    ["autoShip", "到点自动预约快递", "autopilotEnabled"],
    ["autoStockCruise", "自动巡航校准抖店可售库存", "enableAutoStockCruise"],
    ["autoCancel", "没揽收就退的，自动取消快递", "autoCancelUnpickedRefunds"],
    ["autoSkipAddr", "有人地址不对时，先发其他人", "autoSkipBadAddress"], ["autoResume", "填完地址或过完验证，自动接着发", "autoResumeAfterVerify"],
    ["autoRecon", "每天自动核对运单和运费", "autoReconcileDaily"], ["deskNotify", "出问题时在电脑弹窗提醒", "desktopNotifyEnabled"],
    ["alertWebhook", "出问题或发件完成时推送手机提醒", "alertWebhookEnabled"],
  ];
  const webhookPh = wsCfg.hasAlertWebhook ? `已配置（${wsCfg.alertWebhookMasked || "已脱敏"}），留空不改` : "https://open.feishu.cn/open-apis/bot/v2/hook/...";
  const cloudWhSrc = cloudWh?.source === "env" ? "env" : cloudWh?.source === "db" ? "db" : "none";
  const cloudWhBadge = cloudWhSrc === "env"
    ? badge(cloudWh?.enabled === false ? "b-warn" : "b-ok", cloudWh?.enabled === false ? "云端已关闭（env）" : "云端已启用（env）")
    : cloudWhSrc === "db" && cloudWh?.hasUrl
      ? badge(cloudWh.enabled ? "b-ok" : "b-warn", cloudWh.enabled ? "云端已同步（db）" : "云端已关闭（db）")
      : badge("b-muted", "云端未配置（none）");
  const cloudWhDesc = cloudWh?.hasUrl && cloudWh?.maskedUrl ? ` · ${cloudWh.maskedUrl}` : "";
  const localWhBadge = wsCfg.hasAlertWebhook
    ? badge(wsCfg.alertWebhookEnabled !== false ? "b-ok" : "b-warn", wsCfg.alertWebhookEnabled !== false ? "本机已开启" : "本机已关闭")
    : badge("b-muted", "本机未配置");
  const canClearWh = Boolean(wsCfg.hasAlertWebhook || (cloudWhSrc === "db" && cloudWh?.hasUrl));
  const whDis = !(STATE.wsOnline || isAdminAuthed());
  const wsDisAttr = dis ? html` disabled` : null;
  const disFlag = dis ? html` disabled` : "";
  const whDisFlag = whDis ? html` disabled` : "";
  return html`<div class="col g16">
    <div class="fx-b"><h2 class="type-title">自动规则</h2><button class="btn btn-primary btn-sm tap-btn" id="btnSaveAllCfg" type="button">保存</button></div>
    <div class="grouped-list">
      ${grpRow(html`<label for="selCfgShipPolicy">每天自动发件时间</label>`, selBox("selCfgShipPolicy", [
        ["dual", `${wsSched.morningDispatchTimeCst} 和 ${wsSched.dispatchTimeCst}`],
        ["single", `仅 ${wsSched.dispatchTimeCst}`],
        ["manual", "关闭自动发件"],
      ], String(cfg.doudian.shipPolicy), html`data-policy-select`))}
      ${grpRow(html`<span class="grouped-row-label">防刚买就退</span>`, html`<div class="fx g6"><span class="q-sub">现货等</span>
        ${pillBar([[0, "0分"], [15, "15分"], [30, "30分"], [60, "60分"]], Number(cfg.doudian.spotCoolMin), "data-spot-cool", "filter-pill sm tap-btn")}
        <span class="q-sub" style="margin-left:4px">预售等</span>
        ${pillBar([[0, "0分"], [60, "1小时"], [120, "2小时"], [180, "3小时"]], Number(cfg.doudian.presaleCoolMin), "data-cool", "filter-pill sm tap-btn")}</div>`)}
      ${grpRow(html`<label for="cfgRetAddr">退货收件地址</label>`, html`<input id="cfgRetAddr" class="grouped-input w100" value="${cfg.warehouse.returnAddr}" placeholder="浙江省杭州市余杭区…" />`, "col", "align-items:stretch")}
    </div>
    ${cardBox(html`<div class="fx-b"><div><strong class="fs-md">本机快递规则与自动钟点</strong><div class="q-sub">修改后即时生效于自动发件、运费护栏与每日对账${dis ? "（连接本机助手后可编辑）" : ""}</div></div>
      ${btn("btn-primary btn-sm tap-btn", "保存快递与钟点", html`id="btnSaveWsAutoCfg"${disFlag}`)}</div>
      <div class="price-grid-3">
        <label class="fld"><span class="q-sub">主选快递（primaryCarrier）</span><select id="cfgWsPrimaryCarrier" class="grouped-select"${disFlag}>${optList(carrierOptionsWithCurrent(wsSched.primaryCarrier), wsSched.primaryCarrier)}</select></label>
        <label class="fld"><span class="q-sub">兜底快递（fallbackCarrier）</span><select id="cfgWsFallbackCarrier" class="grouped-select"${disFlag}>${optList(carrierOptionsWithCurrent(wsSched.fallbackCarrier), wsSched.fallbackCarrier)}</select></label>
        <label class="fld"><span class="q-sub">单包运费上限（元 · ${wsSched.maxFreightFen} 分）</span><input id="cfgWsMaxFreightYuan" class="grouped-input tabular" value="${fenToInputYuan(wsSched.maxFreightFen)}" type="number" step="0.5" min="0.5" max="200"${disFlag} /></label>
        <label class="fld"><span class="q-sub">每日自动对账时间（CST）</span><input id="cfgWsReconcileTime" class="grouped-input tabular" value="${wsSched.reconcileTimeCst}" placeholder="09:30"${disFlag} /></label>
        <label class="fld"><span class="q-sub">上午发件钟点（CST）</span><input id="cfgWsMorningDispatchTime" class="grouped-input tabular" value="${wsSched.morningDispatchTimeCst}" placeholder="10:30"${disFlag} /></label>
        <label class="fld"><span class="q-sub">下午发件钟点（CST）</span><input id="cfgWsDispatchTime" class="grouped-input tabular" value="${wsSched.dispatchTimeCst}" placeholder="15:30"${disFlag} /></label>
      </div>`, "p16 col g12", html`id="wsAutoScheduleCard"`)}
    <div class="col"><div class="sec-subheading">自动帮我做这些</div>
    <div class="grouped-list">${switches.map(([id, lbl, key]) => {
      const swDisabled = key === "alertWebhookEnabled" ? whDis : dis;
      const checked = key === "alertWebhookEnabled" && !STATE.wsOnline && cloudWhSrc === "db"
        ? cloudWh?.enabled !== false
        : wsCfg[key] !== false;
      return grpRow(html`<div class="min0"><span id="swLbl_${id}" class="grouped-row-label">${lbl}</span></div>`,
        swBtn(checked, html`aria-labelledby="swLbl_${id}" data-ws-bool="${key}"${swDisabled ? html` disabled` : ""}`));
    })}
      ${grpRow(html`<label for="inpWsAlertWebhook" class="grouped-row-label">手机提醒机器人地址（飞书 / 企微 / 钉钉 / Bark）</label>`,
        html`<div class="fx g6 w100"><input id="inpWsAlertWebhook" class="grouped-input w100" type="url" value="" placeholder="${webhookPh}"${whDisFlag} />
          ${btn("btn-primary btn-sm tap-btn shrink0", "保存推送", html`id="btnSaveAlertWebhook"${whDisFlag}`)}
          ${btn("btn-ghost btn-sm tap-btn shrink0", "发测试提醒", html`id="btnTestAlertWebhook"${wsDisAttr || ""}`)}
          ${canClearWh ? btn("btn-ghost btn-sm tap-btn shrink0", "清空", html`id="btnClearAlertWebhook"${whDisFlag}`) : ""}</div>
          <div id="cloudAlertWebhookStatus" class="fx g6 fs-xs q-sub" style="margin-top:4px">${localWhBadge}${cloudWhBadge}<span>云端看门狗同步状态（${cloudWhSrc}）${cloudWhDesc}</span></div>`,
        "col", "align-items:stretch")}</div></div>
    ${foldBox("排单时间、发件档位与毛线换算（平时不用改）", html`<div class="fx-b"><span class="q-sub">自动发件档位</span>${fx6(pillBar([["assist", "只填单"], ["confirm", "确认后发"], ["full", "全自动"]], STATE.mode, "data-mode"))}</div>
      <div class="price-grid-3">${fldGrid([
        ["cfgDispStart", "每天派单开始", String(cfg.dispatch.dispatchStart)], ["cfgDispEnd", "每天派单结束", String(cfg.dispatch.dispatchEnd)],
        ["cfgRevSla", "审照几小时超时转运营", Number(cfg.dispatch.reviewSlaHours), html`type="number" min="1" max="24"`],
        ["cfgHorMini", "小程序最多排队（天）", Number(cfg.dispatch.miniappHorizonDays), html`type="number" min="1" max="14"`],
        ["cfgHorDy", "抖店预售最多排队（天）", Number(cfg.dispatch.douyinHorizonDays), html`type="number" min="1" max="14"`],
        ["cfgCancelFree", "免责退单时间（小时）", Number(cfg.dispatch.cancelFreeHours), html`type="number" min="1" max="72"`],
        ["cfgStallPing", "开工超几小时提醒", Number(cfg.dispatch.stallPingHours), html`type="number" min="6" max="96"`],
        ["cfgStallReclaim", "再超几小时收回改派", Number(cfg.dispatch.stallReclaimHours), html`type="number" min="1" max="48"`],
        ["cfgClearDays", "余货超几天提醒", Number(cfg.dispatch.stockClearDays), html`type="number" min="1" max="90"`],
        ["cfgSkeinVal", "每团毛线折算（元）", fenToInputYuan(cfg.yarn.skeinRedeemUnitFen), html`type="number" step="0.1"`],
        ["cfgMinSkein", "满几团免费包邮", Number(cfg.yarn.minShipSkeins), html`type="number" min="1" max="100"`],
        ["cfgYarnIn", "省内毛线运费（元）", fenToInputYuan(cfg.yarn.shippingFeeInProvFen), html`type="number" step="0.5"`],
        ["cfgYarnOut", "跨省毛线运费（元）", fenToInputYuan(cfg.yarn.shippingFeeCrossProvFen), html`type="number" step="0.5"`],
        ["cfgRetAdv", "退货到站先付比例（%）", Math.round((Number(cfg.settlementPolicy.douyinReturnAdvanceBp) || 5000) / 100), html`type="number" min="1" max="100"`],
      ])}</div>`)}
  </div>`;
}

/** @param {SettingsDefaults} cfg @returns {SafeHtml} */
function renderSettingsWeaverSection(cfg) {
  const weavers = STATE.weavers || [], q = STATE.peopleSearch.trim().toLowerCase();
  const filtered = weavers.filter((w) => {
    if (STATE.peoplePoolFilter === "cold_evicted" ? w.doudianAddrSyncState !== "cold_evicted" : (STATE.peoplePoolFilter !== "all" && w.pool !== STATE.peoplePoolFilter)) return false;
    return !q || `${w.weaverNo} ${w.name} ${w.region} ${w.doudianAddressAlias} ${w.smartAddr}`.toLowerCase().includes(q);
  });
  const ps = Math.max(1, Number(STATE.peoplePageSize || 25)), totalPages = Math.max(1, Math.ceil(filtered.length / ps));
  const page = (STATE.peoplePage = Math.min(Math.max(1, STATE.peoplePage || 1), totalPages));
  const pageItems = filtered.slice((page - 1) * ps, page * ps);
  const bs = cfg.bagStickers || { bagStockTotal: 0, lowStockThreshold: 10, weavers: [], lowStockQueue: [] };
  const bagW = Array.isArray(bs.weavers) ? bs.weavers : [], lowQ = Array.isArray(bs.lowStockQueue) ? bs.lowStockQueue : [];
  if (!STATE.bagBindWeaver && bagW[0]) STATE.bagBindWeaver = bagW[0].weaverId;
  const pendLow = lowQ.filter((x) => x.status === "pending"), visLow = STATE.showAllLowBagQueue ? lowQ : (pendLow.length ? pendLow : lowQ.slice(0, 15));
  const rec = STATE.recruitState || { passPercentile: 30, regionGates: [], waitingByRegion: {} }, revs = STATE.reviewers || [];
  const bagOpts = bagW.length
    ? optList(bagW.map((w) => [w.weaverId, `${w.weaverNo || ""} · ${w.realName || ""}（余 ${w.unusedCount ?? 0} 枚）`]), STATE.bagBindWeaver)
    : html`<option value="">暂无织女数据</option>`;
  const pager = totalPages > 1 ? html`<div class="fx-b"><span class="q-sub tabular">第 ${page} / ${totalPages} 页 · 共 ${filtered.length} 人</span>${fx6(btnSet([
    ["btn-ghost", "上一页", html`data-people-page="${page - 1}"${page <= 1 ? html` disabled` : ""}`],
    ["btn-ghost", "下一页", html`data-people-page="${page + 1}"${page >= totalPages ? html` disabled` : ""}`],
  ]))}</div>` : "";
  return html`<div class="col g16">
    <div class="fx-b g10"><h2 class="type-title">织女与袋码</h2>
      <div class="fx inline-fld-row">${selBox("selPeoplePool", [["all", `全部织女（${weavers.length}）`], ["live", "可接抖店"], ["mp", "仅小程序"], ["cold_evicted", "很久没接单"]], STATE.peoplePoolFilter, html`aria-label="按接单渠道筛选"`)}
        ${labeledInput("inpPeopleSearch", "搜索织女", html`<input id="inpPeopleSearch" class="grouped-input" value="${STATE.peopleSearch}" placeholder="搜姓名或编号…" style="width:160px" />`)}</div></div>
    <div class="grouped-list">${pageItems.length ? pageItems.map((w) => grpRow(
      html`<button type="button" data-open-weaver-drawer="${w.userId}" class="fx g10 f1 min0 link-row-btn"><strong class="fs-md" style="color:var(--ink)">${w.name || w.weaverNo}</strong>
        <span class="q-sub">${w.doudianAddrSyncState === "synced" ? (w.pool === "live" ? "可接抖店" : "仅小程序") : plainAddrSyncLabel(w.doudianAddrSyncState)}</span>
        <span class="q-sub tabular">信用 ${w.creditScore}</span></button>`,
      html`<div class="fx g10 shrink0">${swBtn(w.acceptingOrders, html`aria-label="${w.name || w.weaverNo} 接单开关" data-toggle-taking="${w.userId}:${w.acceptingOrders ? 0 : 1}"`)}
        ${btn("btn-ghost btn-xs tap-btn", "详情", html`data-open-weaver-drawer="${w.userId}"`)}</div>`,
    )) : emptyRow("没有找到匹配的织女")}</div>${pager}
    ${cardBox(html`<div class="fx-b"><div><strong class="fs-md">包装袋二维码补印</strong><div class="q-sub">总余量 ${bs.bagStockTotal || 0} 枚 · 剩余不足 ${bs.lowStockThreshold || 10} 枚的织女会自动进入提醒</div></div>
        ${badge(`${pendLow.length ? "b-warn" : "b-ok"} tabular`, pendLow.length ? `${pendLow.length} 人待补寄` : "余量充足")}</div>
      <div class="fx"><select id="selBagWeaver" class="grouped-select f1" aria-label="选择织女" style="min-width:180px">${bagOpts}</select>
        ${selBox("selBagQty", [[20, "20 枚"], [50, "50 枚"], [100, "100 枚"]], STATE.bagBindQty, html`aria-label="生成数量"`)}
        <button class="btn btn-soft btn-sm tap-btn" id="btnViewUnusedBagStickers"${bagW.length ? "" : html` disabled`} type="button">查看未用袋码 / 二维码</button>
        <button class="btn btn-primary btn-sm tap-btn" id="btnGenBagStickers"${bagW.length ? "" : html` disabled`} type="button">生成并下载袋码表</button></div>
      <div id="bagLowStockList" class="col g6">${visLow.length ? visLow.map((x) => {
        const wid = x.weaverId, right = x.status === "pending"
          ? fx6(btnSet([["btn-soft", "单独补寄", html`data-bag-replenish="${wid}:solo"`], ["btn-ghost", "随毛线补寄", html`data-bag-replenish="${wid}:yarn"`]])) : badge("b-ok", "已登记");
        return ri(html`<div><strong>${x.weaverNo || ""} · ${x.realName || ""}</strong> ${badge(x.status === "sent" ? "b-ok" : "b-warn", x.status === "sent" ? "已安排补寄" : `余 ${x.remainingCount ?? 0} 枚`)}</div>`, right);
      }) : html`<div class="q-sub">当前没有缺袋码的织女。</div>`}</div>
      ${lowQ.length > 15 ? btn("btn-ghost btn-xs", STATE.showAllLowBagQueue ? "只看前 15 条" : `查看全部 ${lowQ.length} 条记录`, html`id="btnToggleLowBagQueue" style="align-self:flex-start"`) : ""}`)}
    ${foldBox(`招募门槛与专职审照员（${revs.length} 人）`, html`
      <div class="fx-b"><span class="grouped-row-label">新人笔试放行比例</span>${fx6(pillBar([[20, "前 20%"], [30, "前 30%"], [50, "前 50%"]], rec.passPercentile, "data-pass-pct"))}</div>
      <div class="grouped-list">${(rec.regionGates || []).map((g) => {
        const wc = (rec.waitingByRegion?.[g.key] || []).length, gk = g.key;
        return grpRow(html`<div><span class="grouped-row-label">${g.name || g.key}</span><span class="grouped-row-desc">${g.open ? "正在开放报名" : "已暂停新报名"}${wc ? ` · 等候 ${wc} 人` : ""}</span></div>`,
          fx6(html`${wc > 0 ? btn("btn-soft btn-xs", "放行 1 人", html`data-release-wait="${gk}"`) : ""}${swBtn(g.open, html`aria-label="${g.name || g.key} 报名开关" data-toggle-region="${gk}"`)}`));
      })}</div>
      <div class="fx-b"><strong class="fs-sm">专职审照员账号</strong>${btn("btn-soft btn-xs", "+ 新增审照员", html`data-open-reviewer="new"`)}</div>
      <div class="col g6">${revs.length ? revs.map((r) => ri(
        html`<div><strong>${r.displayName}</strong> <span class="q-sub">${r.username}</span> ${badge(r.status === "active" ? "b-ok" : "b-muted", r.status === "active" ? "启用" : "停用")}</div>`,
        fx6(btnSet([["btn-ghost", "编辑", html`data-open-reviewer="${r._id}"`], ["btn-soft", r.status === "active" ? "停用" : "恢复", html`data-toggle-rev="${r._id}"`]])),
      )) : html`<div class="q-sub">暂无专职审照员，当前全部由运营审核。</div>`}</div>`, html`class="apple-card p14" id="foldWeaverRecruit"${STATE.showWeaverRecruitFold ? html` open` : ""}`)}
  </div>`;
}

/** @param {SettingsDefaults} cfg @returns {SafeHtml} */
function renderSettingsMoneySection(cfg) {
  const ov = STATE.overview, allBatches = [...(ov?.openSettlementBatches || []), ...(ov?.settledBatches || [])];
  const returns = ov?.returnStationItems || [], claims = ov?.pendingCourierClaims || [], refunds = ov?.pendingRefunds || [];
  const recon = ov?.latestReconcileStatus, reconMis = Number(recon?.mismatchCount ?? (Array.isArray(recon?.mismatches) ? recon.mismatches.length : 0));
  const reconOk = !recon || (recon.ok === true && reconMis === 0), tax = getTaxMetrics();
  /** @param {string} lbl @param {string} val @param {string} [cls] @returns {SafeHtml} */
  const kpi = (lbl, val, cls = "") => cardBox(html`<div class="q-sub">${lbl}</div><div class="kpi-val ${cls}">${val}</div>`, "p16");
  return html`<div class="col g16"><h2 class="type-title">账单与报表</h2>
    <div class="kpi-grid-4 tabular">
      ${kpi("本月收入", `¥${tax.salesYuan.toLocaleString("zh-CN", { maximumFractionDigits: 0 })}`)}
      ${kpi("免税额度剩余", `¥${Math.max(0, tax.limitYuan - tax.salesYuan).toLocaleString("zh-CN", { maximumFractionDigits: 0 })}`)}
      ${kpi("对账结果", reconOk ? "平账" : `有差 (${reconMis || 1})`, reconOk ? "c-ok" : "c-err")}
      ${kpi("退回余货", `${STATE.analytics?.excessStock?.totalQty ?? returns.length} 件`)}
    </div>
    <div class="grouped-list tabular">
      ${grpRow(html`<div><span class="grouped-row-label">每周毛线配线表</span><span class="grouped-row-desc">满 ${Number(cfg.yarn.minShipSkeins)} 团自动汇总给供应商发货</span></div>`,
        fx6(html`<input id="yarnWeekKey" class="grouped-input" value="${STATE.yarnWeekKey}" style="width:104px" aria-label="周次" />
          ${btnSet([["btn-card", "下载配线表", html`id="btnExportYarnCsv"`], ["btn-ghost", "重下", html`id="btnRedownloadYarnCsv"`]], "btn-sm tap-btn")}`))}
      ${grpRow(html`<div><span class="grouped-row-label">每半月织女工资打款表</span><span class="grouped-row-desc">导出网银代发清单，汇完款再点核销入账</span></div>`,
        html`<button class="btn btn-primary btn-sm tap-btn" id="btnExportBankPayout" type="button">生成打款表</button>`)}
    </div>
    ${allBatches.length ? cardBox(allBatches.map((b) => {
      const bid = b._id || "", isOpen = b.status === "exported" || b.status === "confirming";
      const stB = badge(isOpen ? "b-warn" : b.status === "voided" ? "b-muted" : "b-ok", isOpen ? "待核销" : b.status === "voided" ? "已作废" : "已打款");
      const openBtns = isOpen ? btnSet([["btn-primary", "核销 / 退票", html`data-open-settle="${bid}"`], ["btn-danger", "作废", html`data-void-batch="${bid}"`]]) : "";
      return ri(html`<div><strong>${bid}</strong> · ¥${fenToYuan(b.totalAmountFen || 0)}（${b.payeeCount || 0} 人） ${stB}</div>`, fx6(html`${btn("btn-ghost btn-xs", "重下表格", html`data-redownload-batch="${bid}"`)}${openBtns}`));
    }), "p16 col tabular") : ""}
    ${(returns.length || claims.length || refunds.length) ? cardBox(html`<strong class="fs-md">退货重售补尾款、理赔与退款单</strong>
      ${returns.map((r) => {
        const rid = r._id;
        return ri(html`<div><strong>退货待重售 ${rid}</strong><div class="q-sub">待补织女尾款 ¥${fenToYuan(r.returnBalanceFen || 0)}</div></div>`,
          html`<div class="fx g6 inline-fld-row">${labeledInput(`inpResale_${rid}`, "重售新订单号", html`<input id="inpResale_${rid}" class="grouped-input" placeholder="重售新订单号" style="width:150px" />`)}${btn("btn-primary btn-xs", "补发尾款", html`data-resale-settle="${rid}"`)}</div>`);
      })}
      ${claims.map((c) => {
        const cid = c._id;
        return ri(html`<div><strong>快递理赔 ${cid}</strong><div class="q-sub">包裹 ${c.packageId || ""}</div></div>`,
          html`<div class="fx g6 inline-fld-row">${labeledInput(`inpClaim_${cid}`, "赔付（元）", html`<input id="inpClaim_${cid}" class="grouped-input" type="number" step="1" placeholder="赔付元" style="width:82px" />`)}
            ${labeledInput(`inpClaimRef_${cid}`, "理赔单号", html`<input id="inpClaimRef_${cid}" class="grouped-input" placeholder="理赔单号" style="width:120px" />`)}
            ${btnSet([["btn-ok", "登记到账", html`data-claim-recover="${cid}"`], ["btn-ghost", "记坏账", html`data-claim-bad="${cid}"`]])}</div>`);
      })}
      ${refunds.map((rf) => ri(html`<div><strong>小程序退款 ${rf._id}</strong> · ¥${fenToYuan(rf.amountFen || 0)}<div class="q-sub">${rf.reason || ""}</div></div>`,
        fx6(btnSet([["btn-primary", "同意退款", html`data-rf-op="approve:${rf._id}"`], ["btn-danger", "驳回", html`data-rf-op="reject:${rf._id}"`]]))))}`, "p16 col g12 tabular") : ""}
  </div>`;
}

/** @returns {SafeHtml} */
function renderShopProfilesCard() {
  const dual = computeDualEnvState();
  const dbMode = getActiveDbMode();
  const snap = STATE.wsSnapshot;
  const profiles = snap?.shopProfiles || {};
  const d1Prof = profiles.D1 || null;
  const fleverProf = profiles.FLEVER || null;
  const activeSlot = String(snap?.activeShopProfile?.logicalShopId || snap?.config?.doudianShopId || "D1").trim().toUpperCase();
  const isProdMode = dbMode === "prod" || dual.runtimeMode === "prod";
  const isTestShop = !isProdMode && dual.runtimeMode === "test_shop";
  const modeBadge = isProdMode
    ? badge("b-ok", "线上正式 · 主店 D1")
    : isTestShop
      ? badge("b-brand", `备店实测 · ${activeSlot || "FLEVER"}`)
      : badge("b-warn", "本地仿真 · 抖店禁写");
  const wsOff = !STATE.wsOnline;
  const wsDis = wsOff ? html` disabled` : "";
  const switchFleverDis = wsOff || dbMode === "prod" || isTestShop ? html` disabled` : "";
  const switchD1Dis = wsOff || activeSlot === "D1" ? html` disabled` : "";
  const canRunLiveDrill = Boolean(STATE.wsOnline && dbMode === "local" && dual.runtimeMode === "test_shop");
  const drillRunning = String(STATE.fleverDrillRunning || "");
  const selfCheckDis = wsOff || Boolean(drillRunning) ? html` disabled` : "";
  const liveDrillDis = !canRunLiveDrill || Boolean(drillRunning) ? html` disabled` : "";
  const drillRes = STATE.fleverDrillResult;
  const drillResultHtml = drillRunning
    ? subBox(html`<div class="fx g6">${badge("b-brand", "实测执行中")}<span class="q-sub">正在运行备店实测项目（${drillRunning}），请稍候…</span></div>`, html`id="fleverDrillResult"`)
    : drillRes
      ? subBox(html`<div class="fx-b g6">
          <div class="fx g6">${badge(drillRes.ok ? "b-ok" : "b-err", drillRes.ok ? "通过" : "失败")}<strong class="fs-sm">${drillRes.title}</strong></div>
          <span class="q-sub tabular">${formatCstDateTime(drillRes.at)}</span></div>
        <div class="fs-xs" style="line-height:1.5">${drillRes.summary}</div>
        ${drillRes.detail ? html`<div class="q-sub break" style="line-height:1.45">${drillRes.detail}</div>` : ""}`, html`id="fleverDrillResult"`)
      : "";
  return cardBox(html`<div class="fx-b g10">
      <div><div class="fx g6"><strong class="fs-md">抖店店铺档案与备店实测台</strong>${modeBadge}</div>
        <div class="q-sub" style="margin-top:3px">免改环境变量，直接在网页填一次数字店铺 ID 即可一键切换备店实测与跑通联调项</div></div>
      <div class="fx g6 shrink0">
        ${btn("btn-primary btn-xs tap-btn", "切到备店实测", html`data-switch-shop="FLEVER"${switchFleverDis}`)}
        ${btn("btn-ghost btn-xs tap-btn", "切回主店 D1", html`data-switch-shop="D1"${switchD1Dis}`)}
      </div></div>
    ${dbMode === "prod" ? html`<div class="q-sub c-warn">备店实测仅支持在「本机测试」下开启，请先在顶部切到本机测试</div>` : ""}
    <div class="price-grid-2">
      <label class="fld"><span class="q-sub">主店 D1 店铺 ID（选填，填后防误操作主店）</span>
        <input id="inpShopD1PlatformId" class="grouped-input tabular" value="${d1Prof?.platformShopId || ""}" placeholder="例如 1110001（选填）"${wsDis} /></label>
      <label class="fld"><span class="q-sub">备店 FLEVER 店铺 ID（必填，数字 ID）</span>
        <input id="inpShopTestPlatformId" class="grouped-input tabular" value="${fleverProf?.platformShopId || ""}" placeholder="例如 900012345（纯数字）"${wsDis} /></label>
      <label class="fld"><span class="q-sub">备店黄金母版商品 ID（选填，克隆建品用）</span>
        <input id="inpShopTestTemplateId" class="grouped-input tabular" value="${fleverProf?.templateProductId || ""}" placeholder="留空则沿用默认黄金母版"${wsDis} /></label>
      <label class="fld"><span class="q-sub">备店叶子类目 ID（选填，克隆建品用）</span>
        <input id="inpShopTestLeafCatId" class="grouped-input tabular" value="${fleverProf?.leafCategoryId || ""}" placeholder="留空则沿用默认叶子类目"${wsDis} /></label>
    </div>
    <div class="fx-b g10">
      <span class="q-sub">${wsOff ? "连接本机电脑助手后可保存店铺档案并切换备店" : "保存后自动持久化到本机工作站状态文件，重启助手不丢失"}</span>
      ${btn("btn-primary btn-sm tap-btn shrink0", "保存店铺档案", html`id="btnSaveShopProfiles"${wsDis}`)}
    </div>
    <div class="bt col g10" style="padding-top:10px">
      <div class="fx-b g6"><strong class="fs-sm">一键备店实测演练</strong>
        <div class="fx g6">${btn("btn-ghost btn-xs tap-btn", "去产品页测克隆草稿", html`data-tab="product"`)}${btn("btn-ghost btn-xs tap-btn", "去织女页测地址预填", html`data-settings-sec="weaver"`)}</div></div>
      ${!canRunLiveDrill ? html`<div class="q-sub c-warn">切到「本机测试 + 备店实测」后解锁以下真店实测按钮，防止误触主店</div>` : ""}
      <div id="fleverDrillBar" class="fx g6" style="flex-wrap:wrap">
        ${btn("btn-card btn-xs tap-btn", drillRunning === "self_check" ? "① 体检中…" : "① 全量体检与控件核对", html`data-flever-drill="self_check"${selfCheckDis}`)}
        ${btn("btn-card btn-xs tap-btn", drillRunning === "readonly_sweep" ? "② 巡航抓数中…" : "② 6 页只读巡航抓数", html`data-flever-drill="readonly_sweep"${liveDrillDis}`)}
        ${btn("btn-card btn-xs tap-btn", drillRunning === "export_parcels" ? "③ 导出包裹表中…" : "③ 试跑包裹表导出", html`data-flever-drill="export_parcels"${liveDrillDis}`)}
        ${btn("btn-card btn-xs tap-btn", drillRunning === "sync_stock" ? "④ 试跑改库存中…" : "④ 试跑免审改库存", html`data-flever-drill="sync_stock"${liveDrillDis}`)}
      </div>
      ${drillResultHtml}
    </div>`, "p16 col g12", html`id="shopProfilesCard"`);
}

/** @param {SettingsDefaults} cfg @returns {SafeHtml} */
function renderSettingsDeviceSection(cfg) {
  const devices = cfg.devices || [], has30d = Boolean(STATE.wsSnapshot?.config?.hasDeviceRefreshToken);
  const activeDevices = devices.filter((d) => d.active && !d.revoked);
  const inactiveDevices = devices.filter((d) => !d.active || d.revoked);
  const curWsDeviceId = STATE.wsOnline ? String(STATE.wsSnapshot?.config?.deviceId || "").trim() : "";
  const canPruneDevices = curWsDeviceId
    ? activeDevices.some((d) => d.deviceId !== curWsDeviceId)
    : activeDevices.length > 0;
  const devTypeLabels = /** @type {Record<string, string>} */ (DEVICE_TYPE_LABELS);
  /** @param {import("../adminTypes.d.ts").AdminAuthorizedDevice} d @returns {SafeHtml} */
  const renderDevRow = (d) => {
    const isActive = Boolean(d.active && !d.revoked);
    const isCurWs = isActive && Boolean(curWsDeviceId && d.deviceId === curWsDeviceId);
    return ri(
      html`<div><strong>${d.name || d.deviceId}</strong> ${badge(isActive ? "b-ok" : "b-muted", d.revoked ? "已停用" : d.active ? "生效中" : "已过期")}${isCurWs ? html` ${badge("b-brand", "本机当前")}` : ""}
        <div class="q-sub">${devTypeLabels[d.deviceType || ""] || d.deviceType || "设备"} · 到期 ${formatCstDateTime(d.expiresAt)}</div></div>`,
      !d.revoked ? btn("btn-danger btn-xs", "停用", html`data-revoke-dev="${d.deviceId}"`) : "",
    );
  };
  const incs = Array.isArray(STATE.wsRiskIncidents) ? STATE.wsRiskIncidents.slice(0, 8) : [];
  const riskHtml = !STATE.wsOnline ? html`<div class="q-sub">连接本地电脑助手后可查看历史验证记录</div>`
    : !incs.length ? html`<div class="q-sub">近期没有触发抖店验证记录</div>`
      : html`<div id="riskIncidentsList" class="col g6">${incs.map((inc) => ri(
        html`<div class="f1 min0"><div class="fx g6">${badge(inc.kind === "auth_expired" ? "b-err" : "b-warn", inc.kind === "auth_expired" ? "登录过期" : "安全验证")}
          <strong class="tabular fs-sm">${formatCstDateTime(inc.triggeredAt || inc.createdAt)}</strong>${badge(inc.resolvedAt ? "b-ok" : "b-muted", inc.resolvedAt ? "已恢复" : "待处理")}</div>
          <div class="q-sub break" style="margin-top:3px">${inc.triggerPath || inc.triggerPhase || "巡航"} · 近60秒 ${Number(inc.stats?.reqLast60s ?? 0)} 次请求</div></div>`,
        btn("btn-ghost btn-xs tap-btn shrink0", "复制诊断", html`data-copy-risk-incident="${inc.incidentId || ""}"`),
      ))}</div>`;
  const devStatus = STATE.wsOnline ? (has30d ? "30 天免登录生效中" : "助手在线 · 建议开启 30 天免登录") : "助手未连接";
  const refDis = !STATE.wsOnline || STATE.wsRiskIncidentsLoading ? html` disabled` : "";
  const activeHtml = activeDevices.length
    ? activeDevices.map(renderDevRow)
    : html`<div class="q-sub">${inactiveDevices.length ? "暂无生效中的授权设备。" : "暂无已授权设备。"}</div>`;
  const inactiveHtml = inactiveDevices.length
    ? html`<details class="q-sub" style="margin-top:4px"><summary style="cursor:pointer">查看已停用/已过期历史记录（${inactiveDevices.length} 条）</summary><div class="col g6" style="margin-top:6px">${inactiveDevices.map(renderDevRow)}</div></details>`
    : "";
  return html`<div class="col g16">
    <h2 class="type-title">本机与表格</h2>
    ${renderShopProfilesCard()}
    <div class="grouped-list">
      ${grpRow(html`<div><span class="grouped-row-label">本机自动登录</span><span class="grouped-row-desc ${STATE.wsOnline ? "c-ok" : "c-warn"}">${devStatus}</span></div>`,
        html`<div class="fx g6">${STATE.wsOnline && getActiveDbMode() !== "local" ? btn("btn-primary btn-sm tap-btn", has30d ? "续期 30 天" : "授权 30 天", html`id="btnDevGrantWorkstation30d"`) : ""}
          ${btn("btn-ghost btn-sm tap-btn", "重新连接", html`id="btnDevReconnectWs"`)}
          ${isLoopbackOriginPage() ? btn("btn-ghost btn-sm tap-btn", "重启助手", html`id="btnDevRestartLocalDaemon"`) : ""}</div>`)}
      ${grpRow(html`<span class="grouped-row-label">自动操作方式</span>`, html`<div class="fx g6">
        ${pillBar([["ego_cdp", "浏览器直连"], ["doudian_openapi", "官方接口"]], cfg.doudian.driver === "doudian_openapi" ? "doudian_openapi" : "ego_cdp", "data-driver")}</div>`)}
      ${grpRow(html`<label for="inpWorkstationToken">本机助手连接密钥</label>`,
        html`<div class="fx g6"><input id="inpWorkstationToken" class="grouped-input" type="password" value="${STATE.workstationToken || ""}" placeholder="自动获取" style="width:170px" />
          ${btn("btn-ghost btn-sm tap-btn", "保存", html`id="btnSaveWorkstationToken"`)}</div>`)}
    </div>
    <div class="fx">
      ${btn("btn-card tap-btn", "读取下载的表格", html`data-ws-action="scan-hotfolder"${!STATE.wsOnline ? html` disabled` : ""}`)}
      ${btn("btn-card tap-btn", "检查系统状态", html`id="btnRunFullSelfCheck"`)}${btn("btn-card tap-btn", "手动导入表格", html`data-tab="csv"`)}
    </div>
    ${cardBox(html`<div class="fx-b"><strong class="fs-md">30 天免登录设备授权（生效中 ${activeDevices.length} 台）</strong>${canPruneDevices ? btn("btn-soft btn-xs tap-btn", curWsDeviceId ? "一键清理其他设备" : "一键清理全部旧设备", html`id="btnPruneOtherDevices"`) : ""}</div>
      <div class="fx inline-fld-row">
        ${labeledInput("inpDevName", "设备备注", html`<input id="inpDevName" class="grouped-input w100" value="${STATE.newDeviceName || ""}" placeholder="设备备注，如 工作室主电脑" style="min-width:170px" />`, { wrapCls: "f1" })}
        <button class="btn btn-primary btn-sm tap-btn" id="btnIssueDevice" type="button">生成 30 天配对码</button></div>
      ${STATE.issuedDeviceBanner ? subBox(html`<div class="kv-line"><strong>新配对码（${STATE.issuedDeviceBanner.label}）</strong><div class="fx g6">
          ${btn("btn-primary btn-xs", "复制配对码", html`data-copy-txt="${STATE.issuedDeviceBanner.pairingCode}" data-copy-lbl="配对码"`)}
          ${btn("btn-ghost btn-xs", "收起", html`id="btnDismissIssuedBanner"`)}</div></div>
        <div class="mono-code break" style="font-size:11px">${STATE.issuedDeviceBanner.pairingCode}</div>`, html`id="issuedDeviceBanner" style="border-color:var(--brand-line);background:var(--brand-soft)"`) : ""}
      <div id="authorizedDevicesList" class="col g6">${activeHtml}${inactiveHtml}</div>`)}
    ${cardBox(html`<div class="fx-b"><strong class="fs-md">最近风控验证记录</strong>${btn("btn-ghost btn-xs tap-btn", STATE.wsRiskIncidentsLoading ? "刷新中…" : "刷新", html`data-refresh-risk-incidents${refDis}`)}</div>${riskHtml}`)}
  </div>`;
}

/** @param {SettingsDefaults} cfg @returns {SafeHtml} */
function renderSettingsMoreSection(cfg) {
  const an = STATE.analytics || { styleMetrics: [] }, lim = Math.max(1, Number(cfg.entity.doudianSlotLimit || 500));
  /** @param {unknown} n @returns {number} */
  const pct = (n) => Math.min(100, Math.round((Number(n || 0) / lim) * 100));
  const dlq = STATE.deadLetters || [], h = STATE.health;
  const hbSum = h?.checks?.workstationHeartbeat?.summary ? ` · ${h.checks.workstationHeartbeat.summary}` : "";
  const hTxt = h ? `云端状态：${h.status === "green" ? "正常" : h.status === "yellow" ? "有提醒" : "需处理"} · ${h.checks?.ledgerReconcile?.summary || "账本平衡"}${hbSum} · 更新于 ${formatCstDateTime(h.checkedAt)}` : "";
  return html`<div class="col g16"><h2 class="type-title">更多设置</h2>
    ${foldBox("主体切换（个体户 / 公司）与微信收款号", html`<div class="price-grid-3">
        <label class="fld"><span class="q-sub">当前主体</span>${selBox("cfgLegalEntity", [["sole_prop", "个体工商户"], ["ltd", "有限责任公司"]], cfg.entity.legalEntityId)}</label>
        ${fldGrid([
          ["cfgTaxWarn", "月营收提醒线（元）", fenToInputYuan(cfg.entity.monthlyRevenueTaxAlertFen), html`type="number"`],
          ["cfgTaxBrake", "月营收刹车线（元）", fenToInputYuan(cfg.entity.taxBrakeFen), html`type="number"`],
          ["cfgSelfShip", "村镇自寄运费补贴（元）", fenToInputYuan(cfg.entity.selfShipReimbFen), html`type="number" step="0.5"`],
          ["cfgOldMch", "旧商户号", String(cfg.entity.oldMchId)], ["cfgNewMch", "新商户号", String(cfg.entity.newMchId)],
        ])}</div>
      <div class="fx-b"><label class="inline-chk fs-xs"><input type="checkbox" id="cfgOpenidRebind"${cfg.entity.allowOpenidRebind ? html` checked` : ""} /> 允许主体迁移时自动换绑微信账号</label>
        <button class="btn btn-primary btn-sm tap-btn" id="btnSaveEntityCfg" type="button">保存店铺设置</button></div>
      ${ri(html`<div><strong>织女合作协议（${String(cfg.legal.contractVersion)}）</strong><div class="q-sub">${String(cfg.legal.contractTitle)} · 主店槽位 ${pct(cfg.entity.d1SlotsUsed)}% · 备店 ${pct(cfg.entity.d2SlotsUsed)}%</div></div>`,
        btn("btn-ghost btn-xs", STATE.showLegalEditor ? "收起" : "编辑协议", html`id="btnToggleLegalEditor"`))}
      ${STATE.showLegalEditor ? html`<div class="col bt" style="padding-top:6px"><div class="price-grid-3">${fldIn("cfgLegalVersion", "版本号", String(cfg.legal.contractVersion))}
          <label class="fld" style="grid-column:span 2"><span class="q-sub">协议标题</span><input id="cfgLegalTitle" class="grouped-input" value="${String(cfg.legal.contractTitle)}" /></label></div>
        ${fldIn("cfgLegalSummary", "签约页摘要", String(cfg.legal.contractSummary))}
        <label class="fld"><span class="q-sub">协议正文</span><textarea id="cfgLegalBody" class="grouped-input" rows="3">${String(cfg.legal.contractBody)}</textarea></label>
        <button class="btn btn-primary btn-xs" id="btnSaveLegalCfg" style="align-self:flex-end" type="button">保存协议版本</button></div>` : ""}`, html`class="apple-card p16" id="cfgTaxRow" open`)}
    ${(an.styleMetrics || []).length ? cardBox(html`<strong class="fs-md">各款式销量与返工情况</strong>${an.styleMetrics.map((m) => ri(
      html`<div><strong>${m.name || m.skuCode}</strong> <span class="q-sub">${m.skuCode}</span><div class="q-sub">销量 ${m.soldQty} 件 · 返工率 ${m.reworkRatePct}% · 工钱 ¥${fenToYuan(m.craftFeeFen)}</div></div>`,
      badge(m.reworkRatePct > 10 ? "b-warn" : "b-ok", m.riskClass === "core" ? "常规款" : "特色款"),
    ))}`, "p16 col tabular") : ""}
    ${cardBox(html`<div class="fx-b"><strong class="fs-md">系统巡检与应急入口</strong>
      ${fx6(btnSet([["btn-ghost", "手动导表兜底", html`data-tab="csv"`], ["btn-ghost", "客服与售后看板", html`data-tab="cs"`], ["btn-soft", "刷新状态", html`id="btnRefreshHealth"`]]))}</div>
      <div class="q-sub">${hTxt || "点右上角「刷新状态」可查看云端账本与队列详情。"}</div>
      ${dlq.length ? dlq.map((dl) => ri(html`<div><strong>${dl.operation || dl.id}</strong><div class="q-sub">${dl.errorMessage || ""}</div></div>`,
        btn("btn-soft btn-xs", "标为已处理", html`data-resolve-dlq="${dl.id}"`))) : html`<div class="q-sub">当前没有失败积压任务。</div>`}`, "p16 col g10 tabular", html`id="cfgHealthCard"`)}
  </div>`;
}

/** @param {string} [forcedSec] @returns {SafeHtml} */
export function renderSettingsHub(forcedSec) {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const cfg = getSettingsDefaults(), sec = forcedSec || STATE.settingsSection || "auto";
  /** @type {ReadonlyArray<readonly [string, string]>} */
  const sections = [["auto", "自动规则"], ["weaver", "织女与袋码"], ["money", "账单与报表"], ["device", "本机与表格"], ["more", "更多设置"]];
  const renderers = new Map([
    ["auto", renderSettingsAutoSection],
    ["weaver", renderSettingsWeaverSection],
    ["money", renderSettingsMoneySection],
    ["device", renderSettingsDeviceSection],
    ["more", renderSettingsMoreSection],
  ]);
  const navItems = sections.map(([k, l]) =>
    html`<button class="sidebar-nav-btn tap-btn${sec === k ? " active" : ""}" data-settings-sec="${k}" aria-current="${sec === k ? "page" : "false"}" type="button">${l}</button>`,
  );
  return html`<div class="page-wrap"><div class="two-col-shell is-settings">
    <nav class="sidebar-nav" aria-label="设置分类">${navItems}</nav>
    <main class="min0">${(renderers.get(sec) || renderSettingsAutoSection)(cfg)}</main>
  </div></div>`;
}

/** @returns {SafeHtml} */
export function renderCsvView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const cfg = getSettingsDefaults(), inTransit = STATE.overview?.inTransitPackages || [];
  const holdableReadyPkgs = (STATE.overview?.readyPackages || []).filter((p) => isPackageEligibleForManualHold(p));
  /** @param {string} id @param {string} lbl @param {string} fn @param {number} cnt @returns {SafeHtml} */
  const fileRow = (id, lbl, fn, cnt) => html`<div class="row-item"><label for="${id}">${lbl}${fn ? ` · 已选 ${fn} (${cnt} 行)` : ""}</label><input id="${id}" type="file" accept=".csv,.xlsx,.zip,.txt" /></div>`;
  /** @param {string} title @param {string} id @param {string} lbl @param {string} fn @param {string} cntTxt @param {string} op @param {string} btnLbl @param {string} sum @returns {SafeHtml} */
  const stepBox = (title, id, lbl, fn, cntTxt, op, btnLbl, sum) => subBox(html`<div class="kv-line"><strong>${title}</strong></div>
    <div class="row-item"><label for="${id}">${lbl}${fn ? ` · 已解析 ${cntTxt}` : ""}</label><input id="${id}" type="file" accept=".xlsx,.csv,.zip,.txt" />${btn("btn-primary btn-sm", btnLbl, html`data-csv-op="${op}"`)}</div>
    ${sum ? html`<div class="transparent-box">${sum}</div>` : ""}`);
  return html`<div class="page-wrap">
    <div class="fx-b g10"><div><h1 class="type-title">手动导入抖店表格</h1><div class="q-sub" style="margin-top:2px">仅在单量过大或电脑助手离线时作为备用</div></div>${btn("btn-ghost btn-sm tap-btn", "← 返回待处理", html`data-tab="inbox"`)}</div>
    ${cardBox(html`${subBox(html`<div class="kv-line"><strong>第 1 / 2 步 · 订单表与退单表</strong><div class="fx g6"><label class="fx g4 fs-xs" for="selCsvShop"><span class="q-sub">目标店铺</span><select id="selCsvShop" class="grouped-select" aria-label="导入目标抖店店铺">${optList([["D1", "D1 主店"], ["D2", "D2 备店"]], getSelectedCsvShopId())}</select></label>${badge("b-brand", `冷静期：预售 ${Number(cfg.doudian.presaleCoolMin)} 分 / 现货 ${Number(cfg.doudian.spotCoolMin)} 分`)}</div></div>
        ${fileRow("csvOrderFile", "① 抖店订单表 (.csv / .xlsx / .zip)", STATE.csvOrderFileName, STATE.csvOrderRows.length)}
        ${fileRow("csvRefundFile", "② 抖店退单表 (.csv / .xlsx / .zip)", STATE.csvRefundFileName, (STATE.csvRefundRows || []).length)}
        <div class="fx-b"><div class="fx g12">
          <label class="inline-chk"><input type="checkbox" id="chkZeroRefund"${STATE.csvZeroRefund ? html` checked` : ""} /> 今日无退单</label>
          <label class="inline-chk"><input type="checkbox" id="chkAutoDispatchNow"${STATE.csvAutoDispatchNow ? html` checked` : ""} /> 立即派单</label>
        </div><div class="fx g6">${btn("btn-ghost btn-sm", "载入 2 笔测试单", html`data-csv-op="demo_seed"`)}${btn("btn-primary btn-sm", "导入订单与退单", html`data-csv-op="step12"`)}</div></div>
        ${STATE.csvStep12Summary ? html`<div class="transparent-box">${STATE.csvStep12Summary}</div>` : ""}`)}
      ${stepBox("第 3 步 · 包裹中心物流表", "csvLogFile", "③ 包裹中心导出表 (.xlsx / .csv / .zip)", STATE.csvLogFileName, `${STATE.csvLogRows.length} 单`, "step3", "导入物流与揽收", STATE.csvStep3Summary)}
      ${stepBox("第 4 步 · 在线寄件运费账单", "csvBillFile", "④ 在线寄件运费账单 (.xlsx / .csv / .zip)", STATE.csvBillFileName, `${STATE.csvBills.length} 笔`, "step4", "核对运费账单", STATE.csvStep4Summary)}`)}
    ${holdableReadyPkgs.length ? cardBox(html`<strong class="fs-md">待发包裹人工拦截（暂挂防自动发件）</strong>${holdableReadyPkgs.map((pkg) => {
      const pid = pkg._id || "";
      const ext = (pkg.externalOrderIds || []).join(" / ") || pkg.orderIds?.[0] || pid;
      const sku = (pkg.itemsSnapshot || []).map((it) => `${it.skuCode}×${it.qty}`).join("、");
      return ri(
        html`<div><strong>${pid} · ${ext}</strong><div class="q-sub">状态 ${pkg.status || ""}${sku ? ` · ${sku}` : ""}</div></div>`,
        btn("btn-warn btn-xs", "暂挂防自动发件", html`data-hold-pkg="${pid}"`),
      );
    })}`, "p16 col tabular") : ""}
    ${inTransit.length ? cardBox(html`<strong class="fs-md">在途包裹手动确认签收</strong>${inTransit.map((pkg) => ri(
      html`<div><strong>${pkg.packageId || ""} · ${pkg.orderId || ""}</strong><div class="q-sub">运单 ${pkg.trackingNo || "待回流"} · 揽收 ${formatCstDateTime(pkg.pickedUpAt)}</div></div>`,
      btn("btn-ok btn-xs", "确认签收", html`data-confirm-signed="${pkg.packageId || ""}"`),
    ))}`, "p16 col tabular") : ""}
  </div>`;
}
