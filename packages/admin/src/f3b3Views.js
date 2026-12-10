import {
  DEVICE_TYPE_LABELS,
  FORBIDDEN_TITLE_WORDS,
  NAV_TABS,
  STATE,
  STITCH_VIDEOS,
  byteLen,
  calcProductEconomics,
  escHtml,
  fenToInputYuan,
  fenToYuan,
  formatCstDateTime,
  getActiveDbMode,
  getParentNavKey,
  getYarnLib,
  isAdminAuthed,
  isLoopbackOriginPage,
  isValidHttpUrl,
} from "./f3b3Core.js";

export function getActivePart() {
  const parts = STATE.prod.parts || [];
  return parts[STATE.prod.activePartIdx] || parts[0] || { name: "主体", rounds: [] };
}

function getDispatchGroups() {
  return (STATE.overview?.doudianDispatchGroups || [])
    .filter((g) => (g.unscheduledPackageCount ?? g.packageCount ?? 0) > 0)
    .map((g) => {
      const orderNos = String(g.unscheduledCommaOrderIds ?? g.commaOrderIds ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const unscheduledCount = Number(g.unscheduledPackageCount ?? g.packageCount ?? orderNos.length ?? 0);
      const isUrgent =
        g.riskLevel === "urgent" ||
        g.riskLevel === "deadline_urgent" ||
        Boolean(g.preferJdUrgentRelay) ||
        Number(g.urgentPackageCount || 0) > 0 ||
        (Array.isArray(g.riskTags) && g.riskTags.some((t) => /加急|临期|超时|urgent/i.test(String(t))));
      const isCollision = g.riskLevel === "collision_high_risk";
      const mixRisk = isCollision
        ? "同城异款高危撞车"
        : g.riskLevel === "mixed_sku"
          ? "异款需扫面单"
          : unscheduledCount > 1
            ? "同款多包"
            : "单包直发";
      const mixRiskCls = isCollision ? "b-err" : g.riskLevel === "mixed_sku" ? "b-warn" : unscheduledCount > 1 ? "b-ok" : "b-muted";
      return {
        weaverId: g.weaverId || "",
        weaverNo: g.weaverNo || g.weaverId || "",
        name: g.doudianAddressAlias || g.weaverNo || g.weaverId || "织女",
        pkgs: unscheduledCount,
        isUrgent,
        tag: isUrgent ? "临期加急" : unscheduledCount >= 3 ? "满 3 包" : "常规波次",
        tagCls: isUrgent ? "b-err" : unscheduledCount >= 3 ? "b-brand" : "b-muted",
        mixRisk,
        mixRiskCls,
        orderNos,
        senderAlias: g.doudianAddressAlias || g.weaverNo || "",
        blockedReason: g.blockedReason || "",
      };
    });
}

export function readyStats() {
  const list = getDispatchGroups();
  const urgentList = list.filter((w) => w.isUrgent);
  return {
    list,
    urgentList,
    urgentWeaverIds: urgentList.map((w) => w.weaverId).filter(Boolean),
    weavers: list.length,
    totalPkgs: list.reduce((s, w) => s + w.pkgs, 0),
    urgentPkgs: urgentList.reduce((s, w) => s + w.pkgs, 0),
  };
}

function getTaxMetrics() {
  const salesFen = Number(STATE.overview?.currentMonthSalesFen ?? STATE.settings?.entity?.currentMonthSalesFen ?? 0);
  const tp = STATE.overview?.taxPolicy || STATE.settings?.entity || {};
  const warnFen = Number(tp.monthlyRevenueTaxAlertFen ?? 8_000_000);
  const brakeFen = Number(tp.taxBrakeFen ?? 9_500_000);
  const limitFen = Number(tp.solePropMonthlyCeilingFen ?? 10_000_000);
  return {
    salesYuan: salesFen / 100,
    warnYuan: warnFen / 100,
    brakeYuan: brakeFen / 100,
    limitYuan: limitFen / 100,
  };
}

function getSettingsDefaults() {
  const s = STATE.settings || {};
  return {
    doudian: {
      driver: s.doudian?.driver || "ego_cdp",
      shipPolicy: s.doudian?.shipPolicy || "dual",
      presaleCoolMin: s.doudian?.presaleCoolMin ?? 120,
      spotCoolMin: s.doudian?.spotCoolMin ?? 30,
    },
    dispatch: {
      dispatchStart: s.dispatch?.dispatchStart || "08:00",
      dispatchEnd: s.dispatch?.dispatchEnd || "21:00",
      reviewSlaHours: s.dispatch?.reviewSlaHours ?? 2,
      miniappHorizonDays: s.dispatch?.miniappHorizonDays ?? 3,
      douyinHorizonDays: s.dispatch?.douyinHorizonDays ?? 5,
      cancelFreeHours: s.dispatch?.cancelFreeHours ?? 12,
      stallPingHours: s.dispatch?.stallPingHours ?? 24,
      stallReclaimHours: s.dispatch?.stallReclaimHours ?? 6,
      stockClearDays: s.dispatch?.stockClearDays ?? 7,
    },
    yarn: {
      skeinRedeemUnitFen: s.yarn?.skeinRedeemUnitFen ?? 510,
      minShipSkeins: s.yarn?.minShipSkeins ?? 3,
      shippingFeeInProvFen: s.yarn?.shippingFeeInProvFen ?? 250,
      shippingFeeCrossProvFen: s.yarn?.shippingFeeCrossProvFen ?? 400,
    },
    settlementPolicy: {
      douyinReturnAdvanceBp: s.settlementPolicy?.douyinReturnAdvanceBp ?? 5000,
    },
    entity: {
      legalEntityId: s.entity?.legalEntityId === "ltd" ? "ltd" : "sole_prop",
      activeMchId: s.entity?.activeMchId || "MCH_DEFAULT",
      oldMchId: s.entity?.oldMchId || "",
      newMchId: s.entity?.newMchId || "",
      selfShipReimbFen: s.entity?.selfShipReimbFen ?? 500,
      allowOpenidRebind: Boolean(s.entity?.allowOpenidRebind || s.entity?.allowUnionidRebind),
      monthlyRevenueTaxAlertFen: s.entity?.monthlyRevenueTaxAlertFen ?? 8_000_000,
      taxBrakeFen: s.entity?.taxBrakeFen ?? 9_500_000,
      solePropMonthlyCeilingFen: s.entity?.solePropMonthlyCeilingFen ?? 10_000_000,
      currentMonthSalesFen: s.entity?.currentMonthSalesFen ?? STATE.overview?.currentMonthSalesFen ?? 0,
      d1SlotsUsed: s.entity?.d1SlotsUsed ?? STATE.d1SlotsUsed ?? 0,
      d2SlotsUsed: s.entity?.d2SlotsUsed ?? STATE.d2SlotsUsed ?? 0,
      doudianSlotLimit: s.entity?.doudianSlotLimit ?? 500,
    },
    warehouse: {
      returnAddr: s.warehouse?.returnAddr || "",
    },
    legal: {
      contractVersion: s.legal?.contractVersion || "v2026.12",
      contractTitle: s.legal?.contractTitle || "《织女订单承揽合作协议》",
      contractSummary: s.legal?.contractSummary || "含个体户升有限公司自动承继条款与零押金声明，主键全部使用内部 usr_/ord_/pkg_ ID",
      contractBody: s.legal?.contractBody || "",
    },
    devices: Array.isArray(s.devices) ? s.devices : [],
    bagStickers: s.bagStickers || { bagStockTotal: 0, lowStockThreshold: 10, weavers: [], lowStockQueue: [] },
  };
}

export function renderPhonePreviewHtml() {
  const p = STATE.prod;
  const part = getActivePart();
  const eco = calcProductEconomics();
  const lib = getYarnLib();
  const selectedYarnObjs = Object.entries(p.selectedYarns || {}).map(([code, g]) => {
    const found = lib.find((y) => y.code === code);
    return { code, name: found?.name || code, hex: found?.hex || "#CFD7E8", g };
  });
  if (STATE.previewRole === "weaver") {
    const curRound = part.rounds[p.curPreviewRound] || part.rounds[0];
    const curVid = curRound?.videoId ? STITCH_VIDEOS.find((v) => v.id === curRound.videoId) : null;
    return `
      <div class="phone-nav"><span>← 返回</span><span>歌词式图解 · ${escHtml(part.name)}</span><span style="color:var(--ok)">防截屏</span></div>
      <div class="phone-body">
        <div style="background:var(--card);border:1px solid var(--line);border-radius:9px;padding:8px 10px">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
            <strong style="font-size:var(--fs-sm)">${escHtml(p.skuCode)} · 工价 ¥${p.craftFeeYuan}${p.enableCustom ? `（绣字+¥${p.customCraftBonusYuan}）` : ""}</strong>
            <span class="badge b-brand">${p.standardMin} 分钟</span>
          </div>
          <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:5px">
            ${selectedYarnObjs.map((y) => `<span style="display:inline-flex;align-items:center;gap:4px;font-size:var(--fs-xs);background:var(--bg);padding:2px 6px;border-radius:999px"><span class="swatch-dot" style="background:${y.hex}"></span>${escHtml(y.name)} ${y.g}g</span>`).join("")}
          </div>
        </div>
        <div style="display:flex;gap:4px;flex-wrap:wrap">
          ${(p.parts || []).map((pt, idx) => `<button class="seg-btn${idx === p.activePartIdx ? " active" : ""}" style="border:1px solid var(--line)" data-prod-part="${idx}" type="button">${escHtml(pt.name)}</button>`).join("")}
        </div>
        <div style="display:flex;flex-direction:column;gap:5px">
          ${(part.rounds || []).map((rd, i) => {
            const vObj = rd.videoId ? STITCH_VIDEOS.find((v) => v.id === rd.videoId) : null;
            return `<button class="lyric-line${i === p.curPreviewRound ? " cur" : ""}" data-prev-round="${i}" aria-pressed="${i === p.curPreviewRound}" type="button">
              <div style="display:flex;justify-content:space-between;gap:4px">
                <strong>${escHtml(rd.r)}</strong>
                <span>${vObj ? "▶ 针法视频 · " : ""}${rd.sts} 针</span>
              </div>
              <div>${escHtml(rd.text)}</div>
              ${rd.note ? `<div style="font-size:var(--fs-xs);opacity:0.88;margin-top:2px">提示：${escHtml(rd.note)}</div>` : ""}
            </button>`;
          }).join("")}
        </div>
        <div style="margin-top:auto;display:flex;gap:5px">
          <button class="btn btn-soft btn-xs" style="flex:1" ${curVid ? "" : "disabled"} data-say="本圈短视频：${escHtml(curVid ? curVid.title : "本圈无视频")}（零音频焦点抢占）" type="button">${curVid ? `▶ ${escHtml(curVid.title.slice(0, 8))}` : "本圈无视频"}</button>
          <button class="btn btn-primary btn-xs" style="flex:1" data-next-round type="button">下一圈 ✓</button>
        </div>
      </div>
    `;
  }
  return `
    <div class="phone-nav"><span>←</span><span>天真市集（买家视角）</span><span>···</span></div>
    <div class="phone-body">
      <div style="height:122px;border-radius:10px;background:linear-gradient(145deg,#EBF0F8,#DCE4F2);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;color:var(--brand-dark)">
        <span class="badge ${p.isZeroProfitSku ? "b-ok" : "b-brand"}">${p.isZeroProfitSku ? "无利润公开账目专款" : "主图 1:1 实拍封面"}</span>
        <strong style="font-size:var(--fs-sm)">${escHtml(p.skuCode)}</strong>
      </div>
      <div>
        <div style="font-size:var(--fs-xl);font-weight:700;color:var(--brand)" class="tabular">¥${Number(p.priceYuan || 0).toFixed(2)}</div>
        <div style="font-size:var(--fs-sm);font-weight:600;margin-top:2px;line-height:1.38">${escHtml(p.title)}</div>
      </div>
      <div style="display:flex;gap:4px;flex-wrap:wrap">
        <span class="badge b-muted">${String(p.shipMode).startsWith("presale") ? "纯手工预售 5 天发" : "48h 现货直发"}</span>
        ${p.enableCustom ? `<span class="badge b-warn">直绣字母 +¥${p.customExtraYuan}</span>` : ""}
        ${p.isZeroProfitSku ? `<span class="badge b-ok">公开透明账目</span>` : ""}
        ${p.isCreatorCollab && p.creatorName ? `<span class="badge b-brand">联名：${escHtml(p.creatorName)}</span>` : ""}
      </div>
      ${p.isZeroProfitSku ? `
        <div class="transparent-box tabular">
          <strong>公开透明成本拆解（无利润专款）：</strong><br/>
          手艺人净工价 ¥${p.craftFeeYuan} · 毛线与辅料 ¥${Math.max(eco.materialCostWithWaste, Number(p.yarnPoolYuan || 0)).toFixed(1)} · 运费补贴 ¥${p.shipShareYuan} · 通道费 ¥${eco.platformFee.toFixed(1)}
        </div>
      ` : `
        <div style="background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 9px;font-size:var(--fs-xs);color:var(--ink-mid);line-height:1.45">
          手艺人纯手工制作 · 随袋附工号护照卡 · 配色：${selectedYarnObjs.map((y) => escHtml(y.name)).join(" / ") || "基础配色"}
        </div>
      `}
      <button class="btn btn-ok btn-sm" style="margin-top:auto;width:100%" type="button">微信立即支付 ¥${p.priceYuan}</button>
    </div>
  `;
}

export function patchProductDerivedUI() {
  const p = STATE.prod;
  const eco = calcProductEconomics();
  const bLen = byteLen(p.title);
  const hits = FORBIDDEN_TITLE_WORDS.filter((w) => String(p.title || "").includes(w));
  const titleOk = bLen >= 15 && bLen <= 60 && hits.length === 0;

  const badge = document.getElementById("titleByteBadge");
  if (badge) {
    badge.className = `badge ${titleOk ? "b-ok" : "b-err"} tabular`;
    badge.textContent = hits.length ? `含禁用词：${hits.join("、")}` : `${bLen} / 60 字节`;
  }
  const yarnBadge = document.getElementById("yarnCostBadge");
  if (yarnBadge) {
    yarnBadge.className = `badge ${eco.yarnPoolDeficit ? "b-err" : "b-brand"} tabular`;
    yarnBadge.textContent = `线费 ¥${eco.rawYarnCost.toFixed(2)} · 含损耗 ¥${eco.materialCostWithWaste.toFixed(2)}`;
  }
  const guardMount = document.getElementById("yarnPoolGuardMount");
  const hasOutOfStock = eco.outOfStockYarns.length > 0;
  if (guardMount) {
    const notes = [];
    if (hasOutOfStock) {
      notes.push(`<div class="guard-note" role="alert">包含已断色毛线（${escHtml(eco.outOfStockYarns.join("、"))}），请先取消勾选或去「毛线断色」恢复后再上架。</div>`);
    }
    if (eco.yarnPoolDeficit) {
      notes.push(`<div class="guard-note" role="alert">毛线补贴（¥${Number(p.yarnPoolYuan || 0).toFixed(2)}）低于实际用线成本（¥${eco.materialCostWithWaste.toFixed(2)}），请调高毛线补贴。</div>`);
    }
    guardMount.innerHTML = notes.join("");
  }
  const pubAllBtn = document.getElementById("btnProdPubAll");
  const pubMiniBtn = document.getElementById("btnProdPubMini");
  const dlXlsxBtn = document.getElementById("btnProdDownloadXlsx");
  const publishBlocked = eco.yarnPoolDeficit || hasOutOfStock || !titleOk;
  if (pubAllBtn) pubAllBtn.disabled = publishBlocked;
  if (pubMiniBtn) pubMiniBtn.disabled = publishBlocked;
  if (dlXlsxBtn) dlXlsxBtn.disabled = publishBlocked;

  const marginBar = document.getElementById("marginBarMount");
  if (marginBar) {
    const lowWarn = !p.isZeroProfitSku && eco.marginPct < 20;
    marginBar.innerHTML = `
      <strong style="color:${lowWarn || eco.yarnPoolDeficit ? "var(--err)" : "var(--ok)"}">${p.isZeroProfitSku ? `零利润款结余 ¥${eco.netProfit.toFixed(2)}` : `每件毛利 ¥${eco.netProfit.toFixed(2)}（${eco.marginPct.toFixed(1)}%）`}</strong>
      <span class="q-sub">工钱 ¥${p.craftFeeYuan} · 线费 ¥${p.yarnPoolYuan} · 运费 ¥${p.shipShareYuan} · 辅料 ¥${p.accessoryYuan}</span>
    `;
  }
  const previewMount = document.getElementById("phonePreviewMount") || document.getElementById("phonePreviewBody");
  if (previewMount && (!document.getElementById("phonePreviewModal") || document.getElementById("phonePreviewModal").open)) {
    previewMount.innerHTML = `<div class="phone-frame" style="margin:0 auto">${renderPhonePreviewHtml()}</div>`;
  }
}

function renderUnauthedCard() {
  return `<main class="col-center"><div class="secondary-wrap"><div class="card" style="align-items:center;text-align:center;padding:36px 20px">
    <span class="badge b-warn">尚未登录运营后台</span>
    <h2 style="margin:6px 0 0;font-size:var(--fs-lg)">请点击右上角「未登录」输入运营口令鉴权</h2>
    <p class="q-sub" style="margin:4px 0 0">支持直连本地开发服或正式 CloudBase HTTP 网关。</p>
    <button class="btn btn-primary btn-sm" id="btnOpenAuthInline" type="button" style="margin-top:8px">打开运营登录弹窗</button>
  </div></div></main>`;
}

function plainAddrSyncLabel(state) {
  if (state === "synced") return "地址已同步";
  if (state === "dirty_addr_changed") return "地址待更新";
  if (state === "pending_add") return "待登记地址";
  if (state === "cold_evicted") return "很久没接单";
  return state || "待核对";
}

function renderAutopilotBanner() {
  const rs = readyStats();
  const shipPolicy = getSettingsDefaults().doudian.shipPolicy;
  const nextShipLabel = shipPolicy === "dual" ? "10:30 / 15:30" : shipPolicy === "single" ? "15:30" : "仅手动";
  const wsSnap = STATE.wsSnapshot || null;
  const riskPaused = wsSnap?.riskPaused || null;
  const riskExportUrl = riskPaused?.exportPageUrl && isValidHttpUrl(riskPaused.exportPageUrl) ? String(riskPaused.exportPageUrl).trim() : "";
  const frontierOnline = Boolean(wsSnap?.frontierStatus?.installed && wsSnap?.frontierStatus?.wsReadyState === 1);
  const currentSyncMode =
    wsSnap?.config?.syncMode === "page_json" || wsSnap?.config?.syncMode === "scheduled_csv"
      ? wsSnap.config.syncMode
      : "auto";
  const autoOn = wsSnap?.config?.autopilotEnabled !== false;
  const wsRunning = Boolean(wsSnap?.running);
  const wsTaskText = wsSnap?.currentTaskText || "";
  const openCnt = STATE.tasks.length + (Array.isArray(wsSnap?.exceptions) ? wsSnap.exceptions.length : 0);
  const coolingCnt = (STATE.overview?.coolingOrders || []).length;
  const recon = STATE.overview?.latestReconcileStatus;
  const reconOk = !recon || (recon.ok === true && Number(recon.mismatchCount ?? 0) === 0);
  const ld = wsSnap?.lastDispatch;
  const blockedList = Array.isArray(ld?.details) ? ld.details.filter((d) => d.outcome === "blocked") : [];
  const retryIds = [...new Set(blockedList.map((d) => d.weaverId).filter(Boolean))];

  const isRed = Boolean(riskPaused);
  const isGreen = !isRed && autoOn && STATE.wsOnline && openCnt === 0 && reconOk;
  const bannerStateCls = isRed ? "state-red" : isGreen ? "state-green" : "";
  const orbCls = isRed ? "is-red" : (!autoOn || !STATE.wsOnline || openCnt > 0 || !reconOk) ? "is-yellow" : "is-green";

  let headline = `自动运行中 · ${openCnt} 件事等你点`;
  if (isRed) headline = "抖店需要验证，自动发件已暂停";
  else if (!STATE.wsOnline) headline = openCnt > 0 ? `本机助手未连接 · ${openCnt} 件事待处理` : "本机助手未连接";
  else if (!autoOn) headline = "已暂停自动运行";
  else if (openCnt === 0) headline = "自动运行中 · 没事需要处理";

  const weaverQuickHtml = STATE.showWeaverRows ? `
    <div style="border-top:1px solid var(--line);padding-top:10px;display:flex;flex-direction:column;gap:6px">
      ${rs.list.length ? rs.list.map((w) => `
        <div class="row-item" style="padding:8px 10px">
          <div>
            <strong>${escHtml(w.name)}</strong>（${w.pkgs} 包）
            <span class="badge ${w.mixRiskCls}" style="margin-left:4px">${escHtml(w.mixRisk)}</span>
          </div>
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            <button class="copy-pill" data-copy-inline="${escHtml(w.orderNos.join(","))}" type="button">复制单号</button>
            <button class="btn ${STATE.wsOnline ? "btn-soft" : "btn-warn"} btn-xs" data-ship-weaver="${escHtml(w.weaverId)}" type="button">${STATE.wsOnline ? "单发" : "手工发"}</button>
          </div>
        </div>
      `).join("") : `<div class="q-sub">当前没有待发包裹</div>`}
    </div>` : "";

  return `
    <section class="auto-banner ${bannerStateCls}" id="dispatchCard" aria-label="自动运行状态">
      <div class="auto-banner-row">
        <div style="display:flex;align-items:flex-start;gap:14px;min-width:0;flex:1">
          <span class="status-orb ${orbCls}" aria-hidden="true"></span>
          <div style="min-width:0;display:flex;flex-direction:column;gap:6px">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <h1 class="type-title">${escHtml(headline)}</h1>
              ${frontierOnline ? `<span class="badge b-ok" id="wsFrontierBadge">实时推送在线</span>` : ""}
            </div>
            <div class="banner-metrics tabular">
              <span>下次发件 <strong>${escHtml(nextShipLabel)}</strong></span>
              <span>待发 <strong>${rs.totalPkgs}</strong></span>
              ${wsSnap?.lastOrderPull ? `<span>拉单 <strong>${Number(wsSnap.lastOrderPull.ordersCount || 0)}</strong></span>` : ""}
              ${coolingCnt > 0 ? `<button class="copy-pill" data-open-cooling type="button">待派 ${coolingCnt}</button>` : ""}
              <span>对账 <strong style="color:${reconOk ? "var(--ok)" : "var(--err)"}">${reconOk ? "平账" : "有差"}</strong></span>
            </div>
          </div>
        </div>

        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex-shrink:0">
          ${wsRunning ? `<span class="badge b-brand">执行中</span><button class="btn btn-ghost tap-btn" id="btnWsStopNow" type="button">停止</button>` : ""}
          ${rs.totalPkgs > 0 ? `<button class="btn btn-primary tap-btn" data-wave="dispatch_all" type="button">${STATE.wsOnline ? `现在发件（${rs.totalPkgs}）` : `手工发件（${rs.totalPkgs}）`}</button>` : ""}
          ${STATE.wsOnline ? `<button class="btn btn-ghost tap-btn" data-ws-action="toggle-auto" type="button">${autoOn ? "暂停自动" : "恢复自动"}</button>` : ""}
          <div class="manual-menu-wrap">
            <button class="btn btn-ghost tap-btn" id="btnManualMenu" data-toggle-manual-menu aria-expanded="${STATE.manualMenuOpen ? "true" : "false"}" type="button">手动执行 <svg aria-hidden="true" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 4.5l3 3 3-3"/></svg></button>
            <div class="glass-popover" id="manualMenuPopover"${STATE.manualMenuOpen ? "" : " hidden"}>
              <button class="popover-item" data-wave="sync_all" ${!STATE.wsOnline ? "disabled" : ""} type="button"><span>现在拉单</span></button>
              <button class="popover-item" data-wave="dispatch_all" ${rs.totalPkgs === 0 ? "disabled" : ""} type="button"><span>现在发件</span><span class="tabular q-sub">${rs.totalPkgs} 包</span></button>
              <button class="popover-item" data-wave="reconcile" ${!STATE.wsOnline ? "disabled" : ""} type="button"><span>现在对账</span></button>
              ${rs.urgentPkgs > 0 ? `<button class="popover-item" data-wave="dispatch_urgent" type="button"><span>先发加急单</span><span class="badge b-err">${rs.urgentPkgs}</span></button>` : ""}
              ${retryIds.length > 0 && STATE.wsOnline ? `<button class="popover-item" data-wave="dispatch_blocked_retry" data-blocked-weavers="${escHtml(retryIds.join(","))}" type="button"><span>重发被拦 ${retryIds.length} 人</span></button>` : ""}
              <div class="popover-sep"></div>
              <button class="popover-item" data-tab="csv" style="color:var(--brand)" type="button"><span>导入订单表格</span></button>
              <details style="padding:2px 6px 4px">
                <summary class="q-sub" style="cursor:pointer;list-style:none;padding:4px 6px">更多工具 ▾</summary>
                <div style="display:flex;flex-direction:column;gap:4px;padding-top:4px">
                  <button class="popover-item" data-toggle-weavers type="button"><span>${STATE.showWeaverRows ? "收起按人发件" : "按织女单发"}</span><span class="q-sub">${rs.weavers}人</span></button>
                  <button class="popover-item" data-open-safestock type="button"><span>更新开播库存</span></button>
                  <div style="padding:4px 8px;display:flex;align-items:center;justify-content:space-between;gap:6px">
                    <label for="selWsSyncMode" class="q-sub">读取方式</label>
                    <select id="selWsSyncMode" data-ws-sync-mode style="height:28px;padding:0 6px;border:1px solid var(--line-strong);border-radius:8px;font-size:11px;background:var(--card);color:var(--ink)" ${!STATE.wsOnline ? "disabled" : ""}>
                      <option value="auto"${currentSyncMode === "auto" ? " selected" : ""}>自动</option>
                      <option value="page_json"${currentSyncMode === "page_json" ? " selected" : ""}>网页直读</option>
                      <option value="scheduled_csv"${currentSyncMode === "scheduled_csv" ? " selected" : ""}>定时表格</option>
                    </select>
                  </div>
                  <button class="popover-item" data-ws-action="scan-hotfolder" ${!STATE.wsOnline ? "disabled" : ""} type="button"><span>读取下载表格</span></button>
                  <button class="popover-item" data-ws-action="trigger-export" data-report-kind="orders" ${!STATE.wsOnline ? "disabled" : ""} type="button"><span>导出抖店订单表</span></button>
                </div>
              </details>
            </div>
          </div>
        </div>
      </div>

      ${riskPaused ? `<div class="guard-note" id="wsRiskPausedAlert" role="alert" style="margin:0;background:var(--err-soft);border:1px solid var(--err-line);color:var(--err);display:flex;flex-direction:column;gap:8px;border-radius:14px;padding:12px 14px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>抖店需要安全验证，发件已暂停</strong>
          <span class="badge b-err">RISK_PAUSED</span>
        </div>
        <div style="font-size:12px;line-height:1.5">${escHtml(riskPaused.reason || "去抖店页面过完验证后，系统会自动恢复或点下方按钮继续")}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          ${riskExportUrl ? `<a class="btn btn-danger btn-sm" href="${escHtml(riskExportUrl)}" target="_blank" rel="noopener noreferrer">去抖店过验证 ↗</a>` : ""}
          <button class="btn btn-primary btn-sm tap-btn" data-ws-action="resume-risk-pause" type="button">已完成验证，恢复自动巡航</button>
          <button class="btn btn-ghost btn-sm tap-btn" data-ws-action="probe-risk" type="button">检测是否已通过</button>
        </div>
      </div>` : ""}

      ${wsSnap?.lastOrderPull?.overflowWarning?.overflow ? `<div class="guard-note" style="margin:0;border-radius:14px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <span>单量已达网页读取负荷 ${Number(wsSnap.lastOrderPull.overflowWarning.utilizationPct || 100)}%，建议改用表格导入</span>
        <button class="btn btn-soft btn-xs" data-tab="csv" type="button">去导入表格</button>
      </div>` : ""}

      ${blockedList.length > 0 ? `<div style="border-radius:14px;padding:10px 14px;background:var(--warn-soft);border:1px solid var(--warn-line);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px">
        <span style="color:var(--warn)">上次发件成功 ${Number(ld?.dispatchedWeavers || 0)} 人，跳过 ${blockedList.length} 人（${escHtml(blockedList.slice(0, 2).map((d) => `${d.weaverNo || d.weaverId}：${d.reason || "地址或规则受阻"}`).join("；"))}）</span>
        ${retryIds.length > 0 && STATE.wsOnline ? `<button class="btn btn-warn btn-xs" data-wave="dispatch_blocked_retry" data-blocked-weavers="${escHtml(retryIds.join(","))}" type="button">只重发被跳过的 ${retryIds.length} 人</button>` : ""}
      </div>` : ""}

      ${weaverQuickHtml}
    </section>
  `;
}

function mapTaskCategory(task) {
  if (task.kind === "address_sync") return { key: "addr", label: "改地址" };
  if (task.kind === "review") return { key: "qc", label: "看照片" };
  if (task.kind === "aftersale" || task.kind === "mp_refund" || task.kind === "manual_hold") return { key: "refund", label: "退单拦截" };
  if (task.kind === "ticket" || task.kind === "ticket_alert") return { key: "chat", label: "买家客服" };
  if (task.kind === "funnel" || task.kind === "starter_kit") return { key: "recruit", label: "新人与发包" };
  return { key: "pay", label: "工资与签收" };
}

function getDedupedOpenTickets() {
  const alertTicketIds = new Set(
    (STATE.tasks || [])
      .filter((t) => t.kind === "ticket_alert" || t.kind === "ticket")
      .map((t) => String(t.raw?._id || t.id.replace(/^tkt:/, "")))
      .filter(Boolean),
  );
  return (STATE.tickets || []).filter((t) => t.status !== "resolved" && !alertTicketIds.has(String(t._id || "")));
}

function renderInboxView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const open = STATE.tasks;
  const wsSnap = STATE.wsSnapshot || null;
  const wsExceptions = Array.isArray(wsSnap?.exceptions) ? wsSnap.exceptions : [];
  const openTickets = getDedupedOpenTickets();
  const cur = open.find((t) => t.id === STATE.selectedId) || open[0] || null;
  if (cur && STATE.selectedId !== cur.id) STATE.selectedId = cur.id;

  const counts = { all: open.length + wsExceptions.length + openTickets.length };
  for (const t of open) {
    const c = mapTaskCategory(t).key;
    counts[c] = (counts[c] || 0) + 1;
  }
  if (wsExceptions.length) counts.alert = wsExceptions.length;
  if (openTickets.length) counts.chat = (counts.chat || 0) + openTickets.length;
  if (STATE.inboxFilter !== "all" && !counts[STATE.inboxFilter]) STATE.inboxFilter = "all";

  const filterDefs = [
    ["all", "全部"],
    ["alert", "助手提醒"],
    ["addr", "改地址"],
    ["qc", "看照片"],
    ["refund", "退单拦截"],
    ["chat", "买家客服"],
    ["recruit", "新人与发包"],
    ["pay", "工资与签收"],
  ].filter(([k]) => k === "all" || (counts[k] || 0) > 0);

  const filterHtml = counts.all > 0 ? `
    <div class="filter-pills" role="tablist" aria-label="按类别筛选待处理">
      ${filterDefs.map(([k, lbl]) => `
        <button class="filter-pill tap-btn${STATE.inboxFilter === k ? " active" : ""}" data-inbox-filter="${k}" role="tab" aria-selected="${STATE.inboxFilter === k ? "true" : "false"}" type="button">
          ${escHtml(lbl)} ${counts[k] || 0}
        </button>
      `).join("")}
    </div>` : "";

  const cards = [];

  if (STATE.inboxFilter === "all" || STATE.inboxFilter === "alert") {
    for (const ex of wsExceptions) {
      cards.push(`
        <article class="task-card">
          <div class="task-card-head">
            <span class="badge b-err">助手提醒</span>
            <h3 class="type-heading">${escHtml(ex.title || "需要核对")}</h3>
            ${ex.evidenceCopy ? `<button class="copy-pill" data-copy-inline="${escHtml(ex.evidenceCopy)}" type="button">复制详情</button>` : ""}
          </div>
          <div class="task-card-info">${escHtml(ex.detail || "")}</div>
          <div class="task-card-actions">
            <button class="btn btn-primary btn-sm tap-btn" data-resolve-ws-exc="${escHtml(ex.id)}" type="button">知道了</button>
          </div>
        </article>
      `);
    }
  }

  for (const t of open) {
    const catInfo = mapTaskCategory(t);
    if (STATE.inboxFilter !== "all" && STATE.inboxFilter !== catInfo.key) continue;
    const isSel = STATE.selectedId === t.id;
    const defectCount = isSel && t.rejectChips ? STATE.rejectChips.size : 0;
    const copyVal = t.addrSmartText || t.raw?.externalOrderIds?.[0] || t.raw?.trackingNo || "";
    const copyLbl = t.kind === "aftersale"
      ? (t.raw?.trackingNo ? `单号 ${t.raw.trackingNo}` : "复制话术")
      : t.addrSmartText
        ? "复制地址"
        : (t.raw?.trackingNo ? `单号 ${t.raw.trackingNo}` : "复制单号");

    const photoStrip = t.photos ? `
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
        <button class="btn btn-ghost btn-xs tap-btn" data-zoom-idx="0" data-zoom-task="${escHtml(t.id)}" type="button">看大图对比</button>
        ${(t.rejectChips || []).slice(0, 4).map((r) => `
          <button class="btn ${isSel && STATE.rejectChips.has(r) ? "btn-err" : "btn-ghost"} btn-xs tap-btn" style="${isSel && STATE.rejectChips.has(r) ? "" : "font-weight:400"}" data-chip-task="${escHtml(t.id)}" data-chip="${escHtml(r)}" type="button">${escHtml(r)}</button>
        `).join("")}
      </div>` : "";

    const kitTrackVal = STATE.kitTrackingById?.[t.id] ?? "";
    const kitTrackErr = STATE.kitTrackErrorById?.[t.id] ?? "";
    const kitInputId = `kitTrack_${t.id}`;
    const kitErrId = `kitTrackErr_${t.id}`;
    const kitInput = t.kind === "starter_kit" ? `
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <label for="${escHtml(kitInputId)}" class="sr-only">快递单号</label>
        <input id="${escHtml(kitInputId)}" data-kit-track="${escHtml(t.id)}" class="grouped-input" style="max-width:240px" value="${escHtml(kitTrackVal)}" placeholder="填快递单号，如 ZT7580098877" />
        ${kitTrackErr ? `<span class="field-err" id="${escHtml(kitErrId)}" role="alert">${escHtml(kitTrackErr)}</span>` : ""}
      </div>` : "";

    const selfShipYuan = fenToInputYuan(getSettingsDefaults().entity.selfShipReimbFen);
    const pickupChoice = t.pickupChoice ? `
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <label class="radio-card${t.pickupChoice === "auto_pickup" ? " selected" : ""}" style="flex:1;min-width:190px">
          <input type="radio" name="pickup_${escHtml(t.id)}" value="auto_pickup" data-task-pickup="${escHtml(t.raw.userId)}" ${t.pickupChoice === "auto_pickup" ? "checked" : ""} />
          <div><strong>快递可上门取件</strong><div class="q-sub">发抖店订单</div></div>
        </label>
        <label class="radio-card${t.pickupChoice === "self_dropoff" ? " selected" : ""}" style="flex:1;min-width:190px">
          <input type="radio" name="pickup_${escHtml(t.id)}" value="self_dropoff" data-task-pickup="${escHtml(t.raw.userId)}" ${t.pickupChoice === "self_dropoff" ? "checked" : ""} />
          <div><strong>自己去网点寄</strong><div class="q-sub">每单补 ¥${escHtml(selfShipYuan)} 运费</div></div>
        </label>
      </div>` : "";

    const primaryLocked = defectCount > 0 || Boolean(t.missingSendAddr);
    const useAutofillPrimary = t.kind === "address_sync" && STATE.wsOnline && !t.missingSendAddr;
    const moreItems = [];
    if (useAutofillPrimary) {
      moreItems.push(`<button class="popover-item" data-resolve="${escHtml(t.id)}" type="button">抖店已改好，标记完成</button>`);
    }
    if (t.secondaryLabel) {
      moreItems.push(`<button class="popover-item" data-secondary="${escHtml(t.id)}" type="button">${escHtml(t.secondaryLabel)}</button>`);
    }
    if (t.hasRetakeBtn) {
      moreItems.push(`<button class="popover-item" data-retake="${escHtml(t.id)}" type="button">退回重拍照片</button>`);
    }
    if (t.hasStationReturnBtn) {
      moreItems.push(`<button class="popover-item" data-as-station-inbox="${escHtml(t.raw.packageId)}" type="button">改退回余货站（先付 50%）</button>`);
    }
    if (t.kind === "aftersale") {
      moreItems.push(`<button class="popover-item" data-open-aftersales type="button">去售后详情页</button>`);
    }
    if (t.kind === "address_sync") {
      moreItems.push(`<button class="popover-item" data-settings-sec="weaver" type="button">去织女名册查看</button>`);
    }

    cards.push(`
      <article class="task-card">
        <div class="task-card-head">
          <span class="task-tag-pill">${escHtml(catInfo.label)}</span>
          <h3 class="type-heading">${escHtml(t.title)}</h3>
          ${copyVal ? `<button class="copy-pill tap-btn" data-copy-inline="${escHtml(copyVal)}" type="button">${escHtml(copyLbl)}</button>` : ""}
        </div>
        <div class="task-card-info">${escHtml(t.sub || "")}${t.missingSendAddr ? " · 织女还没在小程序填发货地址" : ""}</div>
        ${photoStrip}
        ${kitInput}
        ${pickupChoice}
        <div class="task-card-actions">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            ${useAutofillPrimary
              ? `<button class="btn btn-primary tap-btn" data-inbox-autofill-addr="${escHtml(t.raw.userId)}" type="button">去抖店填地址</button><span class="q-sub">存完自动补发</span>`
              : `<button class="btn btn-primary tap-btn" data-resolve="${escHtml(t.id)}" ${primaryLocked ? "disabled" : ""} type="button">${escHtml(t.primaryLabel)}</button>`}
            ${defectCount > 0 ? `<button class="btn btn-danger tap-btn" data-secondary="${escHtml(t.id)}" type="button">打回重做（${defectCount}）</button>` : ""}
          </div>
          ${moreItems.length ? `<details class="card-more-details"><summary>更多</summary><div class="card-more-menu">${moreItems.join("")}</div></details>` : ""}
        </div>
      </article>
    `);
  }

  if (STATE.inboxFilter === "all" || STATE.inboxFilter === "chat") {
    for (const tk of openTickets.slice(0, 6)) {
      const lastMsg = (tk.messages || []).slice(-1)[0]?.text || tk.summary || "等待回复";
      cards.push(`
        <article class="task-card">
          <div class="task-card-head">
            <span class="badge b-warn">买家客服</span>
            <h3 class="type-heading">${escHtml(tk.senderName || tk.weaverName || tk.title || "待回复消息")}</h3>
          </div>
          <div class="task-card-info">${escHtml(lastMsg)}</div>
          <div class="task-card-actions">
            <button class="btn btn-primary btn-sm tap-btn" data-open-ticket="${escHtml(tk._id)}" type="button">去回复</button>
          </div>
        </article>
      `);
    }
  }

  const wsLogs = (wsSnap?.recentLogs || []).slice(0, 12).map((l) => ({ t: formatCstDateTime(l.ts).slice(11), txt: l.text }));
  const doneLogs = STATE.resolvedToday.slice(0, 8).map((d) => ({ t: "本次", txt: `${d.title} · ${d.doneText}` }));
  const mergedLogs = [...STATE.logs, ...doneLogs, ...wsLogs].slice(0, 20);

  return `
    <div class="page-wrap">
      ${renderAutopilotBanner()}
      ${filterHtml}
      ${cards.length ? `<div class="task-cards-stack">${cards.join("")}</div>` : `
        <div class="zen-empty-card">
          <div class="zen-check-ring" aria-hidden="true">✓</div>
          <div class="type-heading">今天的事都处理完了</div>
          <div class="q-sub">系统会继续自动发件和对账，有新情况会弹窗提醒你</div>
          <div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap;justify-content:center">
            <button class="btn btn-ghost btn-sm tap-btn" data-refresh-overview type="button">刷新状态</button>
            <button class="btn btn-ghost btn-sm tap-btn" data-tab="product" type="button">去产品管理</button>
          </div>
        </div>
      `}
      <details class="auto-log-fold">
        <summary>
          <span style="display:inline-flex;align-items:center;gap:8px">
            <span style="width:8px;height:8px;border-radius:50%;background:var(--ok);display:inline-block" aria-hidden="true"></span>
            <span>今天自动与操作记录（<strong class="tabular">${mergedLogs.length}</strong> 条）</span>
          </span>
          <span class="q-sub">查看记录 ▾</span>
        </summary>
        <div class="auto-log-list tabular">
          ${mergedLogs.length
            ? mergedLogs.map((l) => `<div class="auto-log-row"><span style="color:var(--ink-sub);font-family:monospace;flex-shrink:0">${escHtml(l.t)}</span><span>${escHtml(l.txt)}</span></div>`).join("")
            : `<div class="auto-log-row"><span class="q-sub">今天还没有记录</span></div>`}
        </div>
      </details>
    </div>
  `;
}

