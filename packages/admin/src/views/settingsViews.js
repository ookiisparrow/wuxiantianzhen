import {
  DEVICE_TYPE_LABELS, STATE, escHtml as esc, fenToInputYuan, fenToYuan, formatCstDateTime,
  getActiveDbMode, isAdminAuthed, isLoopbackOriginPage,
} from "../f3b3Core.js";
import {
  badge, btn, btnSet, cardBox, carrierOptionsWithCurrent, emptyRow, fldGrid, fldIn, foldBox, fx6,
  getSettingsDefaults, getTaxMetrics, getWsScheduleDefaults, grpRow, isPackageEligibleForManualHold,
  optList, pillBar, plainAddrSyncLabel, renderUnauthedCard, ri, selBox, subBox, swBtn,
} from "./viewHelpers.js";

function renderSettingsAutoSection(cfg) {
  const wsCfg = STATE.wsSnapshot?.config || {}, dis = !STATE.wsOnline;
  const wsSched = getWsScheduleDefaults(wsCfg);
  const cloudWh = cfg.alertWebhook || null;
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
  const cloudWhDesc = cloudWh?.hasUrl && cloudWh?.maskedUrl ? ` · ${esc(cloudWh.maskedUrl)}` : "";
  const localWhBadge = wsCfg.hasAlertWebhook
    ? badge(wsCfg.alertWebhookEnabled !== false ? "b-ok" : "b-warn", wsCfg.alertWebhookEnabled !== false ? "本机已开启" : "本机已关闭")
    : badge("b-muted", "本机未配置");
  const canClearWh = Boolean(wsCfg.hasAlertWebhook || (cloudWhSrc === "db" && cloudWh?.hasUrl));
  const whDis = !(STATE.wsOnline || isAdminAuthed());
  const wsDisAttr = dis ? " disabled" : "";
  return `<div class="col g16">
    <div class="fx-b"><h2 class="type-title">自动规则</h2><button class="btn btn-primary btn-sm tap-btn" id="btnSaveAllCfg" type="button">保存</button></div>
    <div class="grouped-list">
      ${grpRow('<label for="selCfgShipPolicy">每天自动发件时间</label>', selBox("selCfgShipPolicy", [
        ["dual", `${wsSched.morningDispatchTimeCst} 和 ${wsSched.dispatchTimeCst}`],
        ["single", `仅 ${wsSched.dispatchTimeCst}`],
        ["manual", "关闭自动发件"],
      ], cfg.doudian.shipPolicy, " data-policy-select"))}
      ${grpRow('<span class="grouped-row-label">防刚买就退</span>', `<div class="fx g6"><span class="q-sub">现货等</span>
        ${pillBar([[0, "0分"], [15, "15分"], [30, "30分"], [60, "60分"]], cfg.doudian.spotCoolMin, "data-spot-cool", "filter-pill sm tap-btn")}
        <span class="q-sub" style="margin-left:4px">预售等</span>
        ${pillBar([[0, "0分"], [60, "1小时"], [120, "2小时"], [180, "3小时"]], cfg.doudian.presaleCoolMin, "data-cool", "filter-pill sm tap-btn")}</div>`)}
      ${grpRow('<label for="cfgRetAddr">退货收件地址</label>', `<input id="cfgRetAddr" class="grouped-input w100" value="${esc(cfg.warehouse.returnAddr)}" placeholder="浙江省杭州市余杭区…" />`, 'col" style="align-items:stretch')}
    </div>
    ${cardBox(`<div class="fx-b"><div><strong class="fs-md">本机快递规则与自动钟点</strong><div class="q-sub">修改后即时生效于自动发件、运费护栏与每日对账${dis ? "（连接本机助手后可编辑）" : ""}</div></div>
      ${btn("btn-primary btn-sm tap-btn", "保存快递与钟点", `id="btnSaveWsAutoCfg"${wsDisAttr}`)}</div>
      <div class="price-grid-3">
        <label class="fld"><span class="q-sub">主选快递（primaryCarrier）</span><select id="cfgWsPrimaryCarrier" class="grouped-select"${wsDisAttr}>${optList(carrierOptionsWithCurrent(wsSched.primaryCarrier), wsSched.primaryCarrier)}</select></label>
        <label class="fld"><span class="q-sub">兜底快递（fallbackCarrier）</span><select id="cfgWsFallbackCarrier" class="grouped-select"${wsDisAttr}>${optList(carrierOptionsWithCurrent(wsSched.fallbackCarrier), wsSched.fallbackCarrier)}</select></label>
        <label class="fld"><span class="q-sub">单包运费上限（元 · ${wsSched.maxFreightFen} 分）</span><input id="cfgWsMaxFreightYuan" class="grouped-input tabular" value="${esc(fenToInputYuan(wsSched.maxFreightFen))}" type="number" step="0.5" min="0.5" max="200"${wsDisAttr} /></label>
        <label class="fld"><span class="q-sub">每日自动对账时间（CST）</span><input id="cfgWsReconcileTime" class="grouped-input tabular" value="${esc(wsSched.reconcileTimeCst)}" placeholder="09:30"${wsDisAttr} /></label>
        <label class="fld"><span class="q-sub">上午发件钟点（CST）</span><input id="cfgWsMorningDispatchTime" class="grouped-input tabular" value="${esc(wsSched.morningDispatchTimeCst)}" placeholder="10:30"${wsDisAttr} /></label>
        <label class="fld"><span class="q-sub">下午发件钟点（CST）</span><input id="cfgWsDispatchTime" class="grouped-input tabular" value="${esc(wsSched.dispatchTimeCst)}" placeholder="15:30"${wsDisAttr} /></label>
      </div>`, "p16 col g12", ' id="wsAutoScheduleCard"')}
    <div class="col"><div class="sec-subheading">自动帮我做这些</div>
    <div class="grouped-list">${switches.map(([id, lbl, key]) => {
      const swDisabled = key === "alertWebhookEnabled" ? whDis : dis;
      const checked = key === "alertWebhookEnabled" && !STATE.wsOnline && cloudWhSrc === "db"
        ? cloudWh?.enabled !== false
        : wsCfg[key] !== false;
      return grpRow(`<div class="min0"><span id="swLbl_${id}" class="grouped-row-label">${esc(lbl)}</span></div>`,
        swBtn(checked, `aria-labelledby="swLbl_${id}" data-ws-bool="${key}"${swDisabled ? " disabled" : ""}`));
    }).join("")}
      ${grpRow('<label for="inpWsAlertWebhook" class="grouped-row-label">手机提醒机器人地址（飞书 / 企微 / 钉钉 / Bark）</label>',
        `<div class="fx g6 w100"><input id="inpWsAlertWebhook" class="grouped-input w100" type="url" value="" placeholder="${esc(webhookPh)}" ${whDis ? "disabled" : ""} />`
          + `${btn("btn-primary btn-sm tap-btn shrink0", "保存推送", `id="btnSaveAlertWebhook"${whDis ? " disabled" : ""}`)}`
          + `${btn("btn-ghost btn-sm tap-btn shrink0", "发测试提醒", `id="btnTestAlertWebhook"${dis ? " disabled" : ""}`)}`
          + `${canClearWh ? btn("btn-ghost btn-sm tap-btn shrink0", "清空", `id="btnClearAlertWebhook"${whDis ? " disabled" : ""}`) : ""}</div>`
          + `<div id="cloudAlertWebhookStatus" class="fx g6 fs-xs q-sub" style="margin-top:4px">${localWhBadge}${cloudWhBadge}<span>云端看门狗同步状态（${esc(cloudWhSrc)}）${cloudWhDesc}</span></div>`,
        'col" style="align-items:stretch')}</div></div>
    ${foldBox("排单时间、发件档位与毛线换算（平时不用改）", `<div class="fx-b"><span class="q-sub">自动发件档位</span>${fx6(pillBar([["assist", "只填单"], ["confirm", "确认后发"], ["full", "全自动"]], STATE.mode, "data-mode"))}</div>
      <div class="price-grid-3">${fldGrid([
        ["cfgDispStart", "每天派单开始", cfg.dispatch.dispatchStart], ["cfgDispEnd", "每天派单结束", cfg.dispatch.dispatchEnd],
        ["cfgRevSla", "审照几小时超时转运营", cfg.dispatch.reviewSlaHours, 'type="number" min="1" max="24"'],
        ["cfgHorMini", "小程序最多排队（天）", cfg.dispatch.miniappHorizonDays, 'type="number" min="1" max="30"'],
        ["cfgHorDy", "抖店预售最多排队（天）", cfg.dispatch.douyinHorizonDays, 'type="number" min="1" max="30"'],
        ["cfgCancelFree", "免责退单时间（小时）", cfg.dispatch.cancelFreeHours, 'type="number" min="1" max="72"'],
        ["cfgStallPing", "开工超几小时提醒", cfg.dispatch.stallPingHours, 'type="number" min="6" max="96"'],
        ["cfgStallReclaim", "再超几小时收回改派", cfg.dispatch.stallReclaimHours, 'type="number" min="1" max="48"'],
        ["cfgClearDays", "余货超几天提醒", cfg.dispatch.stockClearDays, 'type="number" min="1" max="90"'],
        ["cfgSkeinVal", "每团毛线折算（元）", fenToInputYuan(cfg.yarn.skeinRedeemUnitFen), 'type="number" step="0.1"'],
        ["cfgMinSkein", "满几团免费包邮", cfg.yarn.minShipSkeins, 'type="number" min="1" max="100"'],
        ["cfgYarnIn", "省内毛线运费（元）", fenToInputYuan(cfg.yarn.shippingFeeInProvFen), 'type="number" step="0.5"'],
        ["cfgYarnOut", "跨省毛线运费（元）", fenToInputYuan(cfg.yarn.shippingFeeCrossProvFen), 'type="number" step="0.5"'],
        ["cfgRetAdv", "退货到站先付比例（%）", Math.round((cfg.settlementPolicy.douyinReturnAdvanceBp || 5000) / 100), 'type="number" min="1" max="100"'],
      ])}</div>`)}
  </div>`;
}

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
  if (!STATE.bagBindWeaver && bagW.length) STATE.bagBindWeaver = bagW[0].weaverId;
  const pendLow = lowQ.filter((x) => x.status === "pending"), visLow = STATE.showAllLowBagQueue ? lowQ : (pendLow.length ? pendLow : lowQ.slice(0, 15));
  const rec = STATE.recruitState || { passPercentile: 30, regionGates: [], waitingByRegion: {} }, revs = STATE.reviewers || [];
  const bagOpts = bagW.length ? optList(bagW.map((w) => [w.weaverId, `${w.weaverNo} · ${w.realName || ""}（余 ${w.unusedCount} 枚）`]), STATE.bagBindWeaver) : `<option value="">暂无织女数据</option>`;
  const pager = totalPages > 1 ? `<div class="fx-b"><span class="q-sub tabular">第 ${page} / ${totalPages} 页 · 共 ${filtered.length} 人</span>${fx6(btnSet([
    ["btn-ghost", "上一页", `data-people-page="${page - 1}"${page <= 1 ? " disabled" : ""}`],
    ["btn-ghost", "下一页", `data-people-page="${page + 1}"${page >= totalPages ? " disabled" : ""}`],
  ]))}</div>` : "";
  return `<div class="col g16">
    <div class="fx-b g10"><h2 class="type-title">织女与袋码</h2>
      <div class="fx">${selBox("selPeoplePool", [["all", `全部织女（${weavers.length}）`], ["live", "可接抖店"], ["mp", "仅小程序"], ["cold_evicted", "很久没接单"]], STATE.peoplePoolFilter, ' aria-label="按接单渠道筛选"')}
        <input id="inpPeopleSearch" class="grouped-input" value="${esc(STATE.peopleSearch)}" placeholder="搜姓名或编号…" style="width:160px" /></div></div>
    <div class="grouped-list">${pageItems.length ? pageItems.map((w) => grpRow(
      `<button type="button" data-open-weaver-drawer="${esc(w.userId)}" class="fx g10 f1 min0 link-row-btn"><strong class="fs-md" style="color:var(--ink)">${esc(w.name || w.weaverNo)}</strong>
        <span class="q-sub">${esc(w.doudianAddrSyncState === "synced" ? (w.pool === "live" ? "可接抖店" : "仅小程序") : plainAddrSyncLabel(w.doudianAddrSyncState))}</span>
        <span class="q-sub tabular">信用 ${w.creditScore}</span></button>`,
      `<div class="fx g10 shrink0">${swBtn(w.acceptingOrders, `aria-label="${esc(w.name || w.weaverNo)} 接单开关" data-toggle-taking="${esc(w.userId)}:${w.acceptingOrders ? 0 : 1}"`)}`
        + `${btn("btn-ghost btn-xs tap-btn", "详情", `data-open-weaver-drawer="${esc(w.userId)}"`)}</div>`,
    )).join("") : emptyRow("没有找到匹配的织女")}</div>${pager}
    ${cardBox(`<div class="fx-b"><div><strong class="fs-md">包装袋二维码补印</strong><div class="q-sub">总余量 ${bs.bagStockTotal || 0} 枚 · 剩余不足 ${bs.lowStockThreshold || 10} 枚的织女会自动进入提醒</div></div>
        ${badge(`${pendLow.length ? "b-warn" : "b-ok"} tabular`, pendLow.length ? `${pendLow.length} 人待补寄` : "余量充足")}</div>
      <div class="fx"><select id="selBagWeaver" class="grouped-select f1" aria-label="选择织女" style="min-width:180px">${bagOpts}</select>
        ${selBox("selBagQty", [[20, "20 枚"], [50, "50 枚"], [100, "100 枚"]], STATE.bagBindQty, ' aria-label="生成数量"')}
        <button class="btn btn-soft btn-sm tap-btn" id="btnViewUnusedBagStickers" ${bagW.length ? "" : "disabled"} type="button">查看未用袋码 / 二维码</button>
        <button class="btn btn-primary btn-sm tap-btn" id="btnGenBagStickers" ${bagW.length ? "" : "disabled"} type="button">生成并下载袋码表</button></div>
      <div id="bagLowStockList" class="col g6">${visLow.length ? visLow.map((x) => {
        const wid = esc(x.weaverId), right = x.status === "pending"
          ? fx6(btnSet([["btn-soft", "单独补寄", `data-bag-replenish="${wid}:solo"`], ["btn-ghost", "随毛线补寄", `data-bag-replenish="${wid}:yarn"`]])) : badge("b-ok", "已登记");
        return ri(`<div><strong>${esc(x.weaverNo)} · ${esc(x.realName || "")}</strong> ${badge(x.status === "sent" ? "b-ok" : "b-warn", x.status === "sent" ? "已安排补寄" : `余 ${x.remainingCount} 枚`)}</div>`, right);
      }).join("") : `<div class="q-sub">当前没有缺袋码的织女。</div>`}</div>
      ${lowQ.length > 15 ? btn("btn-ghost btn-xs", STATE.showAllLowBagQueue ? "只看前 15 条" : `查看全部 ${lowQ.length} 条记录`, 'id="btnToggleLowBagQueue" style="align-self:flex-start"') : ""}`)}
    ${foldBox(`招募门槛与专职审照员（${revs.length} 人）`, `
      <div class="fx-b"><span class="grouped-row-label">新人笔试放行比例</span>${fx6(pillBar([[20, "前 20%"], [30, "前 30%"], [50, "前 50%"]], rec.passPercentile, "data-pass-pct"))}</div>
      <div class="grouped-list">${(rec.regionGates || []).map((g) => {
        const wc = (rec.waitingByRegion?.[g.key] || []).length, gk = esc(g.key);
        return grpRow(`<div><span class="grouped-row-label">${esc(g.name || g.key)}</span><span class="grouped-row-desc">${g.open ? "正在开放报名" : "已暂停新报名"}${wc ? ` · 等候 ${wc} 人` : ""}</span></div>`,
          fx6(`${wc > 0 ? btn("btn-soft btn-xs", "放行 1 人", `data-release-wait="${gk}"`) : ""}${swBtn(g.open, `aria-label="${esc(g.name || g.key)} 报名开关" data-toggle-region="${gk}"`)}`));
      }).join("")}</div>
      <div class="fx-b"><strong class="fs-sm">专职审照员账号</strong>${btn("btn-soft btn-xs", "+ 新增审照员", 'data-open-reviewer="new"')}</div>
      <div class="col g6">${revs.length ? revs.map((r) => ri(
        `<div><strong>${esc(r.displayName)}</strong> <span class="q-sub">${esc(r.username)}</span> ${badge(r.status === "active" ? "b-ok" : "b-muted", r.status === "active" ? "启用" : "停用")}</div>`,
        fx6(btnSet([["btn-ghost", "编辑", `data-open-reviewer="${esc(r._id)}"`], ["btn-soft", r.status === "active" ? "停用" : "恢复", `data-toggle-rev="${esc(r._id)}"`]])),
      )).join("") : `<div class="q-sub">暂无专职审照员，当前全部由运营审核。</div>`}</div>`, `class="apple-card p14" id="foldWeaverRecruit"${STATE.showWeaverRecruitFold ? " open" : ""}`)}
  </div>`;
}

function renderSettingsMoneySection(cfg) {
  const ov = STATE.overview || {}, allBatches = [...(ov.openSettlementBatches || []), ...(ov.settledBatches || [])];
  const returns = ov.returnStationItems || [], claims = ov.pendingCourierClaims || [], refunds = ov.pendingRefunds || [];
  const recon = ov.latestReconcileStatus, reconMis = Number(recon?.mismatchCount ?? (Array.isArray(recon?.mismatches) ? recon.mismatches.length : 0));
  const reconOk = !recon || (recon.ok === true && reconMis === 0), tax = getTaxMetrics();
  const kpi = (lbl, val, cls = "") => cardBox(`<div class="q-sub">${lbl}</div><div class="kpi-val ${cls}">${val}</div>`, "p16");
  return `<div class="col g16"><h2 class="type-title">账单与报表</h2>
    <div class="kpi-grid-4 tabular">
      ${kpi("本月收入", `¥${tax.salesYuan.toLocaleString("zh-CN", { maximumFractionDigits: 0 })}`)}
      ${kpi("免税额度剩余", `¥${Math.max(0, tax.limitYuan - tax.salesYuan).toLocaleString("zh-CN", { maximumFractionDigits: 0 })}`)}
      ${kpi("对账结果", reconOk ? "平账" : `有差 (${reconMis || 1})`, reconOk ? "c-ok" : "c-err")}
      ${kpi("退回余货", `${STATE.analytics?.excessStock?.totalQty ?? returns.length} 件`)}
    </div>
    <div class="grouped-list tabular">
      ${grpRow(`<div><span class="grouped-row-label">每周毛线配线表</span><span class="grouped-row-desc">满 ${cfg.yarn.minShipSkeins} 团自动汇总给供应商发货</span></div>`,
        fx6(`<input id="yarnWeekKey" class="grouped-input" value="${esc(STATE.yarnWeekKey)}" style="width:104px" aria-label="周次" />`
          + btnSet([["btn-card", "下载配线表", 'id="btnExportYarnCsv"'], ["btn-ghost", "重下", 'id="btnRedownloadYarnCsv"']], "btn-sm tap-btn")))}
      ${grpRow('<div><span class="grouped-row-label">每半月织女工资打款表</span><span class="grouped-row-desc">导出网银代发清单，汇完款再点核销入账</span></div>',
        '<button class="btn btn-primary btn-sm tap-btn" id="btnExportBankPayout" type="button">生成打款表</button>')}
    </div>
    ${allBatches.length ? cardBox(allBatches.map((b) => {
      const bid = esc(b._id || b.batchId || ""), isOpen = b.status === "exported" || b.status === "confirming";
      const stB = badge(isOpen ? "b-warn" : b.status === "voided" ? "b-muted" : "b-ok", isOpen ? "待核销" : b.status === "voided" ? "已作废" : "已打款");
      const openBtns = isOpen ? btnSet([["btn-primary", "核销 / 退票", `data-open-settle="${bid}"`], ["btn-danger", "作废", `data-void-batch="${bid}"`]]) : "";
      return ri(`<div><strong>${bid}</strong> · ¥${fenToYuan(b.totalAmountFen || 0)}（${b.payeeCount || 0} 人） ${stB}</div>`, fx6(`${btn("btn-ghost btn-xs", "重下表格", `data-redownload-batch="${bid}"`)}${openBtns}`));
    }).join(""), "p16 col tabular") : ""}
    ${(returns.length || claims.length || refunds.length) ? cardBox(`<strong class="fs-md">退货重售补尾款、理赔与退款单</strong>
      ${returns.map((r) => {
        const rid = esc(r._id);
        return ri(`<div><strong>退货待重售 ${rid}</strong><div class="q-sub">待补织女尾款 ¥${fenToYuan(r.returnBalanceFen || 0)}</div></div>`,
          fx6(`<input id="inpResale_${rid}" class="grouped-input" placeholder="重售新订单号" style="width:150px" />${btn("btn-primary btn-xs", "补发尾款", `data-resale-settle="${rid}"`)}`));
      }).join("")}
      ${claims.map((c) => {
        const cid = esc(c._id);
        return ri(`<div><strong>快递理赔 ${cid}</strong><div class="q-sub">包裹 ${esc(c.packageId || "")}</div></div>`,
          fx6(`<input id="inpClaim_${cid}" class="grouped-input" type="number" step="1" placeholder="赔付元" style="width:82px" />`
            + `<input id="inpClaimRef_${cid}" class="grouped-input" placeholder="理赔单号" style="width:120px" />`
            + btnSet([["btn-ok", "登记到账", `data-claim-recover="${cid}"`], ["btn-ghost", "记坏账", `data-claim-bad="${cid}"`]])));
      }).join("")}
      ${refunds.map((rf) => ri(`<div><strong>小程序退款 ${esc(rf._id)}</strong> · ¥${fenToYuan(rf.amountFen || 0)}<div class="q-sub">${esc(rf.reason || "")}</div></div>`,
        fx6(btnSet([["btn-primary", "同意退款", `data-rf-op="approve:${esc(rf._id)}"`], ["btn-danger", "驳回", `data-rf-op="reject:${esc(rf._id)}"`]])))).join("")}`, "p16 col g12 tabular") : ""}
  </div>`;
}