function renderAftersaleKanbanView() {
  const ov = STATE.overview || {};
  const cases = Array.isArray(ov.aftersaleCases) ? ov.aftersaleCases : [];
  const stationItems = Array.isArray(ov.returnStationItems) ? ov.returnStationItems : [];
  const pendingRefunds = Array.isArray(ov.pendingRefunds) ? ov.pendingRefunds : [];
  const filter = STATE.aftersaleFilter || "all";

  const STAGE_META = {
    pending_review: { label: "待审冻结", badge: "b-warn", hint: "冻结派单与寄件，买家撤回自动解冻" },
    cancel_pickup_pending: { label: "待撤快递", badge: "b-err", hint: "助手自动取消在线寄件，或手动确认转余货" },
    in_transit_intercept: { label: "在途拦截", badge: "b-err", hint: "已冻结7天结算，三路收口防人财两空" },
    signed_return_pending: { label: "签收退货", badge: "b-warn", hint: "已冻结7天结算，等待退回站点验收" },
  };
  const counts = {
    all: cases.length + stationItems.length + pendingRefunds.length,
    pending_review: cases.filter((c) => c.aftersaleState === "pending_review").length,
    cancel_pickup_pending: cases.filter((c) => c.aftersaleState === "cancel_pickup_pending").length,
    in_transit_intercept: cases.filter((c) => c.aftersaleState === "in_transit_intercept").length,
    signed_return_pending: cases.filter((c) => c.aftersaleState === "signed_return_pending").length,
    station_and_mp: stationItems.length + pendingRefunds.length,
  };
  const visibleCases = filter === "station_and_mp"
    ? []
    : cases.filter((c) => filter === "all" || c.aftersaleState === filter);
  const showStationAndMp = filter === "all" || filter === "station_and_mp";

  return `<div class="secondary-wrap" style="padding:0">
    <div class="card" style="gap:10px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div>
          <strong style="font-size:var(--fs-md)">全阶段售后与退货看板</strong>
          <div class="q-sub">覆盖未发货待审冻结、已预约待撤快递、已揽收在途拦截、签收7天退货与站点待重售</div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${[
            ["all", `全部 (${counts.all})`],
            ["pending_review", `待审冻结 (${counts.pending_review})`],
            ["cancel_pickup_pending", `待撤快递 (${counts.cancel_pickup_pending})`],
            ["in_transit_intercept", `在途拦截 (${counts.in_transit_intercept})`],
            ["signed_return_pending", `签收退货 (${counts.signed_return_pending})`],
            ["station_and_mp", `站点与小程序 (${counts.station_and_mp})`],
          ].map(([k, lbl]) => `<button class="seg-btn${filter === k ? " active" : ""}" style="border:1px solid var(--line);background:${filter === k ? "var(--brand-soft)" : "var(--bg)"}" data-as-filter="${k}" type="button">${lbl}</button>`).join("")}
        </div>
      </div>

      ${visibleCases.length === 0 && (!showStationAndMp || (stationItems.length === 0 && pendingRefunds.length === 0)) ? `
        <div style="padding:28px 16px;text-align:center;color:var(--ink-sub);font-size:var(--fs-sm)">当前筛选下没有待处理售后或退货案件。</div>
      ` : ""}

      ${visibleCases.map((c) => {
        const meta = STAGE_META[c.aftersaleState] || { label: c.aftersaleState, badge: "b-muted", hint: "" };
        const extList = (c.externalOrderIds || []).join(" / ") || c.packageId;
        const contactParts = [
          c.trackingNo ? `运单 ${c.trackingNo}` : "",
          c.courierName ? `快递员 ${c.courierName}` : "",
          c.courierPhone || "",
          c.stationPhone ? `网点 ${c.stationPhone}` : "",
        ].filter(Boolean);
        return `<div class="sub-panel" style="display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <span class="badge ${meta.badge}">${escHtml(meta.label)}</span>
              <span class="badge b-muted">${escHtml(c.status)}</span>
              <strong>${escHtml(c.skuSummary || c.packageId)}</strong>
              <span class="q-sub mono-code">${escHtml(c.packageId)}</span>
            </div>
            <span class="q-sub">${c.weaverNo ? `织女 ${escHtml(c.weaverNo)}` : "未派织女"} · 工价 ¥${fenToYuan(c.craftFeeFen || 0)}</span>
          </div>
          <div class="q-sub">外部单号：${escHtml(extList)}${contactParts.length ? ` · ${escHtml(contactParts.join(" · "))}` : ""}</div>
          ${c.aftersaleNote ? `<div class="q-sub" style="color:var(--ink-mid)">说明：${escHtml(c.aftersaleNote)}</div>` : ""}
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            <input id="asTrack_${escHtml(c.packageId)}" style="width:210px;padding:4px 8px;border:1px solid var(--line-strong);border-radius:6px;font-size:var(--fs-xs)" placeholder="登记买家退回运单号…" value="${escHtml(c.aftersaleReturnTrackingNo || "")}" />
            <button class="btn btn-ghost btn-xs" data-as-save-track="${escHtml(c.packageId)}" type="button">保存退回单号</button>
            ${c.safeProofText ? `<button class="btn btn-soft btn-xs" data-copy-txt="${escHtml(c.safeProofText)}" data-copy-lbl="无敏举证话术" type="button">复制无敏话术</button>` : ""}
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;padding-top:6px;border-top:1px solid var(--line)">
            ${c.aftersaleState === "pending_review" ? `
              <button class="btn btn-primary btn-xs" data-as-confirm-refund="${escHtml(c.packageId)}" type="button">确认已退单（按阶段止损）</button>
              <button class="btn btn-soft btn-xs" data-as-release="${escHtml(c.packageId)}" type="button">买家撤回 / 解除冻结</button>
            ` : ""}
            ${c.aftersaleState === "cancel_pickup_pending" ? `
              <button class="btn btn-primary btn-xs" data-as-pickup-outcome="cancelled" data-as-pkg="${escHtml(c.packageId)}" type="button">确认已撤件（转余货）</button>
              <button class="btn btn-danger btn-xs" data-as-pickup-outcome="already_picked_up" data-as-pkg="${escHtml(c.packageId)}" type="button">已被揽收 → 转在途拦截</button>
            ` : ""}
            ${c.aftersaleState === "in_transit_intercept" ? `
              <button class="btn btn-primary btn-xs" data-as-transit-outcome="return_to_weaver_stock" data-as-pkg="${escHtml(c.packageId)}" type="button">拦截退回织女余货</button>
              <button class="btn btn-warn btn-xs" data-as-transit-outcome="return_to_station" data-as-pkg="${escHtml(c.packageId)}" type="button">改退平台站点（50%预付）</button>
              <button class="btn btn-ghost btn-xs" data-as-transit-outcome="failed_to_signed_return" data-as-pkg="${escHtml(c.packageId)}" type="button">拦截失败 → 签收退货</button>
              <button class="btn btn-danger btn-xs" data-as-loss="${escHtml(c.packageId)}" type="button">快递丢件立项</button>
            ` : ""}
            ${c.aftersaleState === "signed_return_pending" ? `
              <button class="btn btn-primary btn-xs" data-as-return-station="${escHtml(c.packageId)}" type="button">登记退货到站（50%预付）</button>
              <button class="btn btn-danger btn-xs" data-as-loss="${escHtml(c.packageId)}" type="button">快递丢件立项</button>
              <button class="btn btn-soft btn-xs" data-as-release="${escHtml(c.packageId)}" type="button">解除冻结（恢复结算）</button>
            ` : ""}
          </div>
        </div>`;
      }).join("")}

      ${showStationAndMp && pendingRefunds.length > 0 ? `
        <div class="sec-lbl" style="margin-top:4px"><span>小程序待审退款 (${pendingRefunds.length})</span><span class="badge b-err">待人工拍板</span></div>
        ${pendingRefunds.map((rf) => `
          <div class="row-item" style="justify-content:space-between;flex-wrap:wrap;gap:8px">
            <div>
              <strong>${escHtml(rf._id)} · ¥${fenToYuan(rf.amountFen || 0)}</strong>
              <div class="q-sub">订单 ${escHtml(rf.orderId)} · 包裹 ${escHtml(rf.packageId)} · ${escHtml(rf.trigger)} · ${escHtml(rf.reason || "")}</div>
            </div>
            <div style="display:flex;gap:6px">
              <button class="btn btn-primary btn-xs" data-mp-refund-act="approve" data-mp-refund-id="${escHtml(rf._id)}" type="button">同意退款</button>
              <button class="btn btn-danger btn-xs" data-mp-refund-act="reject" data-mp-refund-id="${escHtml(rf._id)}" type="button">驳回</button>
            </div>
          </div>
        `).join("")}
      ` : ""}

      ${showStationAndMp && stationItems.length > 0 ? `
        <div class="sec-lbl" style="margin-top:4px"><span>平台退货站点待重售 (${stationItems.length})</span><span class="badge b-brand">已付50% · 重售后补尾款</span></div>
        ${stationItems.map((it) => `
          <div class="row-item" style="justify-content:space-between;flex-wrap:wrap;gap:8px">
            <div>
              <strong>退款单 ${escHtml(it._id)} · 包裹 ${escHtml(it.packageId)}</strong>
              <div class="q-sub">已预付 ¥${fenToYuan(it.returnAdvanceFen || 0)} · 待补尾款 ¥${fenToYuan(it.returnBalanceFen || 0)} · 状态 ${escHtml(it.returnStationStatus || "pending_resale")}</div>
            </div>
            <button class="btn btn-soft btn-xs" data-tab="finance" type="button">去财务页核销重售尾款 →</button>
          </div>
        `).join("")}
      ` : ""}
    </div>
  </div>`;
}

function renderCsView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const tickets = STATE.tickets || [];
  const ov = STATE.overview || {};
  const aftersaleTotal = (ov.aftersaleCases?.length || 0) + (ov.returnStationItems?.length || 0) + (ov.pendingRefunds?.length || 0);
  const modeBar = `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;flex-wrap:wrap">
    <div style="display:flex;gap:6px">
      <button class="seg-btn${STATE.csViewMode !== "aftersales" ? " active" : ""}" style="border:1px solid var(--line);background:${STATE.csViewMode !== "aftersales" ? "var(--brand-soft)" : "var(--bg)"}" data-cs-mode="tickets" type="button">工单沟通 (${tickets.length})</button>
      <button class="seg-btn${STATE.csViewMode === "aftersales" ? " active" : ""}" style="border:1px solid var(--line);background:${STATE.csViewMode === "aftersales" ? "var(--brand-soft)" : "var(--bg)"}" data-cs-mode="aftersales" type="button">售后退货看板 (${aftersaleTotal})</button>
    </div>
    <button class="btn btn-ghost btn-xs" data-refresh-overview type="button">刷新售后状态</button>
  </div>`;
  if (STATE.csViewMode === "aftersales") {
    return `<div style="display:flex;flex-direction:column;height:100%;overflow:auto">${modeBar}${renderAftersaleKanbanView()}</div>`;
  }
  const TICKET_TYPE_LABELS = {
    order_issue: "订单异常",
    after_sale: "售后咨询",
    yarn_issue: "毛线申领",
    pattern_bug: "图解反馈",
    other: "常规工单",
  };
  const filtered = tickets.filter((t) => {
    if (STATE.csFilter === "all") return true;
    if (STATE.csFilter === "weaver") return t.role === "weaver";
    if (STATE.csFilter === "wechat") return t.role === "buyer";
    return t.type === "order_issue" || Boolean(t.relatedId);
  });
  const cur = filtered.find((t) => t._id === STATE.csSelectedId) || filtered[0] || null;
  if (cur && STATE.csSelectedId !== cur._id) STATE.csSelectedId = cur._id;
  const quickReplies = [
    { label: "插入进度说明", text: "您好，您的手工定制件正在按排产队列制作中，质检合格后会第一时间安排发出。" },
    { label: "确认补寄耗材", text: "收到，已为您登记补寄专属袋码与封条，发出后小程序将同步运单号。" },
    { label: "已处理结案", text: "您反馈的问题已处理完毕，如有其他需要随时留言。" },
  ];

  return `<div style="display:flex;flex-direction:column;height:100%">${modeBar}<div class="cs-grid" style="flex:1;min-height:0">
    <aside class="pane-box" aria-label="客服会话列表">
      <div style="padding:8px 9px;border-bottom:1px solid var(--line);display:flex;gap:4px;flex-wrap:wrap">
        ${[["all", "全部"], ["weaver", "织女工单"], ["wechat", "微信买家"], ["douyin", "抖店联动"]].map(([k, lbl]) => `
          <button class="seg-btn${STATE.csFilter === k ? " active" : ""}" style="border:1px solid var(--line);background:${STATE.csFilter === k ? "var(--brand-soft)" : "var(--bg)"}" data-cs-f="${k}" type="button">${lbl}</button>
        `).join("")}
      </div>
      <div style="overflow-y:auto;flex:1">
        ${filtered.length ? filtered.map((t) => `
          <div class="q-item no-leading${cur && cur._id === t._id ? " active" : ""}">
            <button class="q-row-btn" data-cs-pick="${escHtml(t._id)}" aria-current="${cur && cur._id === t._id ? "true" : "false"}" type="button">
              <div style="display:flex;justify-content:space-between;gap:6px;margin-bottom:2px;width:100%">
                <span class="badge ${t.role === "weaver" ? "b-brand" : "b-ok"}">${t.role === "weaver" ? "织女工单" : "买家咨询"}</span>
                <span class="badge ${t.status === "resolved" ? "b-ok" : "b-err"}">${t.status === "resolved" ? "已结案" : "待处理"}</span>
              </div>
              <div class="q-title">${escHtml(t.userId || t._id)} · ${escHtml(TICKET_TYPE_LABELS[t.type] || t.type || "常规工单")}</div>
              <div class="q-sub">${escHtml(t.content || "")}</div>
            </button>
          </div>
        `).join("") : `<div style="padding:18px 12px;text-align:center;color:var(--ink-sub);font-size:var(--fs-xs)">当前无待处理工单，所有织女/买家工单已清空。</div>`}
      </div>
    </aside>

    <section class="pane-box cs-chat-wrap" aria-label="会话沟通区">
      ${cur ? `
        <div class="cs-head">
          <div>
            <strong style="font-size:var(--fs-md)">${escHtml(cur.userId || cur._id)}（${escHtml(cur._id)}）</strong>
            <div class="q-sub">创建于 ${escHtml(formatCstDateTime(cur.createdAt))} · 状态 ${escHtml(cur.status)}</div>
          </div>
          <span class="badge ${cur.status === "resolved" ? "b-ok" : "b-warn"}">${cur.status === "resolved" ? "已结案" : "处理中"}</span>
        </div>
        <div class="cs-messages">
          <div class="msg msg-in">
            <div class="msg-meta">${escHtml(cur.userId || "用户")} · ${escHtml(formatCstDateTime(cur.createdAt))}</div>
            <div>${escHtml(cur.content || "")}</div>
          </div>
          ${(cur.reply || cur.adminReply) ? `
            <div class="msg msg-out">
              <div class="msg-meta">运营回复 · ${escHtml(formatCstDateTime(cur.updatedAt))}</div>
              <div>${escHtml(cur.reply || cur.adminReply)}</div>
            </div>
          ` : ""}
        </div>
        <div class="cs-composer">
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            ${quickReplies.map((q, qi) => `<button class="btn btn-soft btn-xs" data-cs-quick="${escHtml(q.text)}" type="button">+ ${escHtml(q.label)}</button>`).join("")}
          </div>
          <div style="display:flex;gap:7px;align-items:flex-end">
            <label for="csInputBox" class="sr-only">客服回复输入框</label>
            <textarea id="csInputBox" rows="2" placeholder="输入回复内容并提交 admin.resolveTicket…" style="flex:1;padding:7px 9px;border:1px solid var(--line-strong);border-radius:7px;font-size:var(--fs-sm);color:var(--ink)">${escHtml(STATE.csDraft)}</textarea>
            <button class="btn btn-primary btn-sm" id="btnCsSend" type="button">回复并结案</button>
          </div>
        </div>
      ` : `<div style="padding:36px 20px;text-align:center;color:var(--ink-sub)">当前无活跃工单。你也可以在右侧输入抖店订单号进行无敏履约 X 光透视查询。</div>`}
    </section>

    <aside class="pane-box" style="padding:11px 12px;gap:8px" aria-label="订单履约透视卡">
      <div class="sec-lbl"><span>抖店订单 X 光履约透视</span><span class="badge b-muted">只读无敏</span></div>
      <div class="filter-bar">
        <input id="inpCsLookupOrder" style="flex:1" placeholder="输入抖店订单号查询…" />
        <button class="btn btn-soft btn-xs" id="btnCsLookupOrder" type="button">透视</button>
      </div>
      ${STATE.csLookupCard ? `
        <div class="row-item" style="flex-direction:column;align-items:flex-start;gap:3px"><span class="q-sub">查询结果</span><strong>${STATE.csLookupCard.found ? escHtml(STATE.csLookupCard.externalOrderId || "命中") : "未找到对应订单"}</strong></div>
        ${STATE.csLookupCard.found ? `
          <div class="row-item" style="flex-direction:column;align-items:flex-start;gap:3px"><span class="q-sub">包裹状态</span><strong style="color:var(--brand)">${escHtml(STATE.csLookupCard.packageStatus || "-")}</strong></div>
          <div class="row-item" style="flex-direction:column;align-items:flex-start;gap:3px"><span class="q-sub">匿名手艺人（无敏）</span><strong>${escHtml(STATE.csLookupCard.weaverRegion || "江浙沪")} · ${escHtml(STATE.csLookupCard.weaverNo || "待派")}</strong></div>
          <button class="btn btn-soft btn-sm" data-copy-txt="${escHtml(STATE.csLookupCard.safeProofText || `订单 ${STATE.csLookupCard.externalOrderId} 当前状态：${STATE.csLookupCard.packageStatus}`)}" data-copy-lbl="无敏举证话术" type="button">一键复制无敏举证</button>
        ` : ""}
      ` : `<div class="q-sub">输入抖店单号可即时查询真实钩织进度与无敏飞鸽举证话术（admin.lookupOrderFulfillmentCard）。</div>`}
      <button class="btn btn-ghost btn-sm" data-tab="settings" type="button">去系统配置补印袋码 →</button>
    </aside>
  </div></div>`;
}