function renderSettingsDeviceSection(cfg) {
  const devices = cfg.devices || [], has30d = Boolean(STATE.wsSnapshot?.config?.hasDeviceRefreshToken);
  const activeDevices = devices.filter((d) => d.active && !d.revoked);
  const inactiveDevices = devices.filter((d) => !d.active || d.revoked);
  const curWsDeviceId = STATE.wsOnline ? String(STATE.wsSnapshot?.config?.deviceId || "").trim() : "";
  const canPruneDevices = curWsDeviceId
    ? activeDevices.some((d) => d.deviceId !== curWsDeviceId)
    : activeDevices.length > 0;
  const renderDevRow = (d) => {
    const isActive = Boolean(d.active && !d.revoked);
    const isCurWs = isActive && Boolean(curWsDeviceId && d.deviceId === curWsDeviceId);
    return ri(
      `<div><strong>${esc(d.name || d.deviceId)}</strong> ${badge(isActive ? "b-ok" : "b-muted", d.revoked ? "已停用" : d.active ? "生效中" : "已过期")}${isCurWs ? ` ${badge("b-brand", "本机当前")}` : ""}
        <div class="q-sub">${esc(DEVICE_TYPE_LABELS[d.deviceType] || d.deviceType || "设备")} · 到期 ${esc(formatCstDateTime(d.expiresAt))}</div></div>`,
      !d.revoked ? btn("btn-danger btn-xs", "停用", `data-revoke-dev="${esc(d.deviceId)}"`) : "",
    );
  };
  const incs = Array.isArray(STATE.wsRiskIncidents) ? STATE.wsRiskIncidents.slice(0, 8) : [];
  const riskHtml = !STATE.wsOnline ? `<div class="q-sub">连接本地电脑助手后可查看历史验证记录</div>`
    : !incs.length ? `<div class="q-sub">近期没有触发抖店验证记录</div>`
      : `<div id="riskIncidentsList" class="col g6">${incs.map((inc) => ri(
        `<div class="f1 min0"><div class="fx g6">${badge(inc.kind === "auth_expired" ? "b-err" : "b-warn", inc.kind === "auth_expired" ? "登录过期" : "安全验证")}
          <strong class="tabular fs-sm">${esc(formatCstDateTime(inc.triggeredAt || inc.createdAt))}</strong>${badge(inc.resolvedAt ? "b-ok" : "b-muted", inc.resolvedAt ? "已恢复" : "待处理")}</div>
          <div class="q-sub break" style="margin-top:3px">${esc(inc.triggerPath || inc.triggerPhase || "巡航")} · 近60秒 ${Number(inc.stats?.reqLast60s ?? 0)} 次请求</div></div>`,
        btn("btn-ghost btn-xs tap-btn shrink0", "复制诊断", `data-copy-risk-incident="${esc(inc.incidentId || "")}"`),
      )).join("")}</div>`;
  const devStatus = STATE.wsOnline ? (has30d ? "30 天免登录生效中" : "助手在线 · 建议开启 30 天免登录") : "助手未连接";
  const refDis = !STATE.wsOnline || STATE.wsRiskIncidentsLoading ? " disabled" : "";
  const activeHtml = activeDevices.length
    ? activeDevices.map(renderDevRow).join("")
    : `<div class="q-sub">${inactiveDevices.length ? "暂无生效中的授权设备。" : "暂无已授权设备。"}</div>`;
  const inactiveHtml = inactiveDevices.length
    ? `<details class="q-sub" style="margin-top:4px"><summary style="cursor:pointer">查看已停用/已过期历史记录（${inactiveDevices.length} 条）</summary><div class="col g6" style="margin-top:6px">${inactiveDevices.map(renderDevRow).join("")}</div></details>`
    : "";
  return `<div class="col g16">
    <h2 class="type-title">本机与表格</h2>
    <div class="grouped-list">
      ${grpRow(`<div><span class="grouped-row-label">本机自动登录</span><span class="grouped-row-desc ${STATE.wsOnline ? "c-ok" : "c-warn"}">${devStatus}</span></div>`,
        `<div class="fx g6">${STATE.wsOnline && getActiveDbMode() !== "local" ? btn("btn-primary btn-sm tap-btn", has30d ? "续期 30 天" : "授权 30 天", 'id="btnDevGrantWorkstation30d"') : ""}
          ${btn("btn-ghost btn-sm tap-btn", "重新连接", 'id="btnDevReconnectWs"')}
          ${isLoopbackOriginPage() ? btn("btn-ghost btn-sm tap-btn", "重启助手", 'id="btnDevRestartLocalDaemon"') : ""}</div>`)}
      ${grpRow('<span class="grouped-row-label">自动操作方式</span>', `<div class="fx g6">
        ${pillBar([["ego_cdp", "浏览器直连"], ["doudian_openapi", "官方接口"]], cfg.doudian.driver === "doudian_openapi" ? "doudian_openapi" : "ego_cdp", "data-driver")}</div>`)}
      ${grpRow('<label for="inpWorkstationToken">本机助手连接密钥</label>',
        `<div class="fx g6"><input id="inpWorkstationToken" class="grouped-input" type="password" value="${esc(STATE.workstationToken || "")}" placeholder="自动获取" style="width:170px" />
          ${btn("btn-ghost btn-sm tap-btn", "保存", 'id="btnSaveWorkstationToken"')}</div>`)}
    </div>
    <div class="fx">
      ${btn("btn-card tap-btn", "读取下载的表格", `data-ws-action="scan-hotfolder"${!STATE.wsOnline ? " disabled" : ""}`)}
      ${btn("btn-card tap-btn", "检查系统状态", 'id="btnRunFullSelfCheck"')}${btn("btn-card tap-btn", "手动导入表格", 'data-tab="csv"')}
    </div>
    ${cardBox(`<div class="fx-b"><strong class="fs-md">30 天免登录设备授权（生效中 ${activeDevices.length} 台）</strong>${canPruneDevices ? btn("btn-soft btn-xs tap-btn", curWsDeviceId ? "一键清理其他设备" : "一键清理全部旧设备", 'id="btnPruneOtherDevices"') : ""}</div>
      <div class="fx">
        <input id="inpDevName" class="grouped-input f1" value="${esc(STATE.newDeviceName || "")}" placeholder="设备备注，如 工作室主电脑" style="min-width:170px" />
        <button class="btn btn-primary btn-sm tap-btn" id="btnIssueDevice" type="button">生成 30 天配对码</button></div>
      ${STATE.issuedDeviceBanner ? subBox(`<div class="kv-line"><strong>新配对码（${esc(STATE.issuedDeviceBanner.label)}）</strong><div class="fx g6">
          ${btn("btn-primary btn-xs", "复制配对码", `data-copy-txt="${esc(STATE.issuedDeviceBanner.pairingCode)}" data-copy-lbl="配对码"`)}
          ${btn("btn-ghost btn-xs", "收起", 'id="btnDismissIssuedBanner"')}</div></div>
        <div class="mono-code break" style="font-size:11px">${esc(STATE.issuedDeviceBanner.pairingCode)}</div>`, ' id="issuedDeviceBanner" style="border-color:var(--brand-line);background:var(--brand-soft)"') : ""}
      <div id="authorizedDevicesList" class="col g6">${activeHtml}${inactiveHtml}</div>`)}
    ${cardBox(`<div class="fx-b"><strong class="fs-md">最近风控验证记录</strong>${btn("btn-ghost btn-xs tap-btn", STATE.wsRiskIncidentsLoading ? "刷新中…" : "刷新", `data-refresh-risk-incidents${refDis}`)}</div>${riskHtml}`)}
  </div>`;
}