function renderProductStudioView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const p = STATE.prod;
  const part = getActivePart();
  const eco = calcProductEconomics();
  const lib = getYarnLib();
  const outYarnCnt = lib.filter((y) => !y.active).length;
  const styles = STATE.studioAssets.styles || [];
  const bLen = byteLen(p.title);
  const hits = FORBIDDEN_TITLE_WORDS.filter((w) => String(p.title || "").includes(w));
  const titleOk = bLen >= 15 && bLen <= 60 && hits.length === 0;
  const selectedYarnObjs = Object.entries(p.selectedYarns || {}).map(([code, g]) => {
    const found = lib.find((y) => y.code === code);
    return { code, name: found?.name || code, supCode: found?.supCode || code, hex: found?.hex || "#CFD7E8", g };
  });
  const primaryYarn = selectedYarnObjs[0] || { code: lib[0]?.code || "YARN-WHITE-01", name: lib[0]?.name || "奶白", g: 20 };

  return `
    <div class="page-wrap">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div>
          <h1 class="type-title">产品管理</h1>
          <div class="q-sub tabular" style="margin-top:3px">共 ${styles.length} 款 · ${outYarnCnt > 0 ? `${outYarnCnt} 色毛线断货` : `${lib.length} 色毛线全有货`}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <button class="btn btn-card tap-btn" id="btnOpenYarnModal" type="button">
            <span>毛线断色</span>
            <span class="badge ${outYarnCnt > 0 ? "b-err" : "b-ok"} tabular">${outYarnCnt > 0 ? `${outYarnCnt} 断` : "全有货"}</span>
          </button>
          <button class="btn btn-card tap-btn" id="btnProdClone" type="button">复制当前款</button>
          <button class="btn btn-card tap-btn" style="border-color:var(--brand);color:var(--brand);font-weight:600" data-new-prod type="button">+ 新建商品</button>
        </div>
      </div>

      <div class="two-col-shell">
        <aside class="grouped-list" aria-label="商品清单">
          ${styles.length ? styles.map((st) => {
            const prodObj = (STATE.studioAssets.products || []).find((x) => x.skuCode === st._id);
            const active = STATE.activeProdKey === st._id;
            const firstYarn = Array.isArray(st.yarnBom) ? (st.yarnBom[0]?.yarnCode || "") : (Object.keys(st.yarnBom || {})[0] || "");
            const swatchHex = lib.find((y) => y.code === firstYarn)?.hex || "#CFD7E8";
            const isLive = prodObj?.status !== "draft" && prodObj?.status !== "inactive";
            return `
              <button class="prod-list-btn tap-btn${active ? " active" : ""}" data-load-prod="${escHtml(st._id)}" type="button">
                <span style="display:flex;align-items:center;gap:10px;min-width:0;flex:1">
                  <span class="yarn-swatch" style="background:${swatchHex}" aria-hidden="true"></span>
                  <span style="min-width:0;flex:1">
                    <strong style="display:block;font-size:14px;font-weight:600;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escHtml(prodObj?.title || st._id)}</strong>
                    <span class="q-sub tabular" style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px">售价 ¥${fenToInputYuan(prodObj?.priceFen || 0)} · 工钱 ¥${fenToInputYuan(st.craftFeeFen || 0)}</span>
                  </span>
                </span>
                <span class="badge ${isLive ? "b-ok" : "b-muted"}" style="flex-shrink:0">${isLive ? "在售" : "草稿"}</span>
              </button>
            `;
          }).join("") : `<div style="padding:20px;text-align:center" class="q-sub">暂无商品，点右上角「+ 新建商品」开始</div>`}
        </aside>

        <main style="display:flex;flex-direction:column;gap:16px;min-width:0">
          <!-- 1. 基本信息与定价 -->
          <div class="grouped-list">
            <div class="grouped-row">
              <label for="inpProdTitle" style="flex-shrink:0">商品名称</label>
              <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex:1;min-width:220px;max-width:340px">
                <input id="inpProdTitle" class="grouped-input" style="width:100%" value="${escHtml(p.title)}" placeholder="比如：泡泡花钥匙扣" />
                ${!titleOk ? `<span id="titleByteBadge" class="field-err tabular">${hits.length ? `含禁用词：${hits.join("、")}` : `需 15–60 字节（当前 ${bLen}）`}</span>` : `<span id="titleByteBadge" class="sr-only">${bLen} / 60 字节</span>`}
                <div class="field-err" id="prodNameError" role="alert"${STATE.prodNameError ? "" : " hidden"}>${escHtml(STATE.prodNameError || "")}</div>
              </div>
            </div>

            <div class="grouped-row" style="display:block">
              <div class="price-grid-3">
                <label style="display:flex;flex-direction:column;gap:5px">
                  <span class="q-sub">售价（元）</span>
                  <input id="inpProdPrice" class="grouped-input tabular" style="font-weight:600" type="number" inputmode="decimal" step="1" min="1" value="${p.priceYuan}" />
                </label>
                <label style="display:flex;flex-direction:column;gap:5px">
                  <span class="q-sub">织女工钱（元）</span>
                  <input id="inpProdCraft" class="grouped-input tabular" style="font-weight:600" type="number" inputmode="decimal" step="0.5" min="0" value="${p.craftFeeYuan}" />
                </label>
                <label style="display:flex;flex-direction:column;gap:5px">
                  <span class="q-sub">主用线量（克）</span>
                  <input id="yarnG_${escHtml(primaryYarn.code)}" class="grouped-input tabular" style="font-weight:600" type="number" inputmode="numeric" min="1" max="200" value="${primaryYarn.g}" data-yarn-g="${escHtml(primaryYarn.code)}" />
                </label>
              </div>
            </div>

            <div class="grouped-row" style="flex-direction:column;align-items:stretch;gap:10px">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                <span class="grouped-row-label">主用毛线颜色</span>
                <span id="yarnCostBadge" class="q-sub tabular">${escHtml(selectedYarnObjs.map((y) => y.name).join(" / "))} · 线费 ¥${eco.materialCostWithWaste.toFixed(2)}</span>
              </div>
              <div style="display:flex;flex-wrap:wrap;gap:7px">
                ${lib.map((y) => {
                  const on = y.code in (p.selectedYarns || {});
                  return `<button class="copy-pill tap-btn" style="${on ? "border-color:var(--brand);background:var(--brand-soft);color:var(--ink);font-weight:500" : ""}${!y.active ? ";opacity:0.45" : ""}" data-toggle-yarn="${escHtml(y.code)}" aria-pressed="${on}" type="button">
                    <span class="yarn-swatch" style="width:10px;height:10px;background:${y.hex}" aria-hidden="true"></span>
                    <span>${escHtml(y.name)}</span>
                  </button>`;
                }).join("")}
              </div>
              ${selectedYarnObjs.length > 1 ? `<div class="price-grid-3">
                ${selectedYarnObjs.slice(1).map((y) => `
                  <label style="display:flex;flex-direction:column;gap:4px">
                    <span class="q-sub">${escHtml(y.name)}（克）</span>
                    <input id="yarnG_${escHtml(y.code)}" class="grouped-input tabular" type="number" inputmode="numeric" min="1" max="200" value="${y.g}" data-yarn-g="${escHtml(y.code)}" />
                  </label>
                `).join("")}
              </div>` : ""}
              <div id="yarnPoolGuardMount">
                ${eco.outOfStockYarns.length > 0 ? `<div class="guard-note" role="alert">包含已断色毛线（${escHtml(eco.outOfStockYarns.join("、"))}），请取消勾选或去「毛线断色」恢复。</div>` : ""}
                ${eco.yarnPoolDeficit ? `<div class="guard-note" role="alert">毛线补贴（¥${Number(p.yarnPoolYuan || 0).toFixed(2)}）低于用线成本（¥${eco.materialCostWithWaste.toFixed(2)}），请在下方展开调高毛线补贴。</div>` : ""}
              </div>
            </div>

            <div class="grouped-row">
              <span id="lblProdCustom" class="grouped-row-label">支持绣字母定制（+¥${p.customExtraYuan}）</span>
              <input type="checkbox" id="chkProdCustom" class="sr-only" ${p.enableCustom ? "checked" : ""} />
              <button type="button" role="switch" aria-checked="${p.enableCustom ? "true" : "false"}" aria-labelledby="lblProdCustom" data-prod-switch="chkProdCustom" class="ios-switch"><span class="ios-switch-knob"></span></button>
            </div>
            <div class="grouped-row">
              <span id="lblProdZero" class="grouped-row-label">设为引流测试款（零利润）</span>
              <input type="checkbox" id="chkProdZeroProfit" class="sr-only" ${p.isZeroProfitSku ? "checked" : ""} />
              <button type="button" role="switch" aria-checked="${p.isZeroProfitSku ? "true" : "false"}" aria-labelledby="lblProdZero" data-prod-switch="chkProdZeroProfit" class="ios-switch"><span class="ios-switch-knob"></span></button>
            </div>
          </div>

          <!-- 2. 织女图解圈数 -->
          <div class="apple-card" style="padding:16px;display:flex;flex-direction:column;gap:12px">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
              <strong style="font-size:14px">织女图解圈数</strong>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                <button class="btn btn-ghost btn-xs tap-btn" id="btnOpenPhonePreview" type="button">预览织女手机页</button>
                <button class="btn btn-ghost btn-xs tap-btn" data-add-round type="button">+ 加一圈</button>
              </div>
            </div>
            ${(p.parts || []).length > 1 ? `<div class="part-tabs">
              ${(p.parts || []).map((pt, idx) => `
                <button class="part-tab${idx === p.activePartIdx ? " active" : ""}" data-prod-part="${idx}" type="button">
                  <span>${escHtml(pt.name)}</span>
                  <span class="badge ${idx === p.activePartIdx ? "b-ok" : "b-muted"}">${(pt.rounds || []).length}圈</span>
                </button>
              `).join("")}
              <button class="btn btn-ghost btn-xs" data-add-part type="button">+ 加部件</button>
            </div>` : ""}
            <div style="display:flex;flex-direction:column;gap:8px">
              ${(part.rounds || []).map((rd, i) => {
                const vObj = rd.videoId ? STITCH_VIDEOS.find((v) => v.id === rd.videoId) : null;
                return `<div class="round-simple-row">
                  <span class="round-simple-label tabular">第 ${i + 1} 圈</span>
                  <input class="grouped-input" style="flex:1" value="${escHtml(rd.text)}" data-rd-f="${i}:text" data-rd-enter="${i === part.rounds.length - 1 ? "1" : "0"}" placeholder="写这一圈怎么钩…" aria-label="第 ${i + 1} 圈钩法" />
                  <button class="btn btn-ghost btn-xs tap-btn" data-open-vid-pick="${i}" type="button">${vObj ? `▶ 视频` : "+ 视频"}</button>
                  ${part.rounds.length > 1 ? `<button class="btn btn-ghost btn-xs tap-btn" data-rd-op="del:${i}" aria-label="删除第 ${i + 1} 圈" type="button">删除</button>` : ""}
                </div>`;
              }).join("")}
            </div>
            <div class="q-sub">在最后一圈按回车可直接加下一圈</div>
          </div>

          <!-- 3. 抖店发布参数与成本明细（默认折叠） -->
          <details class="apple-card" style="padding:14px 16px">
            <summary style="cursor:pointer;font-weight:600;font-size:14px">抖店发布参数与成本明细（默认继承全店设置）</summary>
            <div style="margin-top:14px;padding-top:14px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:12px">
              <div id="marginBarMount" class="tabular q-sub" style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px">
                <strong style="color:${(!p.isZeroProfitSku && eco.marginPct < 20) || eco.yarnPoolDeficit ? "var(--err)" : "var(--ok)"}">${p.isZeroProfitSku ? `零利润款结余 ¥${eco.netProfit.toFixed(2)}` : `每件毛利 ¥${eco.netProfit.toFixed(2)}（${eco.marginPct.toFixed(1)}%）`}</strong>
                <span>工钱 ¥${p.craftFeeYuan} · 线费 ¥${p.yarnPoolYuan} · 运费 ¥${p.shipShareYuan} · 辅料 ¥${p.accessoryYuan}</span>
              </div>
              <div class="price-grid-3">
                <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">款式编号</span><input id="inpProdSku" class="grouped-input" value="${escHtml(p.skuCode)}" /></label>
                <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">发货时间</span>
                  <select id="selProdShip" class="grouped-select">
                    <option value="presale_5"${p.shipMode === "presale_5" ? " selected" : ""}>预售 5 天</option>
                    <option value="presale_7"${p.shipMode === "presale_7" ? " selected" : ""}>预售 7 天</option>
                    <option value="spot_48"${p.shipMode === "spot_48" ? " selected" : ""}>现货 48 小时</option>
                    <option value="spot_24"${p.shipMode === "spot_24" ? " selected" : ""}>现货 24 小时</option>
                  </select>
                </label>
                <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">标准工时（分钟）</span><input id="inpProdMin" class="grouped-input tabular" type="number" min="10" max="600" value="${p.standardMin}" /></label>
                <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">毛线补贴（元）</span><input id="inpProdYarnPool" class="grouped-input tabular" type="number" step="0.5" min="0" value="${p.yarnPoolYuan}" /></label>
                <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">运费补贴（元）</span><input id="inpProdShipShare" class="grouped-input tabular" type="number" step="0.5" min="0" value="${p.shipShareYuan}" /></label>
                <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">毛线损耗（%）</span><input id="inpProdWaste" class="grouped-input tabular" type="number" step="1" min="0" max="30" value="${Math.round((p.wasteRateBp || 1000) / 100)}" /></label>
                <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">辅料成本（元）</span><input id="inpProdAcc" class="grouped-input tabular" type="number" step="0.1" min="0" value="${p.accessoryYuan}" /></label>
                <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">抖店模板商品号</span><input id="inpProdDyTpl" class="grouped-input" value="${escHtml(p.douyinTemplateId)}" /></label>
                <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">抖店类目编号</span><input id="inpProdLeafCid" class="grouped-input" value="${escHtml(p.leafCategoryId)}" /></label>
                ${p.enableCustom ? `
                  <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">绣字买家加价（元）</span><input id="inpProdCustomExtra" class="grouped-input tabular" type="number" step="1" min="0" value="${p.customExtraYuan}" /></label>
                  <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">绣字织女加钱（元）</span><input id="inpProdCustomBonus" class="grouped-input tabular" type="number" step="0.5" min="0" value="${p.customCraftBonusYuan}" /></label>
                ` : ""}
              </div>
              <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
                <label style="display:inline-flex;align-items:center;gap:6px"><span class="q-sub">发到抖店时</span>
                  <select id="selProdPubMode" class="grouped-select">
                    <option value="save_draft"${p.publishMode === "save_draft" ? " selected" : ""}>先存草稿</option>
                    <option value="pause_before_publish"${p.publishMode === "pause_before_publish" ? " selected" : ""}>发布前停下核对</option>
                    <option value="submit_publish"${p.publishMode === "submit_publish" ? " selected" : ""}>直接提交审核</option>
                  </select>
                </label>
                <button class="btn btn-ghost btn-xs" data-add-module type="button">+ 套用圆头模板</button>
                <button class="btn btn-ghost btn-xs" data-add-part type="button">+ 新增部件</button>
                <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" id="chkProdCreator" ${p.isCreatorCollab ? "checked" : ""} /> 联名款</label>
              </div>
              ${p.isCreatorCollab ? `<div class="price-grid-3">
                <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">创作者编号</span><input id="inpProdCreatorName" class="grouped-input" value="${escHtml(p.creatorName)}" /></label>
                <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">版权费（元）</span><input id="inpProdRoyalty" class="grouped-input tabular" type="number" step="0.5" min="0" value="${p.royaltyYuan}" /></label>
                <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">分润（%）</span><input id="inpProdTraffic" class="grouped-input tabular" type="number" min="0" max="50" value="${p.trafficPct}" /></label>
              </div>` : ""}
            </div>
          </details>

          <!-- 底部操作条 -->
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-top:4px">
            <span class="q-sub" id="prodDraftStatus">${STATE.prodDraftRestored ? `已恢复本地草稿 <button class="btn btn-ghost btn-compact" data-reset-prod-draft type="button" style="min-height:22px;padding:0 7px;margin-left:4px">重置</button>` : STATE.prodDraftSavedAt ? `刚刚已自动存草稿 <button class="btn btn-ghost btn-compact" data-reset-prod-draft type="button" style="min-height:22px;padding:0 7px;margin-left:4px">清空草稿</button>` : "草稿会自动保存在本地"}</span>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="btn btn-ghost tap-btn" id="btnProdDownloadXlsx" ${eco.yarnPoolDeficit || eco.outOfStockYarns.length > 0 || !titleOk ? "disabled" : ""} type="button">下载表格</button>
              <button class="btn btn-card tap-btn" id="btnProdPubMini" ${eco.yarnPoolDeficit || eco.outOfStockYarns.length > 0 || !titleOk ? "disabled" : ""} type="button">仅发小程序</button>
              <button class="btn btn-primary tap-btn" id="btnProdPubAll" ${eco.yarnPoolDeficit || eco.outOfStockYarns.length > 0 || !titleOk ? "disabled" : ""} type="button">保存并上架</button>
            </div>
          </div>
        </main>
      </div>
    </div>
  `;
}

function renderIosSwitchRow(id, label, desc, checked, attrName, attrVal, disabled = false) {
  const lblId = `swLbl_${id}`;
  return `
    <div class="grouped-row">
      <div style="min-width:0">
        <span id="${lblId}" class="grouped-row-label">${escHtml(label)}</span>
        ${desc ? `<span class="grouped-row-desc">${escHtml(desc)}</span>` : ""}
      </div>
      <button type="button" role="switch" aria-checked="${checked ? "true" : "false"}" aria-labelledby="${lblId}" ${attrName}="${escHtml(attrVal)}" class="ios-switch" ${disabled ? "disabled" : ""}>
        <span class="ios-switch-knob"></span>
      </button>
    </div>
  `;
}

function renderSettingsAutoSection(cfg) {
  const wsCfg = STATE.wsSnapshot?.config || {};
  const wsDisabled = !STATE.wsOnline;
  const autoShipOn = wsCfg.autopilotEnabled !== false;
  const autoCancelOn = wsCfg.autoCancelUnpickedRefunds !== false;
  const autoSkipAddrOn = wsCfg.autoSkipBadAddress !== false;
  const autoResumeOn = wsCfg.autoResumeAfterVerify !== false;
  const autoReconOn = wsCfg.autoReconcileDaily !== false;
  const deskNotifyOn = wsCfg.desktopNotifyEnabled !== false;

  return `
    <div style="display:flex;flex-direction:column;gap:16px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
        <h2 class="type-title">自动规则</h2>
        <button class="btn btn-primary btn-sm tap-btn" id="btnSaveAllCfg" type="button">保存</button>
      </div>

      <div class="grouped-list">
        <div class="grouped-row">
          <label for="selCfgShipPolicy">每天自动发件时间</label>
          <select id="selCfgShipPolicy" class="grouped-select" data-policy-select>
            <option value="dual"${cfg.doudian.shipPolicy === "dual" ? " selected" : ""}>10:30 和 15:30</option>
            <option value="single"${cfg.doudian.shipPolicy === "single" ? " selected" : ""}>仅 15:30</option>
            <option value="manual"${cfg.doudian.shipPolicy === "manual" ? " selected" : ""}>关闭自动发件</option>
          </select>
        </div>

        <div class="grouped-row">
          <span class="grouped-row-label">防刚买就退</span>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span class="q-sub">现货等</span>
            ${[0, 15, 30, 60].map((m) => `<button class="filter-pill tap-btn${cfg.doudian.spotCoolMin === m ? " active" : ""}" style="min-height:28px;padding:0 10px" data-spot-cool="${m}" type="button">${m === 0 ? "0分" : `${m}分`}</button>`).join("")}
            <span class="q-sub" style="margin-left:4px">预售等</span>
            ${[0, 60, 120, 180].map((m) => `<button class="filter-pill tap-btn${cfg.doudian.presaleCoolMin === m ? " active" : ""}" style="min-height:28px;padding:0 10px" data-cool="${m}" type="button">${m === 0 ? "0分" : `${m / 60}小时`}</button>`).join("")}
          </div>
        </div>

        <div class="grouped-row" style="flex-direction:column;align-items:stretch;gap:8px">
          <label for="cfgRetAddr">退货收件地址</label>
          <input id="cfgRetAddr" class="grouped-input" style="width:100%" value="${escHtml(cfg.warehouse.returnAddr)}" placeholder="浙江省杭州市余杭区…" />
        </div>
      </div>

      <div style="display:flex;flex-direction:column;gap:8px">
        <div class="sec-subheading">自动帮我做这些</div>
        <div class="grouped-list">
          ${renderIosSwitchRow("autoShip", "到点自动预约快递", "", autoShipOn, "data-ws-bool", "autopilotEnabled", wsDisabled)}
          ${renderIosSwitchRow("autoCancel", "没揽收就退的，自动取消快递", "", autoCancelOn, "data-ws-bool", "autoCancelUnpickedRefunds", wsDisabled)}
          ${renderIosSwitchRow("autoSkipAddr", "有人地址不对时，先发其他人", "", autoSkipAddrOn, "data-ws-bool", "autoSkipBadAddress", wsDisabled)}
          ${renderIosSwitchRow("autoResume", "填完地址或过完验证，自动接着发", "", autoResumeOn, "data-ws-bool", "autoResumeAfterVerify", wsDisabled)}
          ${renderIosSwitchRow("autoRecon", "每天自动核对运单和运费", "", autoReconOn, "data-ws-bool", "autoReconcileDaily", wsDisabled)}
          ${renderIosSwitchRow("deskNotify", "出问题时在电脑弹窗提醒", "", deskNotifyOn, "data-ws-bool", "desktopNotifyEnabled", wsDisabled)}
        </div>
      </div>

      <details class="apple-card" style="padding:14px 16px">
        <summary style="cursor:pointer;font-weight:600;font-size:14px">排单时间、发件档位与毛线换算（平时不用改）</summary>
        <div style="margin-top:14px;padding-top:14px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:12px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <span class="q-sub">自动发件档位</span>
            <div style="display:flex;gap:5px">
              <button class="filter-pill tap-btn${STATE.mode === "assist" ? " active" : ""}" data-mode="assist" type="button">只填单</button>
              <button class="filter-pill tap-btn${STATE.mode === "confirm" ? " active" : ""}" data-mode="confirm" type="button">确认后发</button>
              <button class="filter-pill tap-btn${STATE.mode === "full" ? " active" : ""}" data-mode="full" type="button">全自动</button>
            </div>
          </div>
          <div class="price-grid-3">
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">每天派单开始</span><input id="cfgDispStart" class="grouped-input tabular" value="${escHtml(cfg.dispatch.dispatchStart)}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">每天派单结束</span><input id="cfgDispEnd" class="grouped-input tabular" value="${escHtml(cfg.dispatch.dispatchEnd)}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">审照几小时超时转运营</span><input id="cfgRevSla" class="grouped-input tabular" type="number" min="1" max="24" value="${cfg.dispatch.reviewSlaHours}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">小程序最多排队（天）</span><input id="cfgHorMini" class="grouped-input tabular" type="number" min="1" max="30" value="${cfg.dispatch.miniappHorizonDays}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">抖店预售最多排队（天）</span><input id="cfgHorDy" class="grouped-input tabular" type="number" min="1" max="30" value="${cfg.dispatch.douyinHorizonDays}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">免责退单时间（小时）</span><input id="cfgCancelFree" class="grouped-input tabular" type="number" min="1" max="72" value="${cfg.dispatch.cancelFreeHours}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">开工超几小时提醒</span><input id="cfgStallPing" class="grouped-input tabular" type="number" min="6" max="96" value="${cfg.dispatch.stallPingHours}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">再超几小时收回改派</span><input id="cfgStallReclaim" class="grouped-input tabular" type="number" min="1" max="48" value="${cfg.dispatch.stallReclaimHours}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">余货超几天提醒</span><input id="cfgClearDays" class="grouped-input tabular" type="number" min="1" max="90" value="${cfg.dispatch.stockClearDays}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">每团毛线折算（元）</span><input id="cfgSkeinVal" class="grouped-input tabular" type="number" step="0.1" value="${escHtml(fenToInputYuan(cfg.yarn.skeinRedeemUnitFen))}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">满几团免费包邮</span><input id="cfgMinSkein" class="grouped-input tabular" type="number" min="1" max="100" value="${cfg.yarn.minShipSkeins}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">省内毛线运费（元）</span><input id="cfgYarnIn" class="grouped-input tabular" type="number" step="0.5" value="${escHtml(fenToInputYuan(cfg.yarn.shippingFeeInProvFen))}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">跨省毛线运费（元）</span><input id="cfgYarnOut" class="grouped-input tabular" type="number" step="0.5" value="${escHtml(fenToInputYuan(cfg.yarn.shippingFeeCrossProvFen))}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">退货到站先付比例（%）</span><input id="cfgRetAdv" class="grouped-input tabular" type="number" min="1" max="100" value="${Math.round((cfg.settlementPolicy.douyinReturnAdvanceBp || 5000) / 100)}" /></label>
          </div>
        </div>
      </details>
    </div>
  `;
}