function renderSettingsMoreSection(cfg) {
  const an = STATE.analytics || { styleMetrics: [] }, lim = Math.max(1, Number(cfg.entity.doudianSlotLimit || 500));
  const pct = (n) => Math.min(100, Math.round((Number(n || 0) / lim) * 100));
  const dlq = STATE.deadLetters || [], h = STATE.health;
  const hbSum = h?.checks?.workstationHeartbeat?.summary ? ` · ${esc(h.checks.workstationHeartbeat.summary)}` : "";
  const hTxt = h ? `云端状态：${h.status === "green" ? "正常" : h.status === "yellow" ? "有提醒" : "需处理"} · ${esc(h.checks?.ledgerReconcile?.summary || "账本平衡")}${hbSum} · 更新于 ${esc(formatCstDateTime(h.checkedAt))}` : "";
  return `<div class="col g16"><h2 class="type-title">更多设置</h2>
    ${foldBox("主体切换（个体户 / 公司）与微信收款号", `<div class="price-grid-3">
        <label class="fld"><span class="q-sub">当前主体</span>${selBox("cfgLegalEntity", [["sole_prop", "个体工商户"], ["ltd", "有限责任公司"]], cfg.entity.legalEntityId)}</label>
        ${fldGrid([
          ["cfgTaxWarn", "月营收提醒线（元）", fenToInputYuan(cfg.entity.monthlyRevenueTaxAlertFen), 'type="number"'],
          ["cfgTaxBrake", "月营收刹车线（元）", fenToInputYuan(cfg.entity.taxBrakeFen), 'type="number"'],
          ["cfgSelfShip", "村镇自寄运费补贴（元）", fenToInputYuan(cfg.entity.selfShipReimbFen), 'type="number" step="0.5"'],
          ["cfgOldMch", "旧商户号", cfg.entity.oldMchId], ["cfgNewMch", "新商户号", cfg.entity.newMchId],
        ])}</div>
      <div class="fx-b"><label class="inline-chk fs-xs"><input type="checkbox" id="cfgOpenidRebind" ${cfg.entity.allowOpenidRebind ? "checked" : ""} /> 允许主体迁移时自动换绑微信账号</label>
        <button class="btn btn-primary btn-sm tap-btn" id="btnSaveEntityCfg" type="button">保存店铺设置</button></div>
      ${ri(`<div><strong>织女合作协议（${esc(cfg.legal.contractVersion)}）</strong><div class="q-sub">${esc(cfg.legal.contractTitle)} · 主店槽位 ${pct(cfg.entity.d1SlotsUsed)}% · 备店 ${pct(cfg.entity.d2SlotsUsed)}%</div></div>`,
        btn("btn-ghost btn-xs", STATE.showLegalEditor ? "收起" : "编辑协议", 'id="btnToggleLegalEditor"'))}
      ${STATE.showLegalEditor ? `<div class="col bt" style="padding-top:6px"><div class="price-grid-3">${fldIn("cfgLegalVersion", "版本号", cfg.legal.contractVersion)}
          <label class="fld" style="grid-column:span 2"><span class="q-sub">协议标题</span><input id="cfgLegalTitle" class="grouped-input" value="${esc(cfg.legal.contractTitle)}" /></label></div>
        ${fldIn("cfgLegalSummary", "签约页摘要", cfg.legal.contractSummary)}
        <label class="fld"><span class="q-sub">协议正文</span><textarea id="cfgLegalBody" class="grouped-input" rows="3">${esc(cfg.legal.contractBody)}</textarea></label>
        <button class="btn btn-primary btn-xs" id="btnSaveLegalCfg" style="align-self:flex-end" type="button">保存协议版本</button></div>` : ""}`, 'class="apple-card p16" id="cfgTaxRow" open')}
    ${(an.styleMetrics || []).length ? cardBox(`<strong class="fs-md">各款式销量与返工情况</strong>${an.styleMetrics.map((m) => ri(
      `<div><strong>${esc(m.name || m.skuCode)}</strong> <span class="q-sub">${esc(m.skuCode)}</span><div class="q-sub">销量 ${m.soldQty} 件 · 返工率 ${m.reworkRatePct}% · 工钱 ¥${fenToYuan(m.craftFeeFen)}</div></div>`,
      badge(m.reworkRatePct > 10 ? "b-warn" : "b-ok", m.riskClass === "core" ? "常规款" : "特色款"),
    )).join("")}`, "p16 col tabular") : ""}
    ${cardBox(`<div class="fx-b"><strong class="fs-md">系统巡检与应急入口</strong>
      ${fx6(btnSet([["btn-ghost", "手动导表兜底", 'data-tab="csv"'], ["btn-ghost", "客服与售后看板", 'data-tab="cs"'], ["btn-soft", "刷新状态", 'id="btnRefreshHealth"']]))}</div>
      <div class="q-sub">${hTxt || "点右上角「刷新状态」可查看云端账本与队列详情。"}</div>
      ${dlq.length ? dlq.map((dl) => ri(`<div><strong>${esc(dl.operation || dl.id)}</strong><div class="q-sub">${esc(dl.errorMessage || "")}</div></div>`,
        btn("btn-soft btn-xs", "标为已处理", `data-resolve-dlq="${esc(dl.id)}"`))).join("") : `<div class="q-sub">当前没有失败积压任务。</div>`}`, "p16 col g10 tabular", ' id="cfgHealthCard"')}
  </div>`;
}