function renderSettingsWeaverSection(cfg) {
  const weavers = STATE.weavers || [];
  const q = STATE.peopleSearch.trim().toLowerCase();
  const filtered = weavers.filter((w) => {
    if (STATE.peoplePoolFilter === "cold_evicted") {
      if (w.doudianAddrSyncState !== "cold_evicted") return false;
    } else if (STATE.peoplePoolFilter !== "all" && w.pool !== STATE.peoplePoolFilter) {
      return false;
    }
    if (!q) return true;
    return `${w.weaverNo} ${w.name} ${w.region} ${w.doudianAddressAlias} ${w.smartAddr}`.toLowerCase().includes(q);
  });
  const pageSize = Math.max(1, Number(STATE.peoplePageSize || 25));
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(Math.max(1, STATE.peoplePage || 1), totalPages);
  STATE.peoplePage = page;
  const pageItems = filtered.slice((page - 1) * pageSize, page * pageSize);

  const bs = cfg.bagStickers || { bagStockTotal: 0, lowStockThreshold: 10, weavers: [], lowStockQueue: [] };
  const bagWeavers = Array.isArray(bs.weavers) ? bs.weavers : [];
  if (!STATE.bagBindWeaver && bagWeavers.length > 0) STATE.bagBindWeaver = bagWeavers[0].weaverId;
  const lowBagQueue = Array.isArray(bs.lowStockQueue) ? bs.lowStockQueue : [];
  const pendingLowBags = lowBagQueue.filter((x) => x.status === "pending");
  const visibleLowBags = STATE.showAllLowBagQueue ? lowBagQueue : (pendingLowBags.length ? pendingLowBags : lowBagQueue.slice(0, 15));

  const rec = STATE.recruitState || { passPercentile: 30, regionGates: [], waitingByRegion: {}, quizBank: [] };
  const reviewers = STATE.reviewers || [];

  return `
    <div style="display:flex;flex-direction:column;gap:16px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <h2 class="type-title">织女与袋码</h2>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select id="selPeoplePool" class="grouped-select" aria-label="按接单渠道筛选">
            <option value="all"${STATE.peoplePoolFilter === "all" ? " selected" : ""}>全部织女（${weavers.length}）</option>
            <option value="live"${STATE.peoplePoolFilter === "live" ? " selected" : ""}>可接抖店</option>
            <option value="mp"${STATE.peoplePoolFilter === "mp" ? " selected" : ""}>仅小程序</option>
            <option value="cold_evicted"${STATE.peoplePoolFilter === "cold_evicted" ? " selected" : ""}>很久没接单</option>
          </select>
          <input id="inpPeopleSearch" class="grouped-input" value="${escHtml(STATE.peopleSearch)}" placeholder="搜姓名或编号…" style="width:160px" />
        </div>
      </div>

      <div class="grouped-list">
        ${pageItems.length ? pageItems.map((w) => {
          const addrOk = w.doudianAddrSyncState === "synced";
          return `
            <div class="grouped-row">
              <button type="button" data-open-weaver-drawer="${escHtml(w.userId)}" style="appearance:none;border:none;background:transparent;padding:0;text-align:left;cursor:pointer;display:flex;align-items:center;gap:10px;min-width:0;flex:1">
                <strong style="font-size:14px;color:var(--ink)">${escHtml(w.name || w.weaverNo)}</strong>
                <span class="q-sub">${escHtml(addrOk ? (w.pool === "live" ? "可接抖店" : "仅小程序") : plainAddrSyncLabel(w.doudianAddrSyncState))}</span>
                <span class="q-sub tabular">信用 ${w.creditScore}</span>
              </button>
              <div style="display:flex;align-items:center;gap:10px;flex-shrink:0">
                <button type="button" role="switch" aria-checked="${w.acceptingOrders ? "true" : "false"}" aria-label="${escHtml(w.name || w.weaverNo)} 接单开关" data-toggle-taking="${escHtml(w.userId)}:${w.acceptingOrders ? 0 : 1}" class="ios-switch"><span class="ios-switch-knob"></span></button>
                <button class="btn btn-ghost btn-xs tap-btn" data-open-weaver-drawer="${escHtml(w.userId)}" type="button">详情</button>
              </div>
            </div>
          `;
        }).join("") : `<div style="padding:20px;text-align:center" class="q-sub">没有找到匹配的织女</div>`}
      </div>
      ${totalPages > 1 ? `<div style="display:flex;justify-content:space-between;align-items:center">
        <span class="q-sub tabular">第 ${page} / ${totalPages} 页 · 共 ${filtered.length} 人</span>
        <div style="display:flex;gap:6px">
          <button class="btn btn-ghost btn-xs" data-people-page="${page - 1}" ${page <= 1 ? "disabled" : ""} type="button">上一页</button>
          <button class="btn btn-ghost btn-xs" data-people-page="${page + 1}" ${page >= totalPages ? "disabled" : ""} type="button">下一页</button>
        </div>
      </div>` : ""}

      <div class="apple-card" style="padding:16px;display:flex;flex-direction:column;gap:12px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div>
            <strong style="font-size:var(--fs-md)">包装袋二维码补印</strong>
            <div class="q-sub">总余量 ${bs.bagStockTotal || 0} 枚 · 剩余不足 ${bs.lowStockThreshold || 10} 枚的织女会自动进入提醒</div>
          </div>
          <span class="badge ${pendingLowBags.length ? "b-warn" : "b-ok"} tabular">${pendingLowBags.length ? `${pendingLowBags.length} 人待补寄` : "余量充足"}</span>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select id="selBagWeaver" class="grouped-select" aria-label="选择织女" style="flex:1;min-width:180px">
            ${bagWeavers.length ? bagWeavers.map((w) => `<option value="${escHtml(w.weaverId)}"${STATE.bagBindWeaver === w.weaverId ? " selected" : ""}>${escHtml(w.weaverNo)} · ${escHtml(w.realName || "")}（余 ${w.unusedCount} 枚）</option>`).join("") : `<option value="">暂无织女数据</option>`}
          </select>
          <select id="selBagQty" class="grouped-select" aria-label="生成数量">
            ${[20, 50, 100].map((n) => `<option value="${n}"${STATE.bagBindQty === n ? " selected" : ""}>${n} 枚</option>`).join("")}
          </select>
          <button class="btn btn-primary btn-sm tap-btn" id="btnGenBagStickers" ${bagWeavers.length ? "" : "disabled"} type="button">生成并下载袋码表</button>
        </div>
        <div id="bagLowStockList" style="display:flex;flex-direction:column;gap:6px">
          ${visibleLowBags.length ? visibleLowBags.map((x) => `
            <div class="row-item" style="padding:8px 10px">
              <div>
                <strong>${escHtml(x.weaverNo)} · ${escHtml(x.realName || "")}</strong>
                <span class="badge ${x.status === "sent" ? "b-ok" : "b-warn"}" style="margin-left:5px">${x.status === "sent" ? "已安排补寄" : `余 ${x.remainingCount} 枚`}</span>
              </div>
              ${x.status === "pending" ? `<div style="display:flex;gap:5px;flex-wrap:wrap">
                <button class="btn btn-soft btn-xs" data-bag-replenish="${escHtml(x.weaverId)}:solo" type="button">单独补寄</button>
                <button class="btn btn-ghost btn-xs" data-bag-replenish="${escHtml(x.weaverId)}:yarn" type="button">随毛线补寄</button>
              </div>` : `<span class="badge b-ok">已登记</span>`}
            </div>
          `).join("") : `<div class="q-sub">当前没有缺袋码的织女。</div>`}
        </div>
        ${lowBagQueue.length > 15 ? `<button class="btn btn-ghost btn-xs" id="btnToggleLowBagQueue" style="align-self:flex-start" type="button">${STATE.showAllLowBagQueue ? "只看前 15 条" : `查看全部 ${lowBagQueue.length} 条记录`}</button>` : ""}
      </div>

      <details class="apple-card" style="padding:14px 16px">
        <summary style="cursor:pointer;font-weight:600;font-size:var(--fs-md)">招募门槛与专职审照员（${reviewers.length} 人）</summary>
        <div style="margin-top:14px;padding-top:14px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:12px">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
            <span class="grouped-row-label">新人笔试放行比例</span>
            <div style="display:flex;gap:5px">
              ${[20, 30, 50].map((pct) => `<button class="filter-pill tap-btn${rec.passPercentile === pct ? " active" : ""}" data-pass-pct="${pct}" type="button">前 ${pct}%</button>`).join("")}
            </div>
          </div>
          <div class="grouped-list">
            ${(rec.regionGates || []).map((g) => {
              const waitCnt = (rec.waitingByRegion?.[g.key] || []).length;
              return `
                <div class="grouped-row">
                  <div>
                    <span class="grouped-row-label">${escHtml(g.name || g.key)}</span>
                    <span class="grouped-row-desc">${g.open ? "正在开放报名" : "已暂停新报名"}${waitCnt ? ` · 等候 ${waitCnt} 人` : ""}</span>
                  </div>
                  <div style="display:flex;gap:6px;align-items:center">
                    ${waitCnt > 0 ? `<button class="btn btn-soft btn-xs" data-release-wait="${escHtml(g.key)}" type="button">放行 1 人</button>` : ""}
                    <button type="button" role="switch" aria-checked="${g.open ? "true" : "false"}" aria-label="${escHtml(g.name || g.key)} 报名开关" data-toggle-region="${escHtml(g.key)}" class="ios-switch"><span class="ios-switch-knob"></span></button>
                  </div>
                </div>
              `;
            }).join("")}
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
            <strong style="font-size:var(--fs-sm)">专职审照员账号</strong>
            <button class="btn btn-soft btn-xs" data-open-reviewer="new" type="button">+ 新增审照员</button>
          </div>
          <div style="display:flex;flex-direction:column;gap:6px">
            ${reviewers.length ? reviewers.map((r) => `
              <div class="row-item" style="padding:8px 10px">
                <div>
                  <strong>${escHtml(r.displayName)}</strong> <span class="q-sub">${escHtml(r.username)}</span>
                  <span class="badge ${r.status === "active" ? "b-ok" : "b-muted"}" style="margin-left:5px">${r.status === "active" ? "启用" : "停用"}</span>
                </div>
                <div style="display:flex;gap:5px">
                  <button class="btn btn-ghost btn-xs" data-open-reviewer="${escHtml(r._id)}" type="button">编辑</button>
                  <button class="btn btn-soft btn-xs" data-toggle-rev="${escHtml(r._id)}" type="button">${r.status === "active" ? "停用" : "恢复"}</button>
                </div>
              </div>
            `).join("") : `<div class="q-sub">暂无专职审照员，当前全部由运营审核。</div>`}
          </div>
        </div>
      </details>
    </div>
  `;
}

function renderSettingsMoneySection(cfg) {
  const openBatches = STATE.overview?.openSettlementBatches || [];
  const settledBatches = STATE.overview?.settledBatches || [];
  const allBatches = [...openBatches, ...settledBatches];
  const returns = STATE.overview?.returnStationItems || [];
  const claims = STATE.overview?.pendingCourierClaims || [];
  const refunds = STATE.overview?.pendingRefunds || [];
  const recon = STATE.overview?.latestReconcileStatus;
  const reconMismatches = Number(recon?.mismatchCount ?? (Array.isArray(recon?.mismatches) ? recon.mismatches.length : 0));
  const reconOk = !recon || (recon.ok === true && reconMismatches === 0);
  const tax = getTaxMetrics();
  const excessQty = STATE.analytics?.excessStock?.totalQty ?? returns.length;

  return `
    <div style="display:flex;flex-direction:column;gap:16px">
      <h2 class="type-title">账单与报表</h2>
      <div class="kpi-grid-4 tabular">
        <div class="apple-card" style="padding:16px">
          <div class="q-sub">本月收入</div>
          <div style="font-size:18px;font-weight:600;margin-top:4px;letter-spacing:-0.02em">¥${tax.salesYuan.toLocaleString("zh-CN", { maximumFractionDigits: 0 })}</div>
        </div>
        <div class="apple-card" style="padding:16px">
          <div class="q-sub">免税额度剩余</div>
          <div style="font-size:18px;font-weight:600;margin-top:4px;letter-spacing:-0.02em">¥${Math.max(0, tax.limitYuan - tax.salesYuan).toLocaleString("zh-CN", { maximumFractionDigits: 0 })}</div>
        </div>
        <div class="apple-card" style="padding:16px">
          <div class="q-sub">对账结果</div>
          <div style="font-size:18px;font-weight:600;margin-top:4px;color:${reconOk ? "var(--ok)" : "var(--err)"}">${reconOk ? "平账" : `有差 (${reconMismatches || 1})`}</div>
        </div>
        <div class="apple-card" style="padding:16px">
          <div class="q-sub">退回余货</div>
          <div style="font-size:18px;font-weight:600;margin-top:4px">${excessQty} 件</div>
        </div>
      </div>

      <div class="grouped-list tabular">
        <div class="grouped-row">
          <div>
            <span class="grouped-row-label">每周毛线配线表</span>
            <span class="grouped-row-desc">满 ${cfg.yarn.minShipSkeins} 团自动汇总给供应商发货</span>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            <input id="yarnWeekKey" class="grouped-input" value="${escHtml(STATE.yarnWeekKey)}" style="width:104px" aria-label="周次" />
            <button class="btn btn-card btn-sm tap-btn" id="btnExportYarnCsv" type="button">下载配线表</button>
            <button class="btn btn-ghost btn-sm tap-btn" id="btnRedownloadYarnCsv" type="button">重下</button>
          </div>
        </div>
        <div class="grouped-row">
          <div>
            <span class="grouped-row-label">每半月织女工资打款表</span>
            <span class="grouped-row-desc">导出网银代发清单，汇完款再点核销入账</span>
          </div>
          <button class="btn btn-primary btn-sm tap-btn" id="btnExportBankPayout" type="button">生成打款表</button>
        </div>
      </div>

      ${allBatches.length ? `<div class="apple-card tabular" style="padding:16px;display:flex;flex-direction:column;gap:8px">
        ${allBatches.map((b) => {
          const bid = b._id || b.batchId || "";
          const isOpen = b.status === "exported" || b.status === "confirming";
          return `
            <div class="row-item" style="padding:9px 11px">
              <div>
                <strong>${escHtml(bid)}</strong> · ¥${fenToYuan(b.totalAmountFen || 0)}（${b.payeeCount || 0} 人）
                <span class="badge ${isOpen ? "b-warn" : b.status === "voided" ? "b-muted" : "b-ok"}" style="margin-left:5px">${isOpen ? "待核销" : b.status === "voided" ? "已作废" : "已打款"}</span>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button class="btn btn-ghost btn-xs" data-redownload-batch="${escHtml(bid)}" type="button">重下表格</button>
                ${isOpen ? `<button class="btn btn-primary btn-xs" data-open-settle="${escHtml(bid)}" type="button">核销 / 退票</button>` : ""}
                ${isOpen ? `<button class="btn btn-danger btn-xs" data-void-batch="${escHtml(bid)}" type="button">作废</button>` : ""}
              </div>
            </div>
          `;
        }).join("")}
      </div>` : ""}

      ${(returns.length || claims.length || refunds.length) ? `
        <div class="apple-card tabular" style="padding:16px;display:flex;flex-direction:column;gap:12px">
          <strong style="font-size:var(--fs-md)">退货重售补尾款、理赔与退款单</strong>
          ${returns.map((r) => `
            <div class="row-item" style="padding:8px 10px">
              <div><strong>退货待重售 ${escHtml(r._id)}</strong><div class="q-sub">待补织女尾款 ¥${fenToYuan(r.returnBalanceFen || 0)}</div></div>
              <div style="display:flex;gap:6px;align-items:center">
                <input id="inpResale_${escHtml(r._id)}" class="grouped-input" placeholder="重售新订单号" style="width:150px" />
                <button class="btn btn-primary btn-xs" data-resale-settle="${escHtml(r._id)}" type="button">补发尾款</button>
              </div>
            </div>
          `).join("")}
          ${claims.map((c) => `
            <div class="row-item" style="padding:8px 10px">
              <div><strong>快递理赔 ${escHtml(c._id)}</strong><div class="q-sub">包裹 ${escHtml(c.packageId || "")}</div></div>
              <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center">
                <input id="inpClaim_${escHtml(c._id)}" class="grouped-input" type="number" step="1" placeholder="赔付元" style="width:82px" />
                <input id="inpClaimRef_${escHtml(c._id)}" class="grouped-input" placeholder="理赔单号" style="width:120px" />
                <button class="btn btn-ok btn-xs" data-claim-recover="${escHtml(c._id)}" type="button">登记到账</button>
                <button class="btn btn-ghost btn-xs" data-claim-bad="${escHtml(c._id)}" type="button">记坏账</button>
              </div>
            </div>
          `).join("")}
          ${refunds.map((rf) => `
            <div class="row-item" style="padding:8px 10px">
              <div><strong>小程序退款 ${escHtml(rf._id)}</strong> · ¥${fenToYuan(rf.amountFen || 0)}<div class="q-sub">${escHtml(rf.reason || "")}</div></div>
              <div style="display:flex;gap:5px">
                <button class="btn btn-primary btn-xs" data-rf-op="approve:${escHtml(rf._id)}" type="button">同意退款</button>
                <button class="btn btn-danger btn-xs" data-rf-op="reject:${escHtml(rf._id)}" type="button">驳回</button>
              </div>
            </div>
          `).join("")}
        </div>
      ` : ""}
    </div>
  `;
}

function renderSettingsDeviceSection(cfg) {
  const devices = cfg.devices || [];
  const has30d = Boolean(STATE.wsSnapshot?.config?.hasDeviceRefreshToken);
  const riskIncidents = Array.isArray(STATE.wsRiskIncidents) ? STATE.wsRiskIncidents.slice(0, 8) : [];
  const riskBodyHtml = !STATE.wsOnline
    ? `<div class="q-sub">连接本地电脑助手后可查看历史验证记录</div>`
    : riskIncidents.length === 0
      ? `<div class="q-sub">近期没有触发抖店验证记录</div>`
      : `<div id="riskIncidentsList" style="display:flex;flex-direction:column;gap:6px">${riskIncidents.map((inc) => {
          const isAuthExpired = inc.kind === "auth_expired";
          const kindLabel = isAuthExpired ? "登录过期" : "安全验证";
          const kindBadge = isAuthExpired ? "b-err" : "b-warn";
          const triggerLabel = inc.triggerPath || inc.triggerPhase || "巡航";
          const req60s = Number(inc.stats?.reqLast60s ?? 0);
          const isResolved = Boolean(inc.resolvedAt);
          return `
            <div class="row-item" style="padding:8px 10px">
              <div style="min-width:0;flex:1">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <span class="badge ${kindBadge}">${kindLabel}</span>
                  <strong class="tabular" style="font-size:var(--fs-sm)">${escHtml(formatCstDateTime(inc.triggeredAt || inc.createdAt))}</strong>
                  <span class="badge ${isResolved ? "b-ok" : "b-muted"}">${isResolved ? "已恢复" : "待处理"}</span>
                </div>
                <div class="q-sub" style="margin-top:3px;word-break:break-all">${escHtml(triggerLabel)} · 近60秒 ${req60s} 次请求</div>
              </div>
              <button class="btn btn-ghost btn-xs tap-btn" style="flex-shrink:0" data-copy-risk-incident="${escHtml(inc.incidentId || "")}" type="button">复制诊断</button>
            </div>
          `;
        }).join("")}</div>`;
  return `
    <div style="display:flex;flex-direction:column;gap:16px">
      <h2 class="type-title">本机与表格</h2>
      <div class="grouped-list">
        <div class="grouped-row">
          <div>
            <span class="grouped-row-label">本机自动登录</span>
            <span class="grouped-row-desc" style="color:${STATE.wsOnline ? "var(--ok)" : "var(--warn)"}">${STATE.wsOnline ? (has30d ? "30 天免登录生效中" : "助手在线 · 建议开启 30 天免登录") : "助手未连接"}</span>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${STATE.wsOnline && getActiveDbMode() === "cloud" ? `<button class="btn btn-primary btn-sm tap-btn" id="btnGrantWorkstation30d" type="button">${has30d ? "续期 30 天" : "授权 30 天"}</button>` : ""}
            <button class="btn btn-ghost btn-sm tap-btn" id="btnModalReconnectWs" type="button">重新连接</button>
            ${isLoopbackOriginPage() ? `<button class="btn btn-ghost btn-sm tap-btn" id="btnRestartLocalDaemon" type="button">重启助手</button>` : ""}
          </div>
        </div>
        <div class="grouped-row">
          <span class="grouped-row-label">自动操作方式</span>
          <div style="display:flex;gap:6px">
            <button class="filter-pill tap-btn${cfg.doudian.driver !== "doudian_openapi" ? " active" : ""}" data-driver="ego_cdp" type="button">浏览器直连</button>
            <button class="filter-pill tap-btn${cfg.doudian.driver === "doudian_openapi" ? " active" : ""}" data-driver="doudian_openapi" type="button">官方接口</button>
          </div>
        </div>
        <div class="grouped-row">
          <label for="inpWorkstationToken">本机助手连接密钥</label>
          <div style="display:flex;gap:6px;align-items:center">
            <input id="inpWorkstationToken" class="grouped-input" type="password" value="${escHtml(STATE.workstationToken || "")}" placeholder="自动获取" style="width:170px" />
            <button class="btn btn-ghost btn-sm tap-btn" id="btnSaveWorkstationToken" type="button">保存</button>
          </div>
        </div>
      </div>

      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-card tap-btn" data-ws-action="scan-hotfolder" ${!STATE.wsOnline ? "disabled" : ""} type="button">读取下载的表格</button>
        <button class="btn btn-card tap-btn" id="btnRunFullSelfCheck" type="button">检查系统状态</button>
        <button class="btn btn-card tap-btn" data-tab="csv" type="button">手动导入表格</button>
      </div>

      <div class="apple-card" style="padding:16px;display:flex;flex-direction:column;gap:12px">
        <strong style="font-size:var(--fs-md)">30 天免登录设备授权</strong>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select id="selDevType" class="grouped-select" aria-label="设备类型">
            <option value="win11_helper"${STATE.newDeviceType === "win11_helper" ? " selected" : ""}>电脑助手</option>
            <option value="chrome_ext"${STATE.newDeviceType === "chrome_ext" ? " selected" : ""}>客服浏览器插件</option>
          </select>
          <input id="inpDevName" class="grouped-input" value="${escHtml(STATE.newDeviceName || "")}" placeholder="设备备注，如 工作室主电脑" style="flex:1;min-width:170px" />
          <button class="btn btn-primary btn-sm tap-btn" id="btnIssueDevice" type="button">生成 30 天配对码</button>
        </div>
        ${STATE.issuedDeviceBanner ? `
          <div class="sub-panel" id="issuedDeviceBanner" style="border-color:var(--brand-line);background:var(--brand-soft)">
            <div class="kv-line">
              <strong>新配对码（${escHtml(STATE.issuedDeviceBanner.label)}）</strong>
              <div style="display:flex;gap:6px">
                <button class="btn btn-primary btn-xs" data-copy-txt="${escHtml(STATE.issuedDeviceBanner.pairingCode)}" data-copy-lbl="配对码" type="button">复制配对码</button>
                <button class="btn btn-ghost btn-xs" id="btnDismissIssuedBanner" type="button">收起</button>
              </div>
            </div>
            <div class="mono-code" style="word-break:break-all;font-size:11px">${escHtml(STATE.issuedDeviceBanner.pairingCode)}</div>
          </div>
        ` : ""}
        <div id="authorizedDevicesList" style="display:flex;flex-direction:column;gap:6px">
          ${devices.length ? devices.map((d) => `
            <div class="row-item" style="padding:8px 10px">
              <div>
                <strong>${escHtml(d.name || d.deviceId)}</strong>
                <span class="badge ${d.active && !d.revoked ? "b-ok" : "b-muted"}" style="margin-left:5px">${d.revoked ? "已停用" : d.active ? "生效中" : "已过期"}</span>
                <div class="q-sub">${escHtml(DEVICE_TYPE_LABELS[d.deviceType] || d.deviceType || "设备")} · 到期 ${escHtml(formatCstDateTime(d.expiresAt))}</div>
              </div>
              ${!d.revoked ? `<button class="btn btn-danger btn-xs" data-revoke-dev="${escHtml(d.deviceId)}" type="button">停用</button>` : ""}
            </div>
          `).join("") : `<div class="q-sub">暂无已授权设备。</div>`}
        </div>
      </div>

      <div class="apple-card" style="padding:16px;display:flex;flex-direction:column;gap:12px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <strong style="font-size:var(--fs-md)">最近风控验证记录</strong>
          <button class="btn btn-ghost btn-xs tap-btn" data-refresh-risk-incidents${!STATE.wsOnline || STATE.wsRiskIncidentsLoading ? " disabled" : ""} type="button">${STATE.wsRiskIncidentsLoading ? "刷新中…" : "刷新"}</button>
        </div>
        ${riskBodyHtml}
      </div>
    </div>
  `;
}

function renderSettingsMoreSection(cfg) {
  const tax = getTaxMetrics();
  const an = STATE.analytics || { styleMetrics: [], excessStock: { weaverExcessQty: 0, returnStationQty: 0, totalQty: 0 }, auditLogs: [] };
  const d1Pct = Math.min(100, Math.round((Number(cfg.entity.d1SlotsUsed || 0) / Math.max(1, Number(cfg.entity.doudianSlotLimit || 500))) * 100));
  const d2Pct = Math.min(100, Math.round((Number(cfg.entity.d2SlotsUsed || 0) / Math.max(1, Number(cfg.entity.doudianSlotLimit || 500))) * 100));
  const openDlq = STATE.deadLetters || [];

  return `
    <div style="display:flex;flex-direction:column;gap:16px">
      <h2 class="type-title">更多设置</h2>
      <details class="apple-card" id="cfgTaxRow" style="padding:16px" open>
        <summary style="cursor:pointer;font-weight:600;font-size:14px">主体切换（个体户 / 公司）与微信收款号</summary>
        <div style="margin-top:14px;padding-top:14px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:12px">
        <div class="price-grid-3">
          <label style="display:flex;flex-direction:column;gap:4px">
            <span class="q-sub">当前主体</span>
            <select id="cfgLegalEntity" class="grouped-select">
              <option value="sole_prop"${cfg.entity.legalEntityId === "sole_prop" ? " selected" : ""}>个体工商户</option>
              <option value="ltd"${cfg.entity.legalEntityId === "ltd" ? " selected" : ""}>有限责任公司</option>
            </select>
          </label>
          <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">月营收提醒线（元）</span><input id="cfgTaxWarn" class="grouped-input tabular" type="number" value="${escHtml(fenToInputYuan(cfg.entity.monthlyRevenueTaxAlertFen))}" /></label>
          <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">月营收刹车线（元）</span><input id="cfgTaxBrake" class="grouped-input tabular" type="number" value="${escHtml(fenToInputYuan(cfg.entity.taxBrakeFen))}" /></label>
          <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">村镇自寄运费补贴（元）</span><input id="cfgSelfShip" class="grouped-input tabular" type="number" step="0.5" value="${escHtml(fenToInputYuan(cfg.entity.selfShipReimbFen))}" /></label>
          <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">旧商户号</span><input id="cfgOldMch" class="grouped-input" value="${escHtml(cfg.entity.oldMchId)}" /></label>
          <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">新商户号</span><input id="cfgNewMch" class="grouped-input" value="${escHtml(cfg.entity.newMchId)}" /></label>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:var(--fs-xs)"><input type="checkbox" id="cfgOpenidRebind" ${cfg.entity.allowOpenidRebind ? "checked" : ""} /> 允许主体迁移时自动换绑微信账号</label>
          <button class="btn btn-primary btn-sm tap-btn" id="btnSaveEntityCfg" type="button">保存店铺设置</button>
        </div>
        <div class="row-item" style="padding:8px 10px">
          <div><strong>织女合作协议（${escHtml(cfg.legal.contractVersion)}）</strong><div class="q-sub">${escHtml(cfg.legal.contractTitle)} · 主店槽位 ${d1Pct}% · 备店 ${d2Pct}%</div></div>
          <button class="btn btn-ghost btn-xs" id="btnToggleLegalEditor" type="button">${STATE.showLegalEditor ? "收起" : "编辑协议"}</button>
        </div>
        ${STATE.showLegalEditor ? `
          <div style="display:flex;flex-direction:column;gap:8px;padding-top:6px;border-top:1px solid var(--line)">
            <div class="price-grid-3">
              <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">版本号</span><input id="cfgLegalVersion" class="grouped-input" value="${escHtml(cfg.legal.contractVersion)}" /></label>
              <label style="display:flex;flex-direction:column;gap:4px;grid-column:span 2"><span class="q-sub">协议标题</span><input id="cfgLegalTitle" class="grouped-input" value="${escHtml(cfg.legal.contractTitle)}" /></label>
            </div>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">签约页摘要</span><input id="cfgLegalSummary" class="grouped-input" value="${escHtml(cfg.legal.contractSummary)}" /></label>
            <label style="display:flex;flex-direction:column;gap:4px"><span class="q-sub">协议正文</span><textarea id="cfgLegalBody" class="grouped-input" rows="3">${escHtml(cfg.legal.contractBody)}</textarea></label>
            <button class="btn btn-primary btn-xs" id="btnSaveLegalCfg" style="align-self:flex-end" type="button">保存协议版本</button>
          </div>
        ` : ""}
        </div>
      </details>

      ${(an.styleMetrics || []).length ? `<div class="apple-card tabular" style="padding:16px;display:flex;flex-direction:column;gap:8px">
        <strong style="font-size:var(--fs-md)">各款式销量与返工情况</strong>
        ${an.styleMetrics.map((m) => `
          <div class="row-item" style="padding:8px 10px">
            <div><strong>${escHtml(m.name || m.skuCode)}</strong> <span class="q-sub">${escHtml(m.skuCode)}</span><div class="q-sub">销量 ${m.soldQty} 件 · 返工率 ${m.reworkRatePct}% · 工钱 ¥${fenToYuan(m.craftFeeFen)}</div></div>
            <span class="badge ${m.reworkRatePct > 10 ? "b-warn" : "b-ok"}">${m.riskClass === "core" ? "常规款" : "特色款"}</span>
          </div>
        `).join("")}
      </div>` : ""}

      <div class="apple-card tabular" id="cfgHealthCard" style="padding:16px;display:flex;flex-direction:column;gap:10px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="font-size:var(--fs-md)">系统巡检与应急入口</strong>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-ghost btn-xs" data-tab="csv" type="button">手动导表兜底</button>
            <button class="btn btn-ghost btn-xs" data-tab="cs" type="button">客服与售后看板</button>
            <button class="btn btn-soft btn-xs" id="btnRefreshHealth" type="button">刷新状态</button>
          </div>
        </div>
        ${STATE.health ? `<div class="q-sub">云端状态：${STATE.health.status === "green" ? "正常" : STATE.health.status === "yellow" ? "有提醒" : "需处理"} · ${escHtml(STATE.health.checks?.ledgerReconcile?.summary || "账本平衡")} · 更新于 ${escHtml(formatCstDateTime(STATE.health.checkedAt))}</div>` : `<div class="q-sub">点右上角「刷新状态」可查看云端账本与队列详情。</div>`}
        ${openDlq.length ? openDlq.map((dl) => `
          <div class="row-item" style="padding:8px 10px">
            <div><strong>${escHtml(dl.operation || dl.id)}</strong><div class="q-sub">${escHtml(dl.errorMessage || "")}</div></div>
            <button class="btn btn-soft btn-xs" data-resolve-dlq="${escHtml(dl.id)}" type="button">标为已处理</button>
          </div>
        `).join("") : `<div class="q-sub">当前没有失败积压任务。</div>`}
      </div>
    </div>
  `;
}

function renderSettingsHub(forcedSection) {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const cfg = getSettingsDefaults();
  const sec = forcedSection || STATE.settingsSection || "auto";
  const sections = [
    ["auto", "自动规则"],
    ["weaver", "织女与袋码"],
    ["money", "账单与报表"],
    ["device", "本机与表格"],
    ["more", "更多设置"],
  ];
  let bodyHtml = "";
  if (sec === "weaver") bodyHtml = renderSettingsWeaverSection(cfg);
  else if (sec === "money") bodyHtml = renderSettingsMoneySection(cfg);
  else if (sec === "device") bodyHtml = renderSettingsDeviceSection(cfg);
  else if (sec === "more") bodyHtml = renderSettingsMoreSection(cfg);
  else bodyHtml = renderSettingsAutoSection(cfg);

  return `
    <div class="page-wrap">
      <div class="two-col-shell is-settings">
        <nav class="sidebar-nav" aria-label="设置分类">
          ${sections.map(([k, lbl]) => `
            <button class="sidebar-nav-btn tap-btn${sec === k ? " active" : ""}" data-settings-sec="${k}" aria-current="${sec === k ? "page" : "false"}" type="button">${escHtml(lbl)}</button>
          `).join("")}
        </nav>
        <main style="min-width:0">${bodyHtml}</main>
      </div>
    </div>
  `;
}

function renderCsvView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const cfg = getSettingsDefaults();
  const inTransit = STATE.overview?.inTransitPackages || [];
  return `
    <div class="page-wrap">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <div>
          <h1 class="type-title">手动导入抖店表格</h1>
          <div class="q-sub" style="margin-top:2px">仅在单量过大或电脑助手离线时作为备用</div>
        </div>
        <button class="btn btn-ghost btn-sm tap-btn" data-tab="inbox" type="button">← 返回待处理</button>
      </div>
      <div class="apple-card" style="padding:16px;display:flex;flex-direction:column;gap:14px">
        <div class="sub-panel">
          <div class="kv-line"><strong>第 1 / 2 步 · 订单表与退单表</strong><span class="badge b-brand">冷静期：预售 ${cfg.doudian.presaleCoolMin} 分 / 现货 ${cfg.doudian.spotCoolMin} 分</span></div>
          <div class="row-item"><label for="csvOrderFile">① 抖店订单表 (.csv)${STATE.csvOrderFileName ? ` · 已选 ${escHtml(STATE.csvOrderFileName)} (${STATE.csvOrderRows.length} 行)` : ""}</label><input id="csvOrderFile" type="file" accept=".csv,.txt" /></div>
          <div class="row-item"><label for="csvRefundFile">② 抖店退单表 (.csv)${STATE.csvRefundFileName ? ` · 已选 ${escHtml(STATE.csvRefundFileName)} (${(STATE.csvRefundRows || []).length} 行)` : ""}</label><input id="csvRefundFile" type="file" accept=".csv,.txt" /></div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <div style="display:flex;gap:14px;flex-wrap:wrap">
              <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" id="chkZeroRefund" ${STATE.csvZeroRefund ? "checked" : ""} /> 今日无退单</label>
              <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" id="chkAutoDispatchNow" ${STATE.csvAutoDispatchNow ? "checked" : ""} /> 立即派单</label>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button class="btn btn-ghost btn-sm" data-csv-op="demo_seed" type="button">载入 2 笔测试单</button>
              <button class="btn btn-primary btn-sm" data-csv-op="step12" type="button">导入订单与退单</button>
            </div>
          </div>
          ${STATE.csvStep12Summary ? `<div class="transparent-box">${escHtml(STATE.csvStep12Summary)}</div>` : ""}
        </div>

        <div class="sub-panel">
          <div class="kv-line"><strong>第 3 步 · 包裹中心物流表</strong></div>
          <div class="row-item">
            <label for="csvLogFile">③ 包裹中心导出表 (.xlsx / .csv)${STATE.csvLogFileName ? ` · 已解析 ${STATE.csvLogRows.length} 单` : ""}</label>
            <input id="csvLogFile" type="file" accept=".xlsx,.csv" />
            <button class="btn btn-primary btn-sm" data-csv-op="step3" type="button">导入物流与揽收</button>
          </div>
          ${STATE.csvStep3Summary ? `<div class="transparent-box">${escHtml(STATE.csvStep3Summary)}</div>` : ""}
        </div>

        <div class="sub-panel">
          <div class="kv-line"><strong>第 4 步 · 在线寄件运费账单</strong></div>
          <div class="row-item">
            <label for="csvBillFile">④ 在线寄件运费账单 (.xlsx / .csv)${STATE.csvBillFileName ? ` · 已解析 ${STATE.csvBills.length} 笔` : ""}</label>
            <input id="csvBillFile" type="file" accept=".xlsx,.csv" />
            <button class="btn btn-primary btn-sm" data-csv-op="step4" type="button">核对运费账单</button>
          </div>
          ${STATE.csvStep4Summary ? `<div class="transparent-box">${escHtml(STATE.csvStep4Summary)}</div>` : ""}
        </div>
      </div>

      ${inTransit.length ? `<div class="apple-card tabular" style="padding:16px;display:flex;flex-direction:column;gap:8px">
        <strong style="font-size:var(--fs-md)">在途包裹手动确认签收</strong>
        ${inTransit.map((pkg) => `
          <div class="row-item" style="padding:8px 10px">
            <div><strong>${escHtml(pkg.packageId)} · ${escHtml(pkg.orderId)}</strong><div class="q-sub">运单 ${escHtml(pkg.trackingNo || "待回流")} · 揽收 ${escHtml(formatCstDateTime(pkg.pickedUpAt))}</div></div>
            <button class="btn btn-ok btn-xs" data-confirm-signed="${escHtml(pkg.packageId)}" type="button">确认签收</button>
          </div>
        `).join("")}
      </div>` : ""}
    </div>
  `;
}

function renderSecondaryPages(tab) {
  if (tab === "csv") return renderCsvView();
  if (tab === "people" || tab === "funnel_cfg") return renderSettingsHub("weaver");
  if (tab === "finance") return renderSettingsHub("money");
  if (tab === "analytics") return renderSettingsHub("more");
  if (tab === "media") return renderProductStudioView();
  return renderSettingsHub();
}

function captureActiveFocus(root) {
  const el = document.activeElement;
  if (!el || !root.contains(el) || !el.id) return null;
  const tag = el.tagName;
  const isText = tag === "INPUT" || tag === "TEXTAREA";
  return {
    id: el.id,
    selectionStart: isText && typeof el.selectionStart === "number" ? el.selectionStart : null,
    selectionEnd: isText && typeof el.selectionEnd === "number" ? el.selectionEnd : null,
  };
}

function restoreActiveFocus(snapshot) {
  if (!snapshot) return;
  const next = document.getElementById(snapshot.id);
  if (!next || typeof next.focus !== "function") return;
  next.focus({ preventScroll: true });
  if (snapshot.selectionStart !== null && typeof next.setSelectionRange === "function") {
    try {
      next.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd ?? snapshot.selectionStart);
    } catch { /* non-selectable input type such as checkbox or number */ }
  }
}