export function renderSettingsHub(forcedSec) {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const cfg = getSettingsDefaults(), sec = forcedSec || STATE.settingsSection || "auto";
  const sections = [["auto", "自动规则"], ["weaver", "织女与袋码"], ["money", "账单与报表"], ["device", "本机与表格"], ["more", "更多设置"]];
  const renderers = { auto: renderSettingsAutoSection, weaver: renderSettingsWeaverSection, money: renderSettingsMoneySection, device: renderSettingsDeviceSection, more: renderSettingsMoreSection };
  const navItems = sections.map(([k, l]) =>
    `<button class="sidebar-nav-btn tap-btn${sec === k ? " active" : ""}" data-settings-sec="${k}" aria-current="${sec === k ? "page" : "false"}" type="button">${esc(l)}</button>`,
  ).join("");
  return `<div class="page-wrap"><div class="two-col-shell is-settings">
    <nav class="sidebar-nav" aria-label="设置分类">${navItems}</nav>
    <main class="min0">${(renderers[sec] || renderSettingsAutoSection)(cfg)}</main>
  </div></div>`;
}

export function renderCsvView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const cfg = getSettingsDefaults(), inTransit = STATE.overview?.inTransitPackages || [];
  const holdableReadyPkgs = (STATE.overview?.readyPackages || []).filter((p) => isPackageEligibleForManualHold(p));
  const fileRow = (id, lbl, fn, cnt) => `<div class="row-item"><label for="${id}">${lbl}${fn ? ` · 已选 ${esc(fn)} (${cnt} 行)` : ""}</label><input id="${id}" type="file" accept=".csv,.xlsx,.zip,.txt" /></div>`;
  const stepBox = (title, id, lbl, fn, cntTxt, op, btnLbl, sum) => subBox(`<div class="kv-line"><strong>${title}</strong></div>
    <div class="row-item"><label for="${id}">${lbl}${fn ? ` · 已解析 ${cntTxt}` : ""}</label><input id="${id}" type="file" accept=".xlsx,.csv,.zip,.txt" />${btn("btn-primary btn-sm", btnLbl, `data-csv-op="${op}"`)}</div>
    ${sum ? `<div class="transparent-box">${esc(sum)}</div>` : ""}`);
  return `<div class="page-wrap">
    <div class="fx-b g10"><div><h1 class="type-title">手动导入抖店表格</h1><div class="q-sub" style="margin-top:2px">仅在单量过大或电脑助手离线时作为备用</div></div>${btn("btn-ghost btn-sm tap-btn", "← 返回待处理", 'data-tab="inbox"')}</div>
    ${cardBox(`${subBox(`<div class="kv-line"><strong>第 1 / 2 步 · 订单表与退单表</strong>${badge("b-brand", `冷静期：预售 ${cfg.doudian.presaleCoolMin} 分 / 现货 ${cfg.doudian.spotCoolMin} 分`)}</div>
        ${fileRow("csvOrderFile", "① 抖店订单表 (.csv / .xlsx / .zip)", STATE.csvOrderFileName, STATE.csvOrderRows.length)}
        ${fileRow("csvRefundFile", "② 抖店退单表 (.csv / .xlsx / .zip)", STATE.csvRefundFileName, (STATE.csvRefundRows || []).length)}
        <div class="fx-b"><div class="fx g12">
          <label class="inline-chk"><input type="checkbox" id="chkZeroRefund" ${STATE.csvZeroRefund ? "checked" : ""} /> 今日无退单</label>
          <label class="inline-chk"><input type="checkbox" id="chkAutoDispatchNow" ${STATE.csvAutoDispatchNow ? "checked" : ""} /> 立即派单</label>
        </div><div class="fx g6">${btn("btn-ghost btn-sm", "载入 2 笔测试单", 'data-csv-op="demo_seed"')}${btn("btn-primary btn-sm", "导入订单与退单", 'data-csv-op="step12"')}</div></div>
        ${STATE.csvStep12Summary ? `<div class="transparent-box">${esc(STATE.csvStep12Summary)}</div>` : ""}`)}
      ${stepBox("第 3 步 · 包裹中心物流表", "csvLogFile", "③ 包裹中心导出表 (.xlsx / .csv / .zip)", STATE.csvLogFileName, `${STATE.csvLogRows.length} 单`, "step3", "导入物流与揽收", STATE.csvStep3Summary)}
      ${stepBox("第 4 步 · 在线寄件运费账单", "csvBillFile", "④ 在线寄件运费账单 (.xlsx / .csv / .zip)", STATE.csvBillFileName, `${STATE.csvBills.length} 笔`, "step4", "核对运费账单", STATE.csvStep4Summary)}`)}
    ${holdableReadyPkgs.length ? cardBox(`<strong class="fs-md">待发包裹人工拦截（暂挂防自动发件）</strong>${holdableReadyPkgs.map((pkg) => {
      const pid = esc(pkg._id || pkg.packageId || "");
      const ext = esc((pkg.externalOrderIds || []).join(" / ") || pkg.orderId || pid);
      const sku = esc((pkg.itemsSnapshot || []).map((it) => `${it.skuCode}×${it.qty}`).join("、") || pkg.skuSummary || "");
      return ri(
        `<div><strong>${pid} · ${ext}</strong><div class="q-sub">状态 ${esc(pkg.status)}${sku ? ` · ${sku}` : ""}</div></div>`,
        btn("btn-warn btn-xs", "暂挂防自动发件", `data-hold-pkg="${pid}"`),
      );
    }).join("")}`, "p16 col tabular") : ""}
    ${inTransit.length ? cardBox(`<strong class="fs-md">在途包裹手动确认签收</strong>${inTransit.map((pkg) => ri(
      `<div><strong>${esc(pkg.packageId)} · ${esc(pkg.orderId)}</strong><div class="q-sub">运单 ${esc(pkg.trackingNo || "待回流")} · 揽收 ${esc(formatCstDateTime(pkg.pickedUpAt))}</div></div>`,
      btn("btn-ok btn-xs", "确认签收", `data-confirm-signed="${esc(pkg.packageId)}"`),
    )).join("")}`, "p16 col tabular") : ""}
  </div>`;
}