/**
 * Scoped DOM patch for workstation WebSocket ticks: updates only the helper status pill
 * and right autopilot rail without rebuilding `.workspace-pane` or stealing active form focus.
 */
function computeUnifiedStatus() {
  const recon = STATE.overview?.latestReconcileStatus;
  const reconOk = !recon || (recon.ok === true && Number(recon.mismatchCount ?? 0) === 0);
  const healthStatus = STATE.health?.status || "unknown";
  const openDlqCnt = STATE.deadLetters?.length || Number(STATE.health?.checks?.deadLetters?.metrics?.openCount ?? 0);
  const sc = STATE.selfCheckReport || STATE.wsSnapshot?.lastSelfCheck || null;
  const riskPaused = STATE.wsSnapshot?.riskPaused || null;
  const wsExceptions = Array.isArray(STATE.wsSnapshot?.exceptions) ? STATE.wsSnapshot.exceptions : [];

  if (riskPaused) return { cls: "is-err", label: "待人工验证", title: riskPaused.reason || "抖店触发验证，点开查看并恢复" };
  if (!reconOk || healthStatus === "red" || sc?.status === "red" || wsExceptions.length > 0) {
    const why = !reconOk ? "账本有差" : sc?.status === "red" ? "体检异常" : wsExceptions.length ? `拦截 ${wsExceptions.length}` : "云端异常";
    return { cls: "is-err", label: why, title: "存在需要查看的运行异常，点开总览处理" };
  }
  if (!STATE.wsOnline) {
    return { cls: "is-offline", label: "助手离线", title: "本机电脑助手未连接，点开查看状态或一键重启" };
  }
  if (healthStatus === "yellow" || openDlqCnt > 0 || sc?.status === "yellow") {
    return { cls: "is-offline", label: openDlqCnt > 0 ? `预警(${openDlqCnt})` : "有预警", title: "运行存在提醒项，点开查看详情" };
  }
  return { cls: "", label: "运行正常", title: "云端账本、抖店会话与本机助手均运行正常，点开查看体检总览" };
}

export function renderWorkstationRailOnly() {
  document.body.classList.toggle("helper-offline", !STATE.wsOnline);
  const pill = document.getElementById("btnHelperStatus");
  if (pill) {
    const st = computeUnifiedStatus();
    const shortLbl = st.label === "运行正常" ? "正常" : st.label;
    pill.classList.toggle("is-offline", st.cls === "is-offline");
    pill.classList.toggle("is-err", st.cls === "is-err");
    pill.title = st.title;
    pill.setAttribute("aria-label", `查看系统状态：${shortLbl}`);
    const lbl = pill.querySelector("span:last-child");
    if (lbl) lbl.textContent = shortLbl;
  }
  const banner = document.getElementById("dispatchCard");
  if (banner && isAdminAuthed() && STATE.tab === "inbox") {
    const focusSnap = captureActiveFocus(banner);
    banner.outerHTML = renderAutopilotBanner();
    restoreActiveFocus(focusSnap);
  }
}

export function renderAll() {
  document.body.classList.toggle("helper-offline", !STATE.wsOnline);
  const root = document.getElementById("appRoot");
  const focusSnap = root ? captureActiveFocus(root) : null;
  const openTickets = getDedupedOpenTickets().length;
  const wsExcCnt = Array.isArray(STATE.wsSnapshot?.exceptions) ? STATE.wsSnapshot.exceptions.length : 0;
  const openCnt = STATE.tasks.length + wsExcCnt + openTickets;
  const unifiedSt = computeUnifiedStatus();

  let workspaceHtml = "";
  if (STATE.tab === "inbox") workspaceHtml = renderInboxView();
  else if (STATE.tab === "cs") workspaceHtml = `<div class="page-wrap" style="max-width:1160px"><div style="display:flex;align-items:center;justify-content:space-between;gap:8px"><h1 class="type-title">客服与售后</h1><button class="btn btn-ghost btn-sm tap-btn" data-tab="inbox" type="button">← 返回待处理</button></div>${renderCsView()}</div>`;
  else if (STATE.tab === "product") workspaceHtml = renderProductStudioView();
  else workspaceHtml = renderSecondaryPages(STATE.tab);

  const primaryTabs = NAV_TABS.filter((x) => !x.sep && x.primary);
  const activeParentKey = getParentNavKey(STATE.tab);
  const dbMode = getActiveDbMode();
  const canSwitchDb = isLoopbackOriginPage();
  const envSwitchHtml = canSwitchDb
    ? `<div class="env-switch" id="envSwitchGroup" role="group" aria-label="切换测试库或正式库">
        <button class="env-btn is-local${dbMode === "local" ? " active" : ""}" data-switch-db="local" aria-pressed="${dbMode === "local" ? "true" : "false"}" type="button" title="本机测试库（演练用，不影响真实店铺）">测试</button>
        <button class="env-btn is-cloud${dbMode === "cloud" ? " active" : ""}" data-switch-db="cloud" aria-pressed="${dbMode === "cloud" ? "true" : "false"}" type="button" title="线上真实数据库">正式</button>
      </div>`
    : `<span class="env-pill-static is-cloud" title="当前连接线上真实数据库">正式</span>`;

  const renderTabBtns = () => primaryTabs.map((item) => {
    const isActive = activeParentKey === item.key;
    const badgeHtml = item.key === "inbox" && openCnt > 0
      ? `<span class="nav-count-pill tabular">${openCnt}</span>`
      : "";
    return `<button class="seg-nav-btn tap-btn${isActive ? " active" : ""}" data-tab="${item.key}" aria-current="${isActive ? "page" : "false"}" type="button"><span>${escHtml(item.lbl)}</span>${badgeHtml}</button>`;
  }).join("");

  const shortStatusLbl = unifiedSt.label === "运行正常" ? "正常" : unifiedSt.label;

  document.getElementById("appRoot").innerHTML = `
    <header class="glass-topbar tabular" id="topChromeHeader">
      <div class="glass-topbar-inner">
        <div class="topbar-brand-group">
          <span class="topbar-brand-title">无限天真</span>
          ${envSwitchHtml}
        </div>

        <nav class="seg-nav desktop-nav-seg" aria-label="主导航">${renderTabBtns()}</nav>

        <div class="topbar-actions-group">
          <button class="topbar-chip tap-btn" id="btnOpenSpotlight" type="button" aria-label="搜索单号、织女或设置" title="搜订单号、快递号、织女或设置 (⌘K)">
            <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.6-3.6"/></svg>
            <span class="hide-sm">搜索</span>
            <kbd class="hide-sm">⌘K</kbd>
          </button>
          <button class="topbar-status-btn tap-btn${unifiedSt.cls ? ` ${unifiedSt.cls}` : ""}" id="btnHelperStatus" type="button" aria-label="查看系统状态：${escHtml(shortStatusLbl)}" title="${escHtml(unifiedSt.title)}">
            <span class="helper-dot" aria-hidden="true"></span><span class="hide-sm">${escHtml(shortStatusLbl)}</span>
          </button>
          <button class="topbar-chip tap-btn" id="btnOpenAuth" type="button" title="管理员账号与退出">${isAdminAuthed() ? "账号" : "登录"}</button>
        </div>
      </div>
      <nav class="mobile-nav-row" aria-label="移动端主导航"><div class="seg-nav">${renderTabBtns()}</div></nav>
    </header>

    <div class="main-shell">
      <div class="workspace-pane">${workspaceHtml}</div>
    </div>
  `;
  if (typeof window !== "undefined" && window.scrollY > 4) {
    document.getElementById("topChromeHeader")?.classList.add("is-scrolled");
  }
  restoreActiveFocus(focusSnap);
}

export function renderCoolingModalBody() {
  const cfg = getSettingsDefaults().doudian;
  const list = STATE.overview?.coolingOrders || [];
  document.getElementById("coolTitle").textContent = `新单冷静期队列（预售 ${cfg.presaleCoolMin} 分 / 现货 ${cfg.spotCoolMin} 分 · 共 ${list.length} 笔）`;
  document.getElementById("coolingList").innerHTML = list.length
    ? list.map((o) => `
      <div class="row-item">
        <div><strong>${escHtml(o.externalOrderIds?.[0] || o.packageId)} · ${escHtml(o.skuSummary)}</strong><div class="q-sub">渠道 ${escHtml(o.channel)} · ${o.remainMin > 0 ? `预计剩余 ${o.remainMin} 分钟自动派单` : "冷静期已满，等待下一轮派单"}</div></div>
        <span class="badge ${o.remainMin > 0 ? "b-brand" : "b-ok"}">${o.remainMin > 0 ? "冷静观察中" : "待下轮派单"}</span>
      </div>
    `).join("")
    : `<div class="q-sub">当前无处于冷静期等待中的订单包裹。</div>`;
}

export function renderAuthModalBody() {
  const el = document.getElementById("authModalBody");
  const authed = isAdminAuthed();
  const cfg = getSettingsDefaults();
  const dbMode = getActiveDbMode();
  const envBadge = dbMode === "local"
    ? `<span class="badge b-warn">本机测试库（演练环境）</span>`
    : `<span class="badge b-ok">线上真实数据库（CloudBase）</span>`;
  if (authed) {
    el.innerHTML = `
      <div class="sub-panel">
        <div class="kv-line"><span>当前数据库</span>${envBadge}</div>
        <div class="kv-line"><span>当前登录账号</span><strong>${escHtml(STATE.adminUser)}</strong></div>
        <div class="kv-line"><span>后台网关地址</span><span class="mono-code">${escHtml(STATE.endpointUrl)}</span></div>
        <div class="kv-line"><span>当前抖店驱动通道</span><span class="badge b-brand">${cfg.doudian.driver === "ego_cdp" ? "个体店浏览器 (ego_cdp)" : "有限公司官方 API (doudian_openapi)"}</span></div>
        <div class="kv-line"><span>有效授权设备</span><strong>${cfg.devices.filter((d) => d.active).length} 台</strong></div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap">
        <button class="btn btn-soft btn-sm" id="btnAuthGoSettings" type="button">去管理设备配对</button>
        <button class="btn btn-danger btn-sm" id="btnAdminLogout" type="button">退出登录 / 锁屏</button>
      </div>
    `;
  } else {
    el.innerHTML = `
      <div class="kv-line" style="margin-bottom:2px"><span class="q-sub">目标数据库</span>${envBadge}</div>
      <div class="field"><label for="inpAuthPasscode">运营口令（Passcode）</label><input id="inpAuthPasscode" type="password" placeholder="输入运营口令" autocomplete="current-password" /></div>
      <details style="margin-top:2px">
        <summary class="q-sub" style="cursor:pointer;user-select:none">高级：查看或修改后台网关地址</summary>
        <div class="field" style="margin-top:6px"><label for="inpAuthEndpoint">CloudBase / 本地 HTTP 网关地址</label><input id="inpAuthEndpoint" value="${escHtml(STATE.endpointUrl || `${location.origin}/wxtz-api`)}" /></div>
      </details>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px">
        <button class="btn btn-primary btn-sm" id="btnAdminLoginSubmit" type="button">验证口令并登录</button>
      </div>
    `;
  }
}

export function renderSafeStockModalBody() {
  const s = STATE.safeStock;
  const tax = getTaxMetrics();
  const papaWeight = 100 - s.sasaWeightPct;
  const planEntries = s.plan ? Object.entries(s.plan) : [];
  const remainingBeforeBrake = Math.max(0, tax.brakeYuan - tax.salesYuan);
  document.getElementById("safeStockBody").innerHTML = `
    <div class="form-grid-2">
      <div class="field">
        <label for="inpSsHorizon">制作窗口天数 H（天）</label>
        <input id="inpSsHorizon" type="number" min="1" max="15" value="${s.horizonDays}" />
      </div>
      <div class="field">
        <label for="inpSsWeight">主款 sasa 工时占比（%，papa 自动 ${papaWeight}%）</label>
        <input id="inpSsWeight" type="number" min="0" max="100" step="5" value="${s.sasaWeightPct}" />
      </div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn btn-soft btn-xs" id="btnSsCalc" type="button">重新实时演算可售库存</button>
      <button class="btn btn-ghost btn-xs" id="btnSsXlsx" type="button">下载官方 .xlsx 库存表</button>
    </div>
    ${planEntries.length ? `
      <div class="section-split">
        ${planEntries.map(([sku, v]) => `
          <div class="sub-panel">
            <div class="kv-line"><strong>${escHtml(sku)}</strong><span class="badge b-brand">推荐可售 ${v.totalSafeQty} 件</span></div>
            <div class="q-sub">现货余货 ${v.readyStock} + 排产净产能 ${v.craftCapacity}</div>
          </div>
        `).join("")}
      </div>
    ` : `<div class="q-sub">点击「立即从云端演算」读取实时产能与余货上限。</div>`}
    <div class="${tax.salesYuan >= tax.warnYuan ? "guard-note" : "transparent-box"}">
      本月已卖 ¥${tax.salesYuan.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} · 提醒线 ¥${tax.warnYuan.toLocaleString("zh-CN")} · 刹车线 ¥${tax.brakeYuan.toLocaleString("zh-CN")}（距刹车还剩 ¥${remainingBeforeBrake.toLocaleString("zh-CN", { maximumFractionDigits: 0 })}）
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;border-top:1px solid var(--line);padding-top:10px">
      <button class="btn btn-ghost btn-sm" id="btnSsCancel" type="button">关闭</button>
      <button class="btn btn-primary btn-sm" id="btnSsPush" type="button">通过本机助手同步库存到抖店</button>
    </div>
  `;
}

export function renderOfflineShipModalBody() {
  const w = getDispatchGroups().find((x) => x.weaverId === STATE.offlineShipWeaverId);
  if (!w) return;
  const orderCsv = w.orderNos.join(",");
  document.getElementById("offlineShipBody").innerHTML = `
    <div class="sub-panel">
      <div class="kv-line"><strong>${escHtml(w.weaverNo)}（${w.pkgs} 包）</strong><span class="badge ${w.mixRiskCls}">${escHtml(w.mixRisk)}</span></div>
      <div class="kv-line"><span class="q-sub">1. 逗号分隔订单号串</span><button class="btn btn-soft btn-compact" data-copy-txt="${escHtml(orderCsv)}" data-copy-lbl="逗号订单号串" type="button">一键复制</button></div>
      <div class="mono-code" style="word-break:break-all">${escHtml(orderCsv || "无")}</div>
      <div class="kv-line"><span class="q-sub">2. 织女短码</span><button class="btn btn-soft btn-compact" data-copy-txt="${escHtml(w.weaverNo)}" data-copy-lbl="织女短码" type="button">一键复制</button></div>
      <div class="mono-code">${escHtml(w.weaverNo)}</div>
      <div class="kv-line"><span class="q-sub">3. 抖店动态发件别名</span><button class="btn btn-soft btn-compact" data-copy-txt="${escHtml(w.senderAlias)}" data-copy-lbl="动态发件别名" type="button">一键复制</button></div>
      <div class="mono-code">${escHtml(w.senderAlias)}</div>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px">
      <button class="btn btn-ghost btn-sm" id="btnOffShipCancel" type="button">关闭</button>
    </div>
  `;
}

export function renderSettlementModalBody() {
  const all = [...(STATE.overview?.openSettlementBatches || []), ...(STATE.overview?.settledBatches || [])];
  const b = all.find((x) => (x._id || x.batchId) === STATE.activeSettleBatchId) || all[0];
  if (!b) return;
  const bid = b._id || b.batchId || "";
  const items = Array.isArray(b.items) ? b.items : [];
  const totalFen = Number(b.totalAmountFen || 0);
  const failedItems = items.filter((it) => STATE.settleFailedMap.has(it.weaverId));
  const failedFen = failedItems.reduce((s, it) => s + Number(it.amountFen || 0), 0);
  const okFen = Math.max(0, totalFen - failedFen);
  const isOpen = b.status === "exported" || b.status === "confirming";

  document.getElementById("settlementBody").innerHTML = `
    <div class="sub-panel">
      <div class="kv-line"><strong>批次 ${escHtml(bid)}</strong><span class="badge ${b.status === "paid" || b.status === "settled" ? "b-ok" : b.status === "voided" ? "b-muted" : "b-warn"}">${escHtml(b.status)}</span></div>
      <div class="kv-line"><span>原始批次总额：¥${fenToYuan(totalFen)}（${b.payeeCount || items.length} 人）</span><strong>本次核销落账：¥${fenToYuan(okFen)}（剔除退票 ${failedItems.length} 人）</strong></div>
    </div>
    ${items.length ? `
      <div class="sec-lbl"><span>勾选网银退票失败织女（failedWeaverIds，自动退回待结余额）</span></div>
      <div style="display:flex;flex-direction:column;gap:6px">
        ${items.map((it) => {
          const isFailed = STATE.settleFailedMap.has(it.weaverId);
          return `<div class="row-item" style="padding:8px 10px">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
              <input type="checkbox" data-settle-fail="${escHtml(it.weaverId)}" ${isFailed ? "checked" : ""} ${!isOpen ? "disabled" : ""} />
              <div><strong>${escHtml(it.weaverNo || it.weaverId)} · ${escHtml(it.realName || "")}</strong><div class="q-sub">应发 ¥${fenToYuan(it.amountFen || 0)}</div></div>
            </label>
            <span class="badge ${isFailed ? "b-err" : "b-ok"}">${isFailed ? "退票剔除" : "正常汇出"}</span>
          </div>`;
        }).join("")}
      </div>
    ` : `<div class="q-sub">点击下方按钮确认整批 ¥${fenToYuan(totalFen)} 已完成对公网银汇出并写入复式账本。</div>`}
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;border-top:1px solid var(--line);padding-top:10px">
      <button class="btn btn-err btn-sm" id="btnSettleVoid" ${!isOpen ? "disabled" : ""} type="button">作废整批（voidSettlementBatch）</button>
      <div style="display:flex;gap:8px">
        <button class="btn btn-ghost btn-sm" id="btnSettleCancel" type="button">取消</button>
        <button class="btn btn-primary btn-sm" id="btnSettleConfirm" ${!isOpen ? "disabled" : ""} type="button">确认核销 ¥${fenToYuan(okFen)} 并写复式账本</button>
      </div>
    </div>
  `;
}

export function renderReviewerModalBody() {
  const rev = (STATE.reviewers || []).find((r) => r._id === STATE.editingReviewerId);
  document.getElementById("revModalTitle").textContent = rev ? `编辑专职审核员 · ${rev.displayName}` : "新增专职审核员账号";
  document.getElementById("reviewerModalBody").innerHTML = `
    <div class="field"><label for="inpRevName">审核员姓名</label><input id="inpRevName" value="${escHtml(rev ? rev.displayName : "")}" placeholder="例如：周岚" /></div>
    <div class="field"><label for="inpRevAcc">织女端隐藏入口登录账号</label><input id="inpRevAcc" value="${escHtml(rev ? rev.username : "")}" ${rev ? "readonly" : ""} placeholder="例如：reviewer_zhou" /></div>
    <div class="field"><label for="inpRevPwd">${rev ? "重置登录口令（留空不修改）" : "初始登录口令"}</label><input id="inpRevPwd" type="password" placeholder="${rev ? "留空不修改" : "设置至少 6 位口令"}" /></div>
    <div class="field">
      <label for="selRevBound">防自审绑定织女（boundUserId，禁止审核该织女成品）</label>
      <select id="selRevBound">
        <option value="">无关联织女（外部专职审核员）</option>
        ${(STATE.weavers || []).map((w) => `<option value="${escHtml(w.userId)}"${rev && rev.boundUserId === w.userId ? " selected" : ""}>${escHtml(w.weaverNo)} · ${escHtml(w.name)}（${escHtml(w.region)}）</option>`).join("")}
      </select>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:6px">
      <button class="btn btn-ghost btn-sm" id="btnRevCancel" type="button">取消</button>
      <button class="btn btn-primary btn-sm" id="btnRevSave" type="button">保存审核员配置</button>
    </div>
  `;
}

export function renderVideoPickerModalBody() {
  const target = STATE.vidPickTarget;
  if (!target) return;
  const part = STATE.prod.parts[target.partIdx];
  const rd = part?.rounds?.[target.roundIdx];
  if (!rd) return;
  document.getElementById("vidPickTitle").textContent = `为 ${part.name} · ${rd.r} 挂载针法短视频`;
  document.getElementById("videoPickerBody").innerHTML = `
    <div class="q-sub">挂载后织女端歌词式图解仅在这一圈亮起短视频图标，播放时不抢听书音频焦点。</div>
    ${STITCH_VIDEOS.map((v) => `
      <div class="row-item" style="padding:8px 10px">
        <div><strong>${escHtml(v.title)}</strong><div class="q-sub">${escHtml(v.id)}</div></div>
        <button class="btn ${rd.videoId === v.id ? "btn-primary" : "btn-soft"} btn-xs" data-pick-vid="${escHtml(v.id)}" type="button">${rd.videoId === v.id ? "当前已挂 ✓" : "选择挂载"}</button>
      </div>
    `).join("")}
    <div style="display:flex;justify-content:space-between;padding-top:6px">
      <button class="btn btn-ghost btn-xs" data-pick-vid="" type="button">清除本圈短视频</button>
      <button class="btn btn-ghost btn-xs" id="btnVidPickDone" type="button">关闭</button>
    </div>
  `;
}

export function renderLightboxContent() {
  const lbBody = document.getElementById("lbBody");
  const approveBtn = document.getElementById("btnLbApprove");
  const refBtn = document.getElementById("btnLbToggleRef");
  const task = [...STATE.tasks, ...STATE.resolvedToday].find((t) => t.id === STATE.lbTaskId);
  if (!task || !task.photos) return;
  const photo = task.photos[STATE.lbPhotoIdx] || task.photos[0];
  document.getElementById("lbTitle").textContent = `实拍放大 · ${photo.label}（${STATE.lbPhotoIdx + 1} / ${task.photos.length}）`;
  refBtn.textContent = STATE.lbCompareRef ? "隐藏标准参考图" : "并排对照标准参考图";
  refBtn.className = `btn ${STATE.lbCompareRef ? "btn-primary" : "btn-soft"} btn-xs`;
  document.getElementById("lbChecklist").textContent = "必检：尺寸比例 · 五官对称 · 填充饱满无露棉 · 收口无线头";

  lbBody.className = `lightbox-grid${STATE.lbCompareRef ? " split" : ""}`;
  lbBody.innerHTML = `
    <div class="lightbox-img">
      <span class="badge b-brand">织女实拍 · ${escHtml(photo.label)}</span>
      ${photo.url ? `<img src="${escHtml(photo.url)}" alt="${escHtml(photo.label)}" />` : `<strong style="font-size:var(--fs-md)">${escHtml(photo.cap)}</strong>`}
    </div>
    ${STATE.lbCompareRef ? `
      <div class="lightbox-img ref">
        <span class="badge b-ok">${escHtml(photo.refTitle)}</span>
        <strong style="font-size:var(--fs-md)">${escHtml(photo.refCap)}</strong>
        <span style="font-size:var(--fs-xs);color:var(--ok)">来源：产品图解台 SKU 质检标准基准</span>
      </div>
    ` : ""}
  `;
  if (task.done) {
    approveBtn.disabled = true;
    approveBtn.textContent = "本单已处理";
  } else if (task.id === STATE.selectedId && task.rejectChips && STATE.rejectChips.size > 0) {
    approveBtn.disabled = true;
    approveBtn.textContent = `已选 ${STATE.rejectChips.size} 项瑕疵（无法放行）`;
  } else {
    approveBtn.disabled = false;
    approveBtn.textContent = task.primaryLabel;
  }
}

export function renderSelfCheckModalBody() {
  const el = document.getElementById("selfCheckModalBody");
  if (!el) return;
  const sc = STATE.selfCheckReport || STATE.wsSnapshot?.lastSelfCheck || null;
  const scBusy = Boolean(STATE.selfCheckRunning || STATE.wsSnapshot?.phase === "self_check");
  const rerunBtn = document.getElementById("btnSelfCheckRerunFull");
  if (rerunBtn) {
    rerunBtn.disabled = scBusy || !STATE.wsOnline;
    rerunBtn.textContent = scBusy ? "正在全量体检…" : "立即全量体检";
  }

  const recon = STATE.overview?.latestReconcileStatus;
  const reconOk = !recon || (recon.ok === true && Number(recon.mismatchCount ?? 0) === 0);
  const healthStatus = STATE.health?.status || "green";
  const openDlqCnt = STATE.deadLetters?.length || Number(STATE.health?.checks?.deadLetters?.metrics?.openCount ?? 0);
  const frontierOnline = Boolean(STATE.wsSnapshot?.frontierStatus?.installed && STATE.wsSnapshot?.frontierStatus?.wsReadyState === 1);
  const canRestartLocal = isLoopbackOriginPage();

  const overviewStripHtml = `
    <div class="status-summary-grid">
      <div class="status-summary-card">
        <div class="kv-line"><span class="q-sub">本机电脑助手</span><span class="badge ${STATE.wsOnline ? "b-ok" : "b-warn"}">${STATE.wsOnline ? "已连接" : "未连接"}</span></div>
        <div style="font-size:11px;color:var(--ink-mid)">${STATE.wsOnline ? (frontierOnline ? "实时消息推送在线" : "工作站就绪待机") : "可点下方按钮重启或重连"}</div>
      </div>
      <div class="status-summary-card">
        <div class="kv-line"><span class="q-sub">云端与异常队列</span><span class="badge ${healthStatus === "red" ? "b-err" : openDlqCnt > 0 || healthStatus === "yellow" ? "b-warn" : "b-ok"}">${healthStatus === "red" ? "异常" : openDlqCnt > 0 ? `待查 ${openDlqCnt}` : "正常"}</span></div>
        <div style="font-size:11px;color:var(--ink-mid)">当前连：${getActiveDbMode() === "cloud" ? "线上真实库" : "本机测试库"}</div>
      </div>
      <div class="status-summary-card">
        <div class="kv-line"><span class="q-sub">资金账本对账</span><span class="badge ${reconOk ? "b-ok" : "b-err"}">${reconOk ? "0 差异" : "有差异"}</span></div>
        <div style="font-size:11px;color:var(--ink-mid)">${reconOk ? "复式账本核对平衡" : "请去财务复盘核查明细"}</div>
      </div>
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
      ${STATE.wsOnline && getActiveDbMode() === "cloud" && !STATE.wsSnapshot?.config?.hasDeviceRefreshToken ? `<button class="btn btn-primary btn-xs" id="btnGrantWorkstation30d" type="button">授权本机 30 天无人值守</button>` : ""}
      ${canRestartLocal ? `<button class="btn btn-soft btn-xs" id="btnRestartLocalDaemon" type="button">重启本机助手</button>` : ""}
      ${!STATE.wsOnline ? `<button class="btn btn-ghost btn-xs" id="btnModalReconnectWs" type="button">重新连接助手</button>` : ""}
      <a class="btn btn-ghost btn-xs" href="https://fxg.jinritemai.com/ffa/morder/logistics/online-post" target="_blank" rel="noopener noreferrer">打开抖店后台 ↗</a>
      <button class="btn btn-ghost btn-xs" data-jump-health type="button">查看云端健康与异常记录</button>
    </div>
  `;

  if (scBusy && !sc) {
    el.innerHTML = `${overviewStripHtml}<div class="sub-panel"><strong>正在执行全链路体检…</strong><div class="q-sub">依次核对云端连接、抖店登录与滑块、地址簿余量及待发订单状态。</div></div>`;
    return;
  }
  if (!sc) {
    el.innerHTML = `${overviewStripHtml}<div class="sub-panel"><strong>尚未生成寄件体检报告</strong><div class="q-sub">${STATE.wsOnline ? "点击右上角「立即全量体检」即可完整检查所有发件环节。" : "请先点「重启本机助手」或「重新连接助手」后再体检。"}</div>${STATE.selfCheckError ? `<div class="field-error" style="margin-top:6px">${escHtml(STATE.selfCheckError)}</div>` : ""}</div>`;
    return;
  }

  const statusMeta = {
    pass: { lbl: "通过", cls: "b-ok" },
    healed: { lbl: "已自动修复", cls: "b-brand" },
    warn: { lbl: "预警", cls: "b-warn" },
    fail: { lbl: "异常", cls: "b-err" },
    skipped: { lbl: "已跳过", cls: "b-muted" },
  };
  const layerTitles = {
    L1: "1. 本地与云端连接状态",
    L2: "2. 抖店登录态与防风控状态",
    L3: "3. 抖店地址余量、待发匹配与退单核对",
    L4: "4. 在线寄件页面与真单填单演练",
  };
  const overallCls = sc.status === "green" ? "b-ok" : sc.status === "yellow" ? "b-warn" : "b-err";
  const overallTxt = sc.status === "green" ? "绿灯可发" : sc.status === "yellow" ? "黄灯提醒（不阻断）" : "红灯异常（建议先处理）";

  const groupedHtml = ["L1", "L2", "L3", "L4"].map((layer) => {
    const list = (sc.items || []).filter((it) => it.layer === layer);
    if (!list.length) return "";
    return `
      <div class="sub-panel" style="display:flex;flex-direction:column;gap:6px">
        <strong style="font-size:var(--fs-xs);color:var(--ink-mid)">${layerTitles[layer]}</strong>
        ${list.map((it) => {
          const sm = statusMeta[it.status] || statusMeta.pass;
          return `<div class="row-item" style="padding:7px 9px;align-items:flex-start">
            <div style="flex:1;min-width:0">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <strong>${escHtml(it.label)}</strong>
                <span class="badge ${sm.cls}">${sm.lbl}</span>
                <span class="q-sub">${Number(it.durationMs || 0)} ms</span>
              </div>
              <div style="font-size:var(--fs-xs);margin-top:3px;color:var(--ink)">${escHtml(it.summary || "")}</div>
              ${it.detail ? `<div class="q-sub" style="margin-top:2px;word-break:break-all">${escHtml(it.detail)}</div>` : ""}
              ${it.hint ? `<div style="font-size:11px;color:var(--brand);margin-top:3px">建议：${escHtml(it.hint)}</div>` : ""}
            </div>
          </div>`;
        }).join("")}
      </div>
    `;
  }).join("");

  const dr = sc.dryRunReadback;
  const dryRunHtml = dr ? `
    <div class="sub-panel">
      <div class="kv-line">
        <strong>真单「填单不提交」回读证据（单号 ${escHtml(dr.orderId)}）</strong>
        <span class="badge ${dr.allGatesGreen && !dr.submitted ? "b-ok" : "b-err"}">${dr.submitted ? "异常：误提交" : dr.allGatesGreen ? "5 锁全绿 · 未提交" : "5 锁未过 · 未提交"}</span>
      </div>
      <div class="q-sub">织女 ${escHtml(dr.weaverNo)} · 命中发件址：${escHtml(dr.selectedAddressText || "未命中")}</div>
      <div class="q-sub">快递：${escHtml(dr.selectedCarrierText || "未选中")} · 试算运费：${dr.estimatedFreightFen !== null ? `¥${fenToYuan(dr.estimatedFreightFen)}` : "未读到"}（上限 ¥${fenToYuan(dr.maxFreightFen)}）· 页面已重置：${dr.resetDone ? "是" : "否"}</div>
      ${dr.blockingReasons?.length ? `<div class="field-error" style="margin-top:4px">${escHtml(dr.blockingReasons.join("；"))}</div>` : ""}
    </div>
  ` : "";

  el.innerHTML = `
    ${overviewStripHtml}
    <div class="sub-panel">
      <div class="kv-line">
        <strong>${sc.mode === "full" ? "全量体检结果" : "开屏快速体检结果"}${sc.fromCache ? "（5 分钟内缓存）" : ""}</strong>
        <span class="badge ${overallCls}">${overallTxt}</span>
      </div>
      <div class="q-sub">${escHtml(sc.summaryText)} · 耗时 ${Number(sc.durationMs || 0)} ms · 体检于 ${escHtml(formatCstDateTime(sc.checkedAt))}${scBusy ? " · 正在重新体检…" : ""}</div>
    </div>
    ${dryRunHtml}
    ${groupedHtml}
  `;
}

export function renderYarnModalBody() {
  const el = document.getElementById("yarnModalBody");
  if (!el) return;
  const lib = getYarnLib();
  el.innerHTML = `
    <div class="yarn-grid-modal">
      ${lib.map((y) => `
        <button class="btn ${y.active ? "btn-ghost" : "btn-danger"} btn-sm tap-btn" style="justify-content:space-between;padding:8px 10px" data-toggle-yarn-stock="${escHtml(y.code)}" type="button">
          <span style="display:inline-flex;align-items:center;gap:8px;min-width:0">
            <span class="yarn-swatch" style="background:${y.hex}" aria-hidden="true"></span>
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escHtml(y.name)}</span>
          </span>
          <span class="badge ${y.active ? "b-ok" : "b-err"}">${y.active ? "有货" : "断色"}</span>
        </button>
      `).join("")}
    </div>
  `;
}

export function renderPhonePreviewModalBody() {
  const el = document.getElementById("phonePreviewBody");
  const toggleBtn = document.getElementById("btnPrevRoleToggle");
  if (toggleBtn) {
    toggleBtn.textContent = STATE.previewRole === "weaver" ? "切买家视角" : "切织女视角";
  }
  if (!el) return;
  el.innerHTML = `<div class="phone-frame" style="margin:0 auto">${renderPhonePreviewHtml()}</div>`;
}

export function renderWeaverDrawerBody() {
  const titleEl = document.getElementById("weaverDrawerTitle");
  const bodyEl = document.getElementById("weaverDrawerBody");
  if (!bodyEl) return;
  const w = (STATE.weavers || []).find((x) => x.userId === STATE.activeDrawerWeaverId);
  if (!w) {
    bodyEl.innerHTML = `<div class="q-sub">未找到织女信息</div>`;
    return;
  }
  if (titleEl) titleEl.textContent = `${w.name || w.weaverNo} · ${w.weaverNo}`;
  const hasPapa = (w.certifiedStyles || []).includes("TZ-PAPA-01");
  bodyEl.innerHTML = `
    <div class="grouped-list tabular">
      <div class="grouped-row"><span class="q-sub">所在地区</span><strong>${escHtml(w.region || "-")}</strong></div>
      <div class="grouped-row"><span class="q-sub">接单渠道</span><strong>${w.pool === "live" ? "可接抖店 + 小程序" : "仅小程序"}</strong></div>
      <div class="grouped-row"><span class="q-sub">寄件方式</span><strong>${w.shippingMode === "self_ship_reimb" ? "村镇自寄补贴" : "快递上门取件"}</strong></div>
      <div class="grouped-row"><span class="q-sub">抖店地址状态</span><span class="badge ${w.doudianAddrSyncState === "synced" ? "b-ok" : "b-warn"}">${escHtml(plainAddrSyncLabel(w.doudianAddrSyncState))}</span></div>
      <div class="grouped-row"><span class="q-sub">信用分 / 完工</span><strong>${w.creditScore} 分 · ${w.completedCount} 件（手头 ${w.inHandCount} 件）</strong></div>
      ${w.smartAddr ? `<div class="grouped-row" style="flex-direction:column;align-items:flex-start;gap:4px">
        <span class="q-sub">收寄件地址</span>
        <span style="font-size:var(--fs-sm)">${escHtml(w.smartAddr)}</span>
        <button class="copy-pill tap-btn" data-copy-inline="${escHtml(w.smartAddr)}" type="button">复制地址</button>
      </div>` : ""}
    </div>
    ${STATE.lastDeletePreflight?.weaverNo === w.weaverNo ? `<div class="transparent-box">${STATE.lastDeletePreflight.ok ? "检查通过，可删地址" : "暂不能删地址"}：${escHtml(STATE.lastDeletePreflight.summary)}</div>` : ""}
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn btn-soft btn-xs tap-btn" data-credit-delta="${escHtml(w.userId)}:${Math.min(130, w.creditScore + 5)}" type="button">信用 +5</button>
      <button class="btn btn-ghost btn-xs tap-btn" data-credit-delta="${escHtml(w.userId)}:${Math.max(0, w.creditScore - 5)}" type="button">信用 -5</button>
      <button class="btn btn-soft btn-xs tap-btn" data-switch-pool="${escHtml(w.userId)}:${w.pool === "live" ? "mp" : "live"}" type="button">${w.pool === "live" ? "改为仅小程序" : "开通抖店接单"}</button>
      <button class="btn ${hasPapa ? "btn-ok" : "btn-ghost"} btn-xs tap-btn" data-toggle-style="${escHtml(w.userId)}:TZ-PAPA-01:${hasPapa ? 0 : 1}" type="button">${hasPapa ? "已认证趴趴款" : "认证趴趴款"}</button>
      <button class="btn btn-primary btn-xs tap-btn" data-resync-addr="${escHtml(w.userId)}:synced" type="button">标为地址已同步</button>
      <button class="btn btn-ghost btn-xs tap-btn" data-preflight-del="${escHtml(w.userId)}:${escHtml(w.weaverNo)}" type="button">删址前检查</button>
    </div>
  `;
}

export function renderSpotlightBody() {
  const el = document.getElementById("spotlightBody");
  if (!el) return;
  const q = String(STATE.spotlightQuery || "").trim();
  const ql = q.toLowerCase();
  const rows = [];

  if (STATE.spotlightLookupCard) {
    const c = STATE.spotlightLookupCard;
    rows.push(`
      <div class="sub-panel" style="margin:6px">
        <div class="kv-line">
          <strong>订单查询：${escHtml(c.externalOrderId || q)}</strong>
          <span class="badge ${c.found ? "b-ok" : "b-muted"}">${c.found ? escHtml(c.packageStatus || "已找到") : "未找到"}</span>
        </div>
        ${c.found ? `
          <div class="q-sub">手艺人：${escHtml(c.weaverRegion || "江浙沪")} · ${escHtml(c.weaverNo || "待派单")}</div>
          ${c.safeProofText ? `<button class="copy-pill tap-btn" style="align-self:flex-start" data-copy-inline="${escHtml(c.safeProofText)}" type="button">复制给买家的进度回复</button>` : ""}
        ` : ""}
      </div>
    `);
  }

  if (q.length >= 6 && /^[a-z0-9_-]+$/i.test(q)) {
    rows.push(`
      <button class="spotlight-row" data-spot-lookup="${escHtml(q)}" type="button">
        <span><strong>按订单号查云端进度：${escHtml(q)}</strong><div class="q-sub">回车即可直接查实时钩织与物流状态</div></span>
        <span class="badge b-brand">查询</span>
      </button>
    `);
  }

  const matchedTasks = (STATE.tasks || []).filter((t) => !ql || `${t.title} ${t.sub} ${t.id}`.toLowerCase().includes(ql)).slice(0, 4);
  for (const t of matchedTasks) {
    rows.push(`
      <button class="spotlight-row" data-spot-task="${escHtml(t.id)}" type="button">
        <span><strong>${escHtml(t.title)}</strong><div class="q-sub">${escHtml(t.sub || "")}</div></span>
        <span class="badge b-warn">待处理</span>
      </button>
    `);
  }

  const matchedWeavers = (STATE.weavers || []).filter((w) => !ql || `${w.name} ${w.weaverNo} ${w.region}`.toLowerCase().includes(ql)).slice(0, 4);
  for (const w of matchedWeavers) {
    rows.push(`
      <button class="spotlight-row" data-spot-weaver="${escHtml(w.userId)}" type="button">
        <span><strong>${escHtml(w.name || w.weaverNo)}</strong> <span class="q-sub">${escHtml(w.weaverNo)} · ${escHtml(w.region || "")}</span></span>
        <span class="badge b-muted">织女</span>
      </button>
    `);
  }

  const shortcuts = [
    ["inbox", "", "待处理", "看系统状态和处理异常卡片"],
    ["product", "", "产品管理", "新建商品、改价格图解与毛线断色"],
    ["settings", "auto", "设置 · 自动规则", "开关自动发件、退单撤回和桌面提醒"],
    ["settings", "weaver", "设置 · 织女与袋码", "花名册、接单开关和袋码补印"],
    ["settings", "money", "设置 · 财务与打款", "毛线发货表、半月工资与退款"],
    ["settings", "device", "设置 · 电脑助手", "本机连接状态和 30 天免登录授权"],
    ["csv", "", "手动导入抖店表格", "爆单或离线时的手动兜底导表"],
  ].filter(([, , lbl, desc]) => !ql || `${lbl} ${desc}`.toLowerCase().includes(ql));

  for (const [tab, sec, lbl, desc] of shortcuts.slice(0, 5)) {
    rows.push(`
      <button class="spotlight-row" data-spot-nav="${escHtml(tab)}:${escHtml(sec)}" type="button">
        <span><strong>${escHtml(lbl)}</strong><div class="q-sub">${escHtml(desc)}</div></span>
        <span class="q-sub">前往 ▸</span>
      </button>
    `);
  }

  el.innerHTML = rows.length ? rows.join("") : `<div style="padding:18px;text-align:center" class="q-sub">没有找到匹配项，可输入完整抖店订单号按回车查询</div>`;
}
