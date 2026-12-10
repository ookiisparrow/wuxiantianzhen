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
  getYarnLib,
  isAdminAuthed,
  isLoopbackOriginPage,
  isValidHttpUrl,
} from "./f3b3Core.js";

export function effectiveRightCollapsed() {
  if (STATE.userCollapsedRight !== null) return STATE.userCollapsedRight;
  return STATE.tab !== "inbox" && STATE.tab !== "csv";
}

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
    badge.textContent = hits.length ? `命中禁用词：${hits.join("、")}` : `抖店标题 ${bLen} / 60 字节`;
  }
  const yarnBadge = document.getElementById("yarnCostBadge");
  if (yarnBadge) {
    yarnBadge.className = `badge ${eco.yarnPoolDeficit ? "b-err" : "b-brand"} tabular`;
    yarnBadge.textContent = `纯线 ¥${eco.rawYarnCost.toFixed(2)} · 含 ${(eco.wasteRate * 100).toFixed(0)}% 损耗 ¥${eco.materialCostWithWaste.toFixed(2)}`;
  }
  const guardMount = document.getElementById("yarnPoolGuardMount");
  const hasOutOfStock = eco.outOfStockYarns.length > 0;
  if (guardMount) {
    const notes = [];
    if (hasOutOfStock) {
      notes.push(`<div class="guard-note" role="alert">断色硬拦截：当前 BOM 包含已断色毛线（${escHtml(eco.outOfStockYarns.join("、"))}），请先去「媒体色库」恢复或取消勾选该色号后再发布！</div>`);
    }
    if (eco.yarnPoolDeficit) {
      notes.push(`<div class="guard-note" role="alert">防亏空硬拦截：毛线池划入（¥${Number(p.yarnPoolYuan || 0).toFixed(2)}）低于含损实耗线材费（¥${eco.materialCostWithWaste.toFixed(2)}），已禁止发布！请调高毛线池或优化克重。</div>`);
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
    marginBar.className = `margin-bar${(lowWarn || eco.yarnPoolDeficit) ? " is-low" : ""} tabular`;
    marginBar.innerHTML = `
      <span><strong>${p.isZeroProfitSku ? `无利润专款结余：¥${eco.netProfit.toFixed(2)}（直播/小程序公开成本）` : `单件净毛利：¥${eco.netProfit.toFixed(2)}（净利率 ${eco.marginPct.toFixed(1)}%）`}</strong></span>
      <span>工价 ¥${p.craftFeeYuan}${p.enableCustom ? `(+¥${p.customCraftBonusYuan}绣)` : ""} · 线池 ¥${p.yarnPoolYuan}(含损¥${eco.materialCostWithWaste.toFixed(2)}) · 运费补贴 ¥${p.shipShareYuan} · 辅料 ¥${p.accessoryYuan} · 平台扣点 ¥${eco.platformFee.toFixed(1)}${p.isCreatorCollab ? ` · 创作者 ¥${eco.creatorCost.toFixed(1)}` : ""}</span>
    `;
  }
  const previewMount = document.getElementById("phonePreviewMount");
  if (previewMount) previewMount.innerHTML = renderPhonePreviewHtml();
}

function renderUnauthedCard() {
  return `<main class="col-center"><div class="secondary-wrap"><div class="card" style="align-items:center;text-align:center;padding:36px 20px">
    <span class="badge b-warn">尚未登录运营后台</span>
    <h2 style="margin:6px 0 0;font-size:var(--fs-lg)">请点击右上角「未登录」输入运营口令鉴权</h2>
    <p class="q-sub" style="margin:4px 0 0">支持直连本地开发服或正式 CloudBase HTTP 网关。</p>
    <button class="btn btn-primary btn-sm" id="btnOpenAuthInline" type="button" style="margin-top:8px">打开运营登录弹窗</button>
  </div></div></main>`;
}

function renderInboxView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const open = STATE.tasks;
  const doneList = STATE.resolvedToday;
  const all = [...open, ...doneList];
  const cur = all.find((t) => t.id === STATE.selectedId) || open[0] || doneList[0] || null;
  if (cur && STATE.selectedId !== cur.id) STATE.selectedId = cur.id;
  const openIdx = cur && !cur.done ? open.findIndex((t) => t.id === cur.id) : -1;
  const chkN = STATE.checkedIds.size;

  const groups = [
    { key: "urgent", label: "高危与改址熔断" },
    { key: "funnel", label: "招募漏斗 1-5 步" },
    { key: "finance", label: "工资核销" },
  ];

  const leftHtml = `<aside class="pane-box" aria-label="待办拍板队列">
    <div style="overflow-y:auto;flex:1">
      ${groups.map((g) => {
        const items = open.filter((t) => t.cat === g.key);
        const col = STATE.collapsedGroups.has(g.key);
        const batchItems = items.filter((t) => t.batchable);
        return `
          <div class="grp-head">
            <button class="grp-head-btn" data-toggle-grp="${g.key}" aria-expanded="${!col}" type="button"><span>${col ? "▸" : "▾"}</span><span>${g.label}</span></button>
            <div style="display:flex;align-items:center;gap:5px">
              ${batchItems.length > 0 ? `<button class="grp-select-btn" data-sel-grp="${g.key}" type="button">勾选可批处理 (${batchItems.length})</button>` : ""}
              <span class="tabular">${items.length} 项</span>
            </div>
          </div>
          ${col ? "" : (items.length ? items.map((t) => `
            <div class="q-item${STATE.selectedId === t.id ? " active" : ""}">
              ${t.batchable
                ? `<label class="q-chk-wrap" title="勾选批量处理"><input class="q-chk" type="checkbox" data-chk="${escHtml(t.id)}" ${STATE.checkedIds.has(t.id) ? "checked" : ""} aria-label="勾选 ${escHtml(t.title)}" /></label>`
                : `<span class="q-marker" aria-hidden="true">·</span>`}
              <button class="q-row-btn" data-pick="${escHtml(t.id)}" aria-current="${STATE.selectedId === t.id ? "true" : "false"}" type="button">
                <div style="margin-bottom:2px"><span class="badge ${t.badgeClass}">${escHtml(t.kicker)}</span></div>
                <div class="q-title">${escHtml(t.title)}</div>
              </button>
            </div>
          `).join("") : `<div style="padding:7px 12px;font-size:var(--fs-xs);color:var(--ink-sub);border-bottom:1px solid var(--line)">本组待办已清零</div>`)}
        `;
      }).join("")}

      ${doneList.length > 0 ? `
        <div class="grp-head">
          <button class="grp-head-btn" data-toggle-grp="done_today" aria-expanded="${!STATE.collapsedGroups.has("done_today")}" type="button">
            <span>${STATE.collapsedGroups.has("done_today") ? "▸" : "▾"}</span>
            <span>本次已处理</span>
          </button>
          <span class="badge b-ok tabular">${doneList.length} 项</span>
        </div>
        ${STATE.collapsedGroups.has("done_today") ? "" : doneList.map((t) => `
          <div class="q-item resolved-row${STATE.selectedId === t.id ? " active" : ""}">
            <span class="q-marker" style="color:var(--ok)" aria-hidden="true">✓</span>
            <button class="q-row-btn" data-pick="${escHtml(t.id)}" aria-current="${STATE.selectedId === t.id ? "true" : "false"}" type="button">
              <div style="margin-bottom:2px"><span class="badge b-ok">已处理</span></div>
              <div class="q-title">${escHtml(t.title)}</div>
              <div class="q-sub">${escHtml(t.doneText)}</div>
            </button>
          </div>
        `).join("")}
      ` : ""}
    </div>
    <div class="batch-foot${chkN > 0 ? " show" : ""}">
      <span style="font-size:var(--fs-xs)">已选 <strong>${chkN}</strong> 项常规</span>
      <div style="display:flex;gap:5px">
        <button class="btn btn-ok btn-xs" data-batch-run type="button">批量执行</button>
        <button class="btn btn-ghost btn-xs" data-batch-clr type="button">取消</button>
      </div>
    </div>
  </aside>`;

  let centerCard = "";
  if (open.length === 0 && (!cur || cur.done)) {
    centerCard = `<div class="card" style="align-items:center;text-align:center;padding:36px 20px">
      <span class="badge b-ok" style="padding:7px 14px;font-size:var(--fs-sm)">今日人工拍板已清零</span>
      <h2 style="margin:6px 0 0;font-size:var(--fs-lg)">普通工单留在「客服」，冷静期与波次由助手值守</h2>
      <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:8px">
        <button class="btn btn-primary btn-sm" data-refresh-overview type="button">刷新待办队列</button>
        <button class="btn btn-ghost btn-sm" data-tab="csv" type="button">去导单 CSV</button>
        <button class="btn btn-ghost btn-sm" data-tab="product" type="button">去产品图解</button>
      </div>
    </div>`;
  } else if (cur) {
    const ctxBox = cur.reviewContext ? `
      <div class="review-ctx">
        <span>${escHtml(cur.reviewContext)}</span>
        ${cur.photos ? `<button class="btn ${STATE.compareRefInline ? "btn-primary" : "btn-soft"} btn-xs" data-toggle-ref-inline type="button">${STATE.compareRefInline ? "收起 SKU 标准照对照" : "并排对照 SKU 标准合格照"}</button>` : ""}
      </div>` : "";
    const photos = cur.photos ? `
      <div class="photo-pair">
        ${cur.photos.map((ph, i) => `
          <button class="photo-mock" data-zoom-idx="${i}" data-zoom-task="${escHtml(cur.id)}" type="button" aria-label="点击放大查看${escHtml(ph.label)}">
            ${ph.url ? `<img class="photo-real-img" src="${escHtml(ph.url)}" alt="${escHtml(ph.label)}" />` : ""}
            <span class="photo-tag">${escHtml(ph.label)}</span>
            <span class="photo-zoom-hint">点击放大查细节</span>
            ${!ph.url ? `<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="#293B63" stroke-width="1.6" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg><span style="font-size:var(--fs-xs);color:var(--brand-dark);font-weight:600">${escHtml(ph.cap)}</span>` : ""}
          </button>
        `).join("")}
      </div>
      ${STATE.compareRefInline ? `
        <div class="photo-pair">
          ${cur.photos.map((ph) => `
            <div class="photo-mock is-ref">
              <span class="photo-tag">${escHtml(ph.refTitle)}</span>
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
              <span style="font-size:var(--fs-xs);font-weight:600">${escHtml(ph.refCap)}</span>
            </div>
          `).join("")}
        </div>
      ` : ""}
    ` : "";

    const addrPanel = cur.addrSmartText ? `
      <div class="sub-panel">
        <div class="kv-line">
          <strong>${escHtml(cur.addrLabel || "抖店地址别名 / 同步标识")}</strong>
          <button class="btn btn-soft btn-compact" data-copy-txt="${escHtml(cur.addrSmartText)}" data-copy-lbl="${escHtml(cur.addrLabel || "智能地址串")}" type="button">一键复制</button>
        </div>
        <div class="mono-code" style="word-break:break-all">${escHtml(cur.addrSmartText)}</div>
        ${cur.missingSendAddr ? `<div class="guard-note" role="alert" style="margin-top:6px">该织女尚未在小程序登记默认家庭发件地址（weaver_send），服务端禁止激活抖店槽位。请先通知其完善发件地址后再确认 synced。</div>` : ""}
      </div>` : "";

    const selfShipYuan = fenToInputYuan(getSettingsDefaults().entity.selfShipReimbFen);
    const pickupPanel = cur.pickupChoice ? `
      <div>
        <div style="font-size:var(--fs-xs);font-weight:600;color:var(--ink-mid);margin-bottom:6px">必选 · 核定上门取件能力与默认分池：</div>
        <div class="radio-card-row">
          <label class="radio-card${cur.pickupChoice === "auto_pickup" ? " selected" : ""}">
            <input type="radio" name="pickupMode" value="auto_pickup" data-task-pickup="${escHtml(cur.raw.userId)}" ${cur.pickupChoice === "auto_pickup" ? "checked" : ""} />
            <div><strong>可上门取件（auto_pickup）</strong><div class="q-sub">签约后默认直入抖店 500 织女池（live 主池）</div></div>
          </label>
          <label class="radio-card${cur.pickupChoice === "self_dropoff" ? " selected" : ""}">
            <input type="radio" name="pickupMode" value="self_dropoff" data-task-pickup="${escHtml(cur.raw.userId)}" ${cur.pickupChoice === "self_dropoff" ? "checked" : ""} />
            <div><strong>村镇网点自寄（self_dropoff）</strong><div class="q-sub">进入小程序/自寄池，每单自动叠加 ¥${escHtml(selfShipYuan)} 邮费补贴</div></div>
          </label>
        </div>
      </div>` : "";

    const input = cur.kind === "starter_kit" ? `
      <div class="field">
        <label for="kitTrackInput">快递运单号（必填，录入后织女端即同步在途物流）</label>
        <input id="kitTrackInput" value="${escHtml(STATE.kitTrackingNo)}" placeholder="例如 ZT7580098877" />
        ${STATE.kitTrackError ? `<div class="field-error" id="kitTrackError" role="alert">${escHtml(STATE.kitTrackError)}</div>` : ""}
      </div>` : "";

    const defectCount = cur.rejectChips ? STATE.rejectChips.size : 0;
    const chips = cur.rejectChips ? `
      <div>
        <div style="font-size:var(--fs-xs);font-weight:600;color:var(--ink-mid);margin-bottom:6px">如发现工艺瑕疵需拆线重钩，可多选标准部位标签：</div>
        <div class="chip-group">
          ${cur.rejectChips.map((r) => `<button class="reason-chip${STATE.rejectChips.has(r) ? " selected" : ""}" data-chip="${escHtml(r)}" aria-pressed="${STATE.rejectChips.has(r)}" type="button">${escHtml(r)}</button>`).join("")}
        </div>
      </div>
      ${defectCount > 0 ? `<div class="guard-note" role="status">已选 ${defectCount} 项工艺瑕疵，已锁定「合格放行」防止误放次品。请点「退回重钩」或取消瑕疵勾选。</div>` : ""}
    ` : "";

    const primaryLocked = !cur.done && (defectCount > 0 || Boolean(cur.missingSendAddr));
    centerCard = `<div class="card">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span class="badge ${cur.done ? "b-ok" : cur.badgeClass}">${cur.done ? "已处理" : escHtml(cur.urgency)}</span>
          <span class="badge b-muted">${escHtml(cur.kicker)}</span>
        </div>
        <div style="display:flex;align-items:center;gap:5px">
          ${cur.done && open.length > 0
            ? `<button class="btn btn-soft btn-xs" data-back-open type="button">回到待处理（剩 ${open.length} 件）</button>`
            : `<button class="btn btn-ghost btn-xs" data-step="-1" ${open.length <= 1 ? "disabled" : ""} type="button">← 上一件</button>
               <span style="font-size:var(--fs-xs);color:var(--ink-mid)" class="tabular">待处理 ${Math.max(1, openIdx + 1)} / ${open.length}</span>
               <button class="btn btn-ghost btn-xs" data-step="1" ${open.length <= 1 ? "disabled" : ""} type="button">下一件 →</button>`}
        </div>
      </div>
      <div>
        <h2 style="margin:0 0 4px;font-size:var(--fs-lg);font-weight:600">${escHtml(cur.title)}</h2>
        <p style="margin:0;font-size:var(--fs-sm);color:var(--ink-mid);line-height:1.5">${escHtml(cur.sub)}</p>
      </div>
      ${ctxBox}${photos}${addrPanel}${pickupPanel}${input}${chips}
      ${cur.done
        ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-top:9px;border-top:1px solid var(--line)">
             <span class="badge b-ok" style="padding:7px 12px;font-size:var(--fs-sm)">已完成：${escHtml(cur.doneText)}</span>
           </div>`
        : `<div style="display:flex;gap:8px;flex-wrap:wrap;padding-top:10px;border-top:1px solid var(--line)">
             <button class="btn btn-primary" data-resolve="${escHtml(cur.id)}" ${primaryLocked ? "disabled" : ""} type="button">${escHtml(cur.primaryLabel)}</button>
             <button class="btn ${defectCount > 0 ? "btn-danger" : "btn-ghost"}" data-secondary="${escHtml(cur.id)}" type="button">${defectCount > 0 ? `${escHtml(cur.secondaryLabel)}（${defectCount} 项瑕疵）` : escHtml(cur.secondaryLabel)}</button>
             ${cur.hasRetakeBtn ? `<button class="btn btn-warn" data-retake="${escHtml(cur.id)}" type="button">仅退回重拍照片</button>` : ""}
             ${cur.hasStationReturnBtn ? `<button class="btn btn-warn" data-as-station-inbox="${escHtml(cur.raw.packageId)}" type="button">改退平台站点（50%预付）</button>` : ""}
             ${cur.kind === "aftersale" ? `<button class="btn btn-soft" data-open-aftersales type="button">去售后退货看板 →</button>` : ""}
             ${cur.kind === "address_sync" ? `<button class="btn btn-soft" data-tab="people" type="button">去人员页查 500 地址池 →</button>` : ""}
           </div>`}
    </div>`;
  }
  return `<div class="inner-split">${leftHtml}<main class="col-center">${centerCard}</main></div>`;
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
  const bLen = byteLen(p.title);
  const hits = FORBIDDEN_TITLE_WORDS.filter((w) => String(p.title || "").includes(w));
  const titleOk = bLen >= 15 && bLen <= 60 && hits.length === 0;
  const selectedYarnObjs = Object.entries(p.selectedYarns || {}).map(([code, g]) => {
    const found = lib.find((y) => y.code === code);
    return { code, name: found?.name || code, supCode: found?.supCode || code, hex: found?.hex || "#CFD7E8", g };
  });
  const anchors = [
    ["sec_basic", "1. 基础与产品图"],
    ["sec_yarn", "2. 配色 BOM 与线损"],
    ["sec_pattern", "3. 多部件图解与视频"],
    ["sec_price", "4. 价格定制与防亏空"],
    ["sec_publish", "5. 联名与抖店发布"],
  ];

  return `<div class="studio-grid">
    <aside class="pane-box anchor-col" aria-label="产品建品分区导航">
      <div class="sec-lbl" style="padding:2px 9px 5px">创建 / 编辑产品</div>
      ${anchors.map(([id, lbl]) => `<button class="anchor-btn${STATE.prodAnchor === id ? " active" : ""}" data-anchor="${id}" type="button">${lbl}</button>`).join("")}
      <hr style="border:none;border-top:1px solid var(--line);margin:7px 0" />
      <div style="padding:0 5px;display:flex;flex-direction:column;gap:5px">
        <span class="q-sub">云端在售款式快切</span>
        ${(STATE.studioAssets.styles || []).map((st) => `
          <button class="btn ${STATE.activeProdKey === st._id ? "btn-soft" : "btn-ghost"} btn-xs" style="justify-content:flex-start" data-load-prod="${escHtml(st._id)}" type="button">${escHtml(st._id)}${STATE.activeProdKey === st._id ? "（当前）" : ""}</button>
        `).join("")}
        <button class="btn btn-primary btn-xs" style="justify-content:flex-start" data-new-prod type="button">+ 新建款式草稿</button>
      </div>
    </aside>

    <main class="col-center">
      <div class="card" id="sec_basic">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="font-size:var(--fs-md)">1. 基础信息、产品图与质检标准照</strong>
          <span id="titleByteBadge" class="badge ${titleOk ? "b-ok" : "b-err"} tabular">${hits.length ? `命中禁用词：${hits.join("、")}` : `抖店标题 ${bLen} / 60 字节`}</span>
        </div>
        <div class="form-grid-2">
          <div class="field" style="grid-column:1 / -1">
            <label for="inpProdTitle">商品标题（15 至 60 字节，0 合规红线词，实时同步右侧买家预览）</label>
            <input id="inpProdTitle" value="${escHtml(p.title)}" />
          </div>
          <div class="field">
            <label for="inpProdSku">款号 SKU Code</label>
            <input id="inpProdSku" value="${escHtml(p.skuCode)}" />
          </div>
          <fieldset class="field-group">
            <legend class="field-legend">发货时效与标准工时（分钟）</legend>
            <div style="display:flex;gap:6px">
              <label for="selProdShip" class="sr-only">发货时效</label>
              <select id="selProdShip" style="flex:1;min-height:36px;padding:6px 9px;border-radius:7px;border:1px solid var(--line-strong);font-size:var(--fs-sm);background:var(--card)">
                <option value="presale_5"${p.shipMode === "presale_5" ? " selected" : ""}>预售 5 天</option>
                <option value="presale_7"${p.shipMode === "presale_7" ? " selected" : ""}>预售 7 天</option>
                <option value="spot_48"${p.shipMode === "spot_48" ? " selected" : ""}>现货 48 小时</option>
                <option value="spot_24"${p.shipMode === "spot_24" ? " selected" : ""}>现货 24 小时</option>
              </select>
              <label for="inpProdMin" class="sr-only">标准工时分钟</label>
              <input id="inpProdMin" type="number" min="10" max="600" value="${p.standardMin}" style="width:82px;min-height:36px;padding:6px 8px;border-radius:7px;border:1px solid var(--line-strong);font-size:var(--fs-sm)" />
            </div>
          </fieldset>
        </div>
      </div>

      <div class="card" id="sec_yarn">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="font-size:var(--fs-md)">2. 配色方案、材料 BOM 与线损核算（wasteRateBp）</strong>
          <span id="yarnCostBadge" class="badge ${eco.yarnPoolDeficit ? "b-err" : "b-brand"} tabular">纯线 ¥${eco.rawYarnCost.toFixed(2)} · 含 ${(eco.wasteRate * 100).toFixed(0)}% 损耗 ¥${eco.materialCostWithWaste.toFixed(2)}</span>
        </div>
        <div class="swatch-grid">
          ${lib.map((y) => {
            const on = y.code in (p.selectedYarns || {});
            return `<button class="swatch-btn${on ? " active" : ""}" data-toggle-yarn="${escHtml(y.code)}" aria-pressed="${on}" type="button">
              <span class="swatch-dot" style="background:${y.hex}"></span><span>${escHtml(y.name)}${!y.active ? "(断色)" : ""}</span>
            </button>`;
          }).join("")}
        </div>
        <div class="form-grid-3">
          ${selectedYarnObjs.map((y) => `
            <div class="field">
              <label for="yarnG_${escHtml(y.code)}"><span class="swatch-dot" style="display:inline-block;vertical-align:middle;margin-right:4px;background:${y.hex}"></span>${escHtml(y.name)}（${escHtml(y.supCode)}）克数</label>
              <input id="yarnG_${escHtml(y.code)}" type="number" min="1" max="200" value="${y.g}" data-yarn-g="${escHtml(y.code)}" />
            </div>
          `).join("")}
          <div class="field">
            <label for="inpProdWaste">线材损耗率 wasteRateBp（%）</label>
            <input id="inpProdWaste" type="number" step="1" min="0" max="30" value="${Math.round((p.wasteRateBp || 1000) / 100)}" />
          </div>
          <div class="field">
            <label for="inpProdAcc">辅料成本（棉/扣件/袋码 元）</label>
            <input id="inpProdAcc" type="number" step="0.1" min="0" value="${p.accessoryYuan}" />
          </div>
        </div>
      </div>

      <div class="card" id="sec_pattern">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="font-size:var(--fs-md)">3. 多部件歌词式图解（parts 分层 + 单圈挂针法短视频）</strong>
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            <button class="btn btn-soft btn-xs" data-add-module type="button">+ 复用「标准圆头」</button>
            <button class="btn btn-ghost btn-xs" data-add-round type="button">+ 当前部件加一圈</button>
          </div>
        </div>
        <div class="part-tabs">
          ${(p.parts || []).map((pt, idx) => `
            <button class="part-tab${idx === p.activePartIdx ? " active" : ""}" data-prod-part="${idx}" type="button">
              <span>${escHtml(pt.name)}</span>
              <span class="badge ${idx === p.activePartIdx ? "b-ok" : "b-muted"}">${(pt.rounds || []).length}圈</span>
            </button>
          `).join("")}
          <button class="btn btn-ghost btn-xs" data-add-part type="button">+ 新增部件</button>
        </div>
        <div class="round-head" aria-hidden="true">
          <span>圈号</span><span>针法口令</span><span>针数</span><span>注意事项</span><span>单圈视频</span><span style="text-align:right">排序 / 增删</span>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${(part.rounds || []).map((rd, i) => {
            const vObj = rd.videoId ? STITCH_VIDEOS.find((v) => v.id === rd.videoId) : null;
            return `<div class="round-row">
              <input value="${escHtml(rd.r)}" data-rd-f="${i}:r" aria-label="第 ${i + 1} 行圈号" />
              <input value="${escHtml(rd.text)}" data-rd-f="${i}:text" aria-label="第 ${i + 1} 行针法口令" />
              <input type="number" min="1" value="${rd.sts}" data-rd-f="${i}:sts" aria-label="第 ${i + 1} 行针数" />
              <input value="${escHtml(rd.note)}" data-rd-f="${i}:note" placeholder="提示" aria-label="第 ${i + 1} 行注意事项" />
              <button class="vid-chip-btn${vObj ? " has-vid" : ""}" data-open-vid-pick="${i}" title="${escHtml(vObj ? vObj.title : "为本圈挂针法短视频")}" type="button">${vObj ? `▶ ${escHtml(vObj.title.slice(0, 5))}` : "+ 挂视频"}</button>
              <div class="round-ops">
                <button class="icon-op-btn" data-rd-op="up:${i}" ${i === 0 ? "disabled" : ""} type="button">↑</button>
                <button class="icon-op-btn" data-rd-op="down:${i}" ${i === part.rounds.length - 1 ? "disabled" : ""} type="button">↓</button>
                <button class="icon-op-btn" data-rd-op="ins:${i}" type="button">+</button>
                <button class="icon-op-btn" data-rd-op="del:${i}" ${part.rounds.length <= 1 ? "disabled" : ""} type="button">×</button>
              </div>
            </div>`;
          }).join("")}
        </div>
      </div>

      <div class="card" id="sec_price">
        <strong style="font-size:var(--fs-md)">4. 价格、无利润公开专款、定制加价与防亏空校验</strong>
        <div class="form-grid-3">
          <div class="field"><label for="inpProdPrice">零售售价（元）</label><input id="inpProdPrice" type="number" step="1" min="1" value="${p.priceYuan}" /></div>
          <div class="field"><label for="inpProdCraft">织女纯工价（元）</label><input id="inpProdCraft" type="number" step="0.5" min="0" value="${p.craftFeeYuan}" /></div>
          <fieldset class="field-group" style="min-width:0">
            <legend class="field-legend">毛线池划入 / 运费补贴（元）</legend>
            <div style="display:flex;gap:5px;min-width:0">
              <input id="inpProdYarnPool" type="number" step="0.5" min="0" value="${p.yarnPoolYuan}" aria-label="毛线池划入" style="flex:1;min-width:0;width:0;min-height:36px;padding:6px 8px;border-radius:7px;border:1px solid ${eco.yarnPoolDeficit ? "var(--err)" : "var(--line-strong)"};font-size:var(--fs-sm)" />
              <input id="inpProdShipShare" type="number" step="0.5" min="0" value="${p.shipShareYuan}" aria-label="运费补贴" style="flex:1;min-width:0;width:0;min-height:36px;padding:6px 8px;border-radius:7px;border:1px solid var(--line-strong);font-size:var(--fs-sm)" />
            </div>
          </fieldset>
        </div>
        <div id="yarnPoolGuardMount">
          ${eco.outOfStockYarns.length > 0 ? `<div class="guard-note" role="alert">断色硬拦截：当前 BOM 包含已断色毛线（${escHtml(eco.outOfStockYarns.join("、"))}），请先去「媒体色库」恢复或取消勾选该色号后再发布！</div>` : ""}
          ${eco.yarnPoolDeficit ? `<div class="guard-note" role="alert">防亏空硬拦截：毛线池划入（¥${Number(p.yarnPoolYuan || 0).toFixed(2)}）低于含损实耗线材费（¥${eco.materialCostWithWaste.toFixed(2)}），已禁止发布！</div>` : ""}
        </div>
        <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center;font-size:var(--fs-sm)">
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;min-height:32px"><input type="checkbox" id="chkProdZeroProfit" ${p.isZeroProfitSku ? "checked" : ""} />设为无利润公开账目专款（isZeroProfitSku）</label>
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;min-height:32px"><input type="checkbox" id="chkProdCustom" ${p.enableCustom ? "checked" : ""} />开启纯毛线直绣字母定制（+¥${p.customExtraYuan}）</label>
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;min-height:32px"><input type="checkbox" id="chkProdCreator" ${p.isCreatorCollab ? "checked" : ""} />设为创作者联名代钩款</label>
        </div>
        ${p.enableCustom ? `<div class="form-grid-2" style="background:var(--warn-soft);padding:9px 10px;border-radius:8px;border:1px solid var(--warn-line)">
          <div class="field"><label for="inpProdCustomExtra">买家直绣加价（元）</label><input id="inpProdCustomExtra" type="number" step="1" min="0" value="${p.customExtraYuan}" /></div>
          <div class="field"><label for="inpProdCustomBonus">织女额外净工价 customCraftBonusFen（元）</label><input id="inpProdCustomBonus" type="number" step="0.5" min="0" value="${p.customCraftBonusYuan}" /></div>
        </div>` : ""}
        ${p.isCreatorCollab ? `<div class="form-grid-3" style="background:var(--brand-soft);padding:10px;border-radius:8px">
          <div class="field"><label for="inpProdCreatorName">合作创作者 ID</label><input id="inpProdCreatorName" value="${escHtml(p.creatorName)}" /></div>
          <div class="field"><label for="inpProdRoyalty">版权 / 审照费（元）</label><input id="inpProdRoyalty" type="number" step="0.5" min="0" value="${p.royaltyYuan}" /></div>
          <div class="field"><label for="inpProdTraffic">拉新分润（%）</label><input id="inpProdTraffic" type="number" min="0" max="50" value="${p.trafficPct}" /></div>
        </div>` : ""}
        <div id="marginBarMount" class="margin-bar${(!p.isZeroProfitSku && eco.marginPct < 20) || eco.yarnPoolDeficit ? " is-low" : ""} tabular">
          <span><strong>${p.isZeroProfitSku ? `无利润专款结余：¥${eco.netProfit.toFixed(2)}` : `单件净毛利：¥${eco.netProfit.toFixed(2)}（净利率 ${eco.marginPct.toFixed(1)}%）`}</strong></span>
          <span>工价 ¥${p.craftFeeYuan} · 线池 ¥${p.yarnPoolYuan}(含损¥${eco.materialCostWithWaste.toFixed(2)}) · 运费补贴 ¥${p.shipShareYuan} · 辅料 ¥${p.accessoryYuan}</span>
        </div>
      </div>

      <div class="card" id="sec_publish">
        <strong style="font-size:var(--fs-md)">5. 多端发布与抖店克隆收口</strong>
        <div class="form-grid-3">
          <div class="field">
            <label for="inpProdDyTpl">抖店克隆母版商品 ID</label>
            <input id="inpProdDyTpl" value="${escHtml(p.douyinTemplateId)}" />
          </div>
          <div class="field">
            <label for="inpProdLeafCid">抖店叶子类目 ID</label>
            <input id="inpProdLeafCid" value="${escHtml(p.leafCategoryId)}" />
          </div>
          <div class="field">
            <label for="selProdPubMode">抖店克隆收口方式</label>
            <select id="selProdPubMode">
              <option value="save_draft"${p.publishMode === "save_draft" ? " selected" : ""}>存为抖店草稿（默认最稳）</option>
              <option value="pause_before_publish"${p.publishMode === "pause_before_publish" ? " selected" : ""}>停在发布前人工核对</option>
              <option value="submit_publish"${p.publishMode === "submit_publish" ? " selected" : ""}>直接提交抖店审核</option>
            </select>
          </div>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div class="q-sub">写入 CloudBase 图解 / 款式 / 商品，并按收口方式驱动本机助手克隆抖店或下载官方 .xlsx。</div>
          <div style="display:flex;gap:7px;flex-wrap:wrap">
            <button class="btn btn-ghost btn-sm" id="btnProdDownloadXlsx" ${eco.yarnPoolDeficit || eco.outOfStockYarns.length > 0 || !titleOk ? "disabled" : ""} type="button">下载官方 .xlsx</button>
            <button class="btn btn-soft btn-sm" id="btnProdPubMini" ${eco.yarnPoolDeficit || eco.outOfStockYarns.length > 0 || !titleOk ? "disabled" : ""} type="button">只发布云端与小程序</button>
            <button class="btn btn-primary btn-sm" id="btnProdPubAll" ${eco.yarnPoolDeficit || eco.outOfStockYarns.length > 0 || !titleOk ? "disabled" : ""} type="button">一键发布三端 + 克隆抖店</button>
          </div>
        </div>
      </div>
    </main>

    <aside class="pane-box phone-preview-col" aria-label="双端手机实时预览">
      <div class="sec-lbl"><span>实时双端手机预览</span><span class="badge b-ok">改左即显</span></div>
      <div class="seg-ctrl" style="width:100%">
        <button class="seg-btn${STATE.previewRole === "weaver" ? " active" : ""}" style="flex:1" data-prev-role="weaver" type="button">织女歌词图解</button>
        <button class="seg-btn${STATE.previewRole === "buyer" ? " active" : ""}" style="flex:1" data-prev-role="buyer" type="button">买家商品卡</button>
      </div>
      <div class="phone-mock" id="phonePreviewMount">${renderPhonePreviewHtml()}</div>
    </aside>
  </div>`;
}

function renderSecondaryPages(tab) {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const wrap = (inner) => `<main class="col-center"><div class="secondary-wrap">${inner}</div></main>`;
  const cfg = getSettingsDefaults();

  if (tab === "finance") {
    const openBatches = STATE.overview?.openSettlementBatches || [];
    const settledBatches = STATE.overview?.settledBatches || [];
    const allBatches = [...openBatches, ...settledBatches];
    const returns = STATE.overview?.returnStationItems || [];
    const claims = STATE.overview?.pendingCourierClaims || [];
    const refunds = STATE.overview?.pendingRefunds || [];
    const recon = STATE.overview?.latestReconcileStatus;
    const reconMismatches = Number(recon?.mismatchCount ?? (Array.isArray(recon?.mismatches) ? recon.mismatches.length : 0));
    const reconText = !recon
      ? "尚未运行每日 02:00 复式账本恒等对账"
      : recon.ok === true && reconMismatches === 0
        ? `最近对账 100% 平衡（分差 = 0 Fen，${recon.reconciledWeavers ?? "全量"} 户）`
        : `🚨 发现 ${reconMismatches || 1} 户借贷失衡，请立即停止结款并核查 ledgerEntries！`;

    return wrap(`
      <div class="card tabular">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <h2 style="margin:0;font-size:var(--fs-lg)">1. 每周发毛线 ERP 表与 14 天工资批次（支持退票剔除与作废）</h2>
          <span class="badge ${recon && recon.ok === false ? "b-err" : "b-ok"}">${escHtml(reconText)}</span>
        </div>
        <div class="row-item">
          <div><strong>江浙沪主供应商周度毛线发货表</strong><div class="q-sub">满 ${cfg.yarn.minShipSkeins} 团免费起发 · 支持本周导出与历史批次重下</div></div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            <label for="yarnWeekKey" class="sr-only">毛线周次</label>
            <input id="yarnWeekKey" style="min-height:32px;padding:4px 8px;border:1px solid var(--line-strong);border-radius:6px;width:110px;font-size:var(--fs-xs)" value="${escHtml(STATE.yarnWeekKey)}" />
            <button class="btn btn-ghost btn-xs" id="btnRedownloadYarnCsv" type="button">重下该周表</button>
            <button class="btn btn-soft btn-xs" id="btnExportYarnCsv" type="button">导出毛线发货 CSV</button>
          </div>
        </div>
        <div class="row-item">
          <div><strong>14 天周期工资批量结款（admin.exportBankPayoutCsv）</strong><div class="q-sub">服务端解密 AES-GCM 银行卡生成对公网银 CSV，汇出后逐批核销写不可变复式账本</div></div>
          <button class="btn btn-primary btn-xs" id="btnExportBankPayout" type="button">生成本期工资打款表</button>
        </div>
        ${allBatches.length ? allBatches.map((b) => {
          const bid = b._id || b.batchId || "";
          const isOpen = b.status === "exported" || b.status === "confirming";
          const isPaid = b.status === "paid" || b.status === "settled";
          return `<div class="row-item">
            <div>
              <strong>工资批次 ${escHtml(bid)} · ¥${fenToYuan(b.totalAmountFen || 0)}（${b.payeeCount || 0} 位织女）</strong>
              <span class="badge ${isPaid ? "b-ok" : b.status === "voided" ? "b-muted" : "b-warn"}" style="margin-left:5px">${isPaid ? "已落复式账本" : b.status === "voided" ? "已作废退回余额" : "待网银核销"}</span>
              <div class="q-sub">创建时间 ${escHtml(formatCstDateTime(b.createdAt))} · 状态 ${escHtml(b.status)}</div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button class="btn btn-ghost btn-xs" data-redownload-batch="${escHtml(bid)}" type="button">重下打款 CSV</button>
              ${isOpen ? `
                <button class="btn btn-err btn-xs" data-void-batch="${escHtml(bid)}" type="button">作废批次</button>
                <button class="btn btn-primary btn-xs" data-open-settle="${escHtml(bid)}" type="button">核销 / 剔除退票</button>
              ` : ""}
            </div>
          </div>`;
        }).join("") : `<div class="q-sub">当前暂无工资结款批次，点击「生成本期工资打款表」发起新一批次。</div>`}
      </div>

      <div class="card tabular">
        <h2 style="margin:0;font-size:var(--fs-lg)">2. 抖店 7 天退货站点二段结款（重售补尾款 · completeReturnStationResale）</h2>
        <p class="q-sub" style="margin:0">退回平台站点质检合格后先付 ${Math.round(cfg.settlementPolicy.douyinReturnAdvanceBp / 100)}% 工价；二次售出关联新单号后补付剩余尾款入织女账本。</p>
        ${returns.length ? returns.map((r) => `
          <div class="row-item">
            <div>
              <strong>退货单 ${escHtml(r._id)} · 包裹 ${escHtml(r.packageId || "-")}</strong>
              <span class="badge b-warn" style="margin-left:5px">待重售补尾款 ¥${fenToYuan(r.returnBalanceFen || 0)}</span>
              <div class="q-sub">站点在库合格，填写二次售出新订单号即可补付尾款</div>
            </div>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
              <input id="inpResale_${escHtml(r._id)}" style="min-height:34px;padding:4px 8px;border:1px solid var(--line-strong);border-radius:7px;font-size:var(--fs-xs);width:165px" placeholder="输入重售新单号" aria-label="重售新单号" />
              <button class="btn btn-primary btn-xs" data-resale-settle="${escHtml(r._id)}" type="button">重售补尾款</button>
            </div>
          </div>
        `).join("") : `<div class="q-sub">当前无待重售补尾款的退货站点在库件。</div>`}
      </div>

      <div class="card tabular">
        <h2 style="margin:0;font-size:var(--fs-lg)">3. 快递丢件理赔二段核销与小程序退款审批</h2>
        ${claims.length ? claims.map((c) => `
          <div class="row-item">
            <div>
              <strong>丢件理赔 ${escHtml(c._id)} · 包裹 ${escHtml(c.packageId || "-")}</strong>
              <span class="badge b-err" style="margin-left:5px">快递理赔待到账</span>
              <div class="q-sub">已先行全额垫付织女工价</div>
            </div>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
              <input id="inpClaim_${escHtml(c._id)}" type="number" step="1" min="0" value="40" style="min-height:34px;padding:4px 8px;border:1px solid var(--line-strong);border-radius:7px;font-size:var(--fs-xs);width:92px" aria-label="实收赔付元" />
              <input id="inpClaimRef_${escHtml(c._id)}" type="text" placeholder="快递理赔单号" style="min-height:34px;padding:4px 8px;border:1px solid var(--line-strong);border-radius:7px;font-size:var(--fs-xs);width:140px" aria-label="快递理赔单号" />
              <button class="btn btn-ok btn-xs" data-claim-recover="${escHtml(c._id)}" type="button">赔付到账核销</button>
              <button class="btn btn-ghost btn-xs" data-claim-bad="${escHtml(c._id)}" type="button">坏账核销</button>
            </div>
          </div>
        `).join("") : `<div class="q-sub">当前无在途快递丢件理赔单。</div>`}
        <div class="sec-lbl" style="margin-top:4px"><span>小程序买家退款单审批（admin.resolveRefund）</span></div>
        ${refunds.length ? refunds.map((rf) => `
          <div class="row-item">
            <div>
              <strong>退款单 ${escHtml(rf._id)} · ¥${fenToYuan(rf.amountFen || 0)}</strong>
              <span class="badge b-warn" style="margin-left:5px">${escHtml(rf.trigger || "买家申请")}</span>
              <div class="q-sub">订单 ${escHtml(rf.orderId || "-")} · 状态 ${escHtml(rf.status)}</div>
            </div>
            <div style="display:flex;gap:6px">
              <button class="btn btn-primary btn-xs" data-rf-op="approve:${escHtml(rf._id)}" type="button">同意原路退款</button>
              <button class="btn btn-ghost btn-xs" data-rf-op="reject:${escHtml(rf._id)}" type="button">驳回申请</button>
            </div>
          </div>
        `).join("") : `<div class="q-sub">当前无待审批小程序退款单。</div>`}
      </div>
    `);
  }

  if (tab === "people") {
    const weavers = STATE.weavers || [];
    const dirtyWeavers = weavers.filter((w) => w.pool === "live" && (w.doudianAddrSyncState === "dirty_addr_changed" || w.doudianAddrSyncState === "pending_sync"));
    const coldWeavers = weavers.filter((w) => w.doudianAddrSyncState === "cold_evicted");
    const d1Pct = Math.min(100, Math.round((STATE.d1SlotsUsed / 500) * 100));
    const q = STATE.peopleSearch.trim().toLowerCase();
    const filteredWeavers = weavers.filter((w) => {
      if (STATE.peoplePoolFilter === "cold_evicted") {
        if (w.doudianAddrSyncState !== "cold_evicted") return false;
      } else if (STATE.peoplePoolFilter !== "all" && w.pool !== STATE.peoplePoolFilter) {
        return false;
      }
      if (q && !`${w.weaverNo} ${w.name} ${w.region} ${w.userId}`.toLowerCase().includes(q)) return false;
      return true;
    });

    const pageSize = Math.max(10, Number(STATE.peoplePageSize || 25));
    const totalPeoplePages = Math.max(1, Math.ceil(filteredWeavers.length / pageSize));
    const curPeoplePage = Math.max(1, Math.min(totalPeoplePages, Number(STATE.peoplePage || 1)));
    STATE.peoplePage = curPeoplePage;
    const pagedWeavers = filteredWeavers.slice((curPeoplePage - 1) * pageSize, curPeoplePage * pageSize);

    return wrap(`
      <div class="card tabular">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <h2 style="margin:0;font-size:var(--fs-lg)">1. 抖店 500 地址池水位、改址熔断与冷降级席位</h2>
          <span class="badge ${dirtyWeavers.length ? "b-err" : "b-ok"}">${dirtyWeavers.length ? `${dirtyWeavers.length} 人待同步/熔断` : "地址池全绿 synced"}</span>
        </div>
        <div class="section-split">
          <div class="sub-panel">
            <div class="kv-line"><strong>抖店 D1（主店 · 500 槽位上限）</strong><strong>${STATE.d1SlotsUsed} / 500（${d1Pct}%）</strong></div>
            <div class="meter-bar"><div class="meter-fill ${d1Pct >= 90 ? "err" : d1Pct >= 80 ? "warn" : "ok"}" style="width:${d1Pct}%"></div></div>
            <div class="q-sub">前 500 位可上门织女签约默认直入抖店织女池（live 主池）</div>
          </div>
          <div class="sub-panel">
            <div class="kv-line"><strong>冷降级席位（cold_evicted）</strong><span class="badge b-muted">${coldWeavers.length} 人（不占 500 槽）</span></div>
            <div class="q-sub">长期未接单织女冷降级腾出槽位，保留 7 位永久短码与历史账本，随时可恢复。</div>
          </div>
        </div>
        ${dirtyWeavers.slice(0, 20).map((w) => `
          <div class="row-item" style="border-color:var(--err-line);background:var(--err-soft)">
            <div style="flex:1;min-width:220px">
              <strong>${escHtml(w.weaverNo)} · ${escHtml(w.name)}（${escHtml(w.region)}）</strong>
              <span class="badge b-err" style="margin-left:5px">${escHtml(w.doudianAddrSyncState)}</span>
              <div class="q-sub" style="margin-top:3px">别名：${escHtml(w.doudianAddressAlias)}${w.smartAddr ? ` · 地址：${escHtml(w.smartAddr)}` : ""}</div>
            </div>
            <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center">
              ${w.smartAddr ? `<button class="btn btn-ghost btn-xs" data-copy-txt="${escHtml(w.smartAddr)}" data-copy-lbl="抖音智能地址串" type="button">复制地址串</button>` : ""}
              <button class="btn btn-soft btn-xs" data-preflight-del="${escHtml(w.userId)}:${escHtml(w.weaverNo)}" type="button">3 锁核验可删</button>
              <button class="btn btn-primary btn-xs" data-resync-addr="${escHtml(w.userId)}:synced" type="button">标为 synced</button>
              <button class="btn btn-ghost btn-xs" data-resync-addr="${escHtml(w.userId)}:cold_evicted" type="button">冷降级</button>
            </div>
          </div>
        `).join("") || `<div class="transparent-box">当前无改址熔断或待同步地址，全部抖店织女地址状态均为 synced。</div>`}
        ${dirtyWeavers.length > 20 ? `<div class="q-sub">已优先展示前 20 位待同步织女，其余 ${dirtyWeavers.length - 20} 位可在下方检索或拍板台逐项处理。</div>` : ""}
        ${STATE.lastDeletePreflight ? `<div class="sub-panel"><div class="kv-line"><strong>3 锁删址核验结果（${escHtml(STATE.lastDeletePreflight.weaverNo)}）</strong><span class="badge ${STATE.lastDeletePreflight.ok ? "b-ok" : "b-err"}">${escHtml(STATE.lastDeletePreflight.summary)}</span></div></div>` : ""}
      </div>

      <div class="card tabular">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <h2 style="margin:0;font-size:var(--fs-lg)">2. 织女全量检索、接单/信用分干预与特色款认证</h2>
          <div class="filter-bar">
            <label for="inpPeopleSearch" class="sr-only">搜索织女</label>
            <input id="inpPeopleSearch" value="${escHtml(STATE.peopleSearch)}" placeholder="搜短码 / 姓名 / 地区…" />
            <label for="selPeoplePool" class="sr-only">按池别筛选</label>
            <select id="selPeoplePool">
              <option value="all"${STATE.peoplePoolFilter === "all" ? " selected" : ""}>全部织女（${weavers.length}）</option>
              <option value="live"${STATE.peoplePoolFilter === "live" ? " selected" : ""}>抖店主池 live</option>
              <option value="mp"${STATE.peoplePoolFilter === "mp" ? " selected" : ""}>小程序 / 自寄池 mp</option>
              <option value="cold_evicted"${STATE.peoplePoolFilter === "cold_evicted" ? " selected" : ""}>冷降级 cold_evicted</option>
            </select>
          </div>
        </div>
        ${pagedWeavers.map((w) => {
          const hasPapa = (w.certifiedStyles || []).includes("TZ-PAPA-01");
          return `<div class="row-item">
            <div style="flex:1;min-width:230px">
              <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
                <strong>${escHtml(w.weaverNo)} · ${escHtml(w.name)}</strong>
                <span class="badge ${w.pool === "live" ? "b-brand" : "b-ok"}">${w.pool === "live" ? "抖店 live 主池" : "小程序 mp 池"}</span>
                <span class="badge b-muted">${w.shippingMode === "auto_pickup" ? "上门取件" : "村镇自寄"}</span>
                <span class="badge ${w.doudianAddrSyncState === "synced" ? "b-ok" : "b-warn"}">${escHtml(w.doudianAddrSyncState)}</span>
              </div>
              <div class="q-sub" style="margin-top:3px">
                ${escHtml(w.region)} · 累计 ${w.completedCount} 单 · 在手 ${w.inHandCount} 单 · 信用分 <strong>${w.creditScore}</strong> · 已认证款式：${w.certifiedStyles.length ? w.certifiedStyles.map((s) => escHtml(s)).join(" / ") : "基础核心款"}
              </div>
            </div>
            <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center">
              <button class="btn btn-ghost btn-compact" data-credit-delta="${escHtml(w.userId)}:${Math.max(0, w.creditScore - 5)}" type="button">信用 -5</button>
              <button class="btn btn-ghost btn-compact" data-credit-delta="${escHtml(w.userId)}:${Math.min(130, w.creditScore + 5)}" type="button">信用 +5</button>
              <button class="btn btn-ghost btn-compact" data-switch-pool="${escHtml(w.userId)}:${w.pool === "live" ? "mp" : "live"}" type="button">${w.pool === "live" ? "切小程序池" : "升抖店池"}</button>
              <button class="btn btn-soft btn-compact" data-toggle-style="${escHtml(w.userId)}:TZ-PAPA-01:${hasPapa ? "0" : "1"}" type="button">${hasPapa ? "已认 PAPA ✓" : "+ 认证 PAPA"}</button>
              <button class="btn ${w.acceptingOrders ? "btn-ok" : "btn-warn"} btn-compact" data-toggle-taking="${escHtml(w.userId)}:${w.acceptingOrders ? "0" : "1"}" type="button">${w.acceptingOrders ? "接单开" : "已暂停接单"}</button>
            </div>
          </div>`;
        }).join("") || `<div class="q-sub">没有匹配的织女记录。</div>`}
        ${filteredWeavers.length > pageSize ? `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding-top:8px;border-top:1px solid var(--line);flex-wrap:wrap">
            <span class="q-sub">第 ${curPeoplePage} / ${totalPeoplePages} 页 · 共 ${filteredWeavers.length} 位织女（每页 ${pageSize} 位）</span>
            <div style="display:flex;gap:6px">
              <button class="btn btn-ghost btn-xs" data-people-page="${curPeoplePage - 1}" ${curPeoplePage <= 1 ? "disabled" : ""} type="button">上一页</button>
              <button class="btn btn-ghost btn-xs" data-people-page="${curPeoplePage + 1}" ${curPeoplePage >= totalPeoplePages ? "disabled" : ""} type="button">下一页</button>
            </div>
          </div>
        ` : ""}
      </div>

      <div class="card tabular">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <h2 style="margin:0;font-size:var(--fs-lg)">3. 专职审核员治理（单人终判 + 防自审 boundUserId）</h2>
          <button class="btn btn-soft btn-sm" data-open-reviewer="new" type="button">+ 新增专职审核员</button>
        </div>
        ${(STATE.reviewers || []).length ? STATE.reviewers.map((r) => `
          <div class="row-item">
            <div>
              <strong>${escHtml(r.displayName)}（${escHtml(r._id)} · 账号 ${escHtml(r.username)}）</strong>
              <span class="badge ${r.status === "active" ? "b-ok" : "b-err"}" style="margin-left:5px">${r.status === "active" ? "启用中" : "已停用"}</span>
              <div class="q-sub">防自审绑定（boundUserId）：${r.boundUserId ? escHtml(r.boundUserId) : "无关联织女"}</div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button class="btn btn-ghost btn-xs" data-open-reviewer="${escHtml(r._id)}" type="button">改密 / 防自审绑定</button>
              <button class="btn ${r.status === "active" ? "btn-err" : "btn-ok"} btn-xs" data-toggle-rev="${escHtml(r._id)}" type="button">${r.status === "active" ? "停用账号" : "恢复启用"}</button>
            </div>
          </div>
        `).join("") : `<div class="q-sub">尚未创建专职审核员，点击右上角「+ 新增专职审核员」创建。</div>`}
      </div>
    `);
  }

  if (tab === "media") {
    const lib = getYarnLib();
    return wrap(`<div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
        <h2 style="margin:0;font-size:var(--fs-lg)">媒体资产库与 12 色毛线库管理（点击切换断色停用）</h2>
        <span class="badge b-brand">共 ${lib.length} 种在库线材 · ${(STATE.studioAssets.patterns || []).length} 套图解</span>
      </div>
      <div class="media-slots">
        <div class="media-slot filled" style="cursor:default"><span class="badge b-brand">${(STATE.studioAssets.products || []).length} 款</span><strong>商品与质检标准图</strong><span class="q-sub">主图/正侧对照</span></div>
        <div class="media-slot filled" style="cursor:default"><span class="badge b-ok">${STITCH_VIDEOS.length} 条</span><strong>特殊针法短视频</strong><span class="q-sub">单圈挂载 · 零抢音</span></div>
        <div class="media-slot filled" style="cursor:default"><span class="badge b-warn">非卖品</span><strong>考级小样专用图解</strong><span class="q-sub">与在售款隔离</span></div>
        <div class="media-slot filled" style="cursor:default"><span class="badge b-muted">${(STATE.studioAssets.styles || []).length} 款</span><strong>款式 BOM 与背标</strong><span class="q-sub">防亏空核算基准</span></div>
      </div>
      <div class="sec-lbl" style="margin-top:4px"><span>基础色毛线库与供应商色号（实时写云端 admin.upsertYarn）</span></div>
      <div class="yarn-stock-grid">
        ${lib.map((y) => `
          <div class="row-item" style="padding:7px 9px">
            <div style="display:flex;align-items:center;gap:7px">
              <span class="swatch-dot" style="width:15px;height:15px;background:${y.hex}"></span>
              <div><strong style="font-size:var(--fs-xs)">${escHtml(y.name)}</strong><div class="q-sub">${escHtml(y.supCode)} · ¥${y.costYuan.toFixed(1)}</div></div>
            </div>
            <button class="btn ${y.active ? "btn-ghost" : "btn-err"} btn-xs" data-toggle-yarn-stock="${escHtml(y.code)}" type="button">${y.active ? "正常" : "已断色"}</button>
          </div>
        `).join("")}
      </div>
    </div>`);
  }

  if (tab === "funnel_cfg") {
    const rs = STATE.recruitState;
    const waitMap = rs.waitingByRegion || {};
    return wrap(`
      <div class="card tabular">
        <h2 style="margin:0;font-size:var(--fs-lg)">织女筛选题库、大区闸门与 wait_capacity 等候池开闸</h2>
        <div class="row-item">
          <div><strong>全池动态分位放行线（无固定及格线）</strong><div class="q-sub">当前仅放行前 ${rs.passPercentile}% 进入漏斗第 1 步旧作初筛，其余静默进候补池</div></div>
          <div class="seg-ctrl">${[20, 30, 50].map((pct) => `<button class="seg-btn${rs.passPercentile === pct ? " active" : ""}" data-pass-pct="${pct}" type="button">前 ${pct}%</button>`).join("")}</div>
        </div>
        <div class="sec-lbl" style="margin-top:4px"><span>大区开放开关与 wait_capacity 供需等候池开闸放行</span></div>
        ${(rs.regionGates || []).map((rg) => {
          const waitList = waitMap[rg.key] || [];
          return `<div class="row-item">
            <div>
              <strong>${escHtml(rg.name)}</strong>
              <span class="badge ${rg.open ? "b-ok" : "b-muted"}" style="margin-left:5px">${rg.open ? "直通开放中" : "静默候补中"}</span>
              <div class="q-sub">当前 wait_capacity 供需等候池：<strong>${waitList.length} 人</strong></div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button class="btn btn-soft btn-xs" data-release-wait="${escHtml(rg.key)}" ${waitList.length <= 0 ? "disabled" : ""} type="button">开闸放行 1 人 → 签约</button>
              <button class="btn ${rg.open ? "btn-ghost" : "btn-primary"} btn-xs" data-toggle-region="${escHtml(rg.key)}" type="button">${rg.open ? "切为候补" : "开启直通"}</button>
            </div>
          </div>`;
        }).join("")}
        <div class="row-item">
          <div><strong>审美与习惯暗标题库</strong><div class="q-sub">持久化保存至 config/recruitPolicy</div></div>
          <button class="btn btn-ghost btn-sm" data-toggle-quiz type="button">${STATE.showQuizEditor ? "收起题库预览" : "展开查看暗标题库"}</button>
        </div>
        ${STATE.showQuizEditor ? `
          <div class="sub-panel">
            ${(rs.quizBank || []).map((q) => `
              <div class="kv-line" style="border-bottom:1px solid var(--line);padding-bottom:6px">
                <span><strong>Q${q.no}.</strong> ${escHtml(q.title)} <span class="badge b-muted">${escHtml(q.tag)}</span></span>
                <span class="badge b-brand">暗标权重 ${q.weight}%</span>
              </div>
            `).join("")}
          </div>
        ` : ""}
      </div>
    `);
  }

  if (tab === "analytics") {
    const an = STATE.analytics || { styleMetrics: [], excessStock: { weaverExcessQty: 0, returnStationQty: 0, totalQty: 0 }, auditLogs: [] };
    return wrap(`<div class="card tabular">
      <h2 style="margin:0;font-size:var(--fs-lg)">经营复盘、余货清仓台账与敏感操作审计日志</h2>
      ${(an.styleMetrics || []).map((m) => `
        <div class="row-item">
          <div>
            <strong>${escHtml(m.skuCode)}（${escHtml(m.name)}）</strong>
            <div class="q-sub">累计单量 ${m.soldQty} 件 · 返工率 ${m.reworkRatePct}% · 纯工价 ¥${fenToYuan(m.craftFeeFen)} · 单位成本 ¥${fenToYuan(m.unitCostFen)}</div>
          </div>
          <span class="badge ${m.reworkRatePct > 10 ? "b-warn" : "b-ok"}">${m.riskClass === "core" ? "核心款" : "特色款"}</span>
        </div>
      `).join("") || `<div class="q-sub">暂无活跃款式统计。</div>`}
      <div class="row-item">
        <div>
          <strong>余货与退货站点实物台账（超 ${cfg.dispatch.stockClearDays} 天提醒 · 共 ${an.excessStock.totalQty} 件）</strong>
          <div class="q-sub">织女现货余货 ${an.excessStock.weaverExcessQty} 件（派单优先复用）· 退货站点在库合格 ${an.excessStock.returnStationQty} 件</div>
        </div>
        <button class="btn btn-soft btn-sm" data-tab="finance" type="button">去财税页处理重售 →</button>
      </div>
      <div class="sec-lbl"><span>敏感操作不可变审计日志（最新 30 条）</span></div>
      <div class="log-box">
        ${(an.auditLogs || []).map((a) => `
          <div class="log-line">
            <span class="log-time">${escHtml(formatCstDateTime(a.createdAt))}</span>
            <span><strong>${escHtml(a.actorUserId)}</strong> · ${escHtml(a.summary || a.action)}</span>
          </div>
        `).join("") || `<div class="q-sub">暂无审计日志记录。</div>`}
      </div>
    </div>`);
  }

  if (tab === "settings") {
    const d1Pct = Math.min(100, Math.round((cfg.entity.d1SlotsUsed / cfg.entity.doudianSlotLimit) * 100));
    const d2Pct = Math.min(100, Math.round((cfg.entity.d2SlotsUsed / cfg.entity.doudianSlotLimit) * 100));
    const weavers = cfg.bagStickers.weavers || [];
    const selectedBagW = weavers.find((w) => w.weaverId === STATE.bagBindWeaver) || weavers[0];
    const bagPrefix = selectedBagW ? `（带 ${selectedBagW.weaverNo} 前缀）` : "";
    const lowQueue = cfg.bagStickers.lowStockQueue || [];

    return wrap(`
      <div class="card tabular">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <h2 style="margin:0;font-size:var(--fs-lg)">1. 运营鉴权、设备 30 天免密配对与抖店接口驱动切换（P0）</h2>
          <button class="btn btn-ghost btn-xs" id="btnSettingsOpenAuth" type="button">当前：${escHtml(STATE.adminUser)}（锁屏/切换）</button>
        </div>
        <div class="row-item">
          <div>
            <strong>抖店自动化通道驱动（平滑升公司切换）</strong>
            <div class="q-sub">阶段 0/1 个体户使用本地浏览器通道（ego_cdp）；升级有限公司拿到官方授权后一键切官方接口（doudian_openapi）</div>
          </div>
          <div class="seg-ctrl">
            <button class="seg-btn${cfg.doudian.driver === "ego_cdp" ? " active" : ""}" data-driver="ego_cdp" type="button">个体店浏览器 (ego_cdp)</button>
            <button class="seg-btn${cfg.doudian.driver === "doudian_openapi" ? " active" : ""}" data-driver="doudian_openapi" type="button">公司官方 API (doudian_openapi)</button>
          </div>
        </div>
        <div class="sub-panel">
          <div class="kv-line"><strong>签发 30 天免密配对凭证（admin.issueDeviceSession）</strong><span class="q-sub">供 Win11 助手 / Chrome 飞鸽伴侣插件配对</span></div>
          <div class="filter-bar">
            <label for="selDevType" class="sr-only">设备类型</label>
            <select id="selDevType">
              <option value="win11_helper"${STATE.newDeviceType === "win11_helper" ? " selected" : ""}>Win11 电脑助手</option>
              <option value="chrome_ext"${STATE.newDeviceType === "chrome_ext" ? " selected" : ""}>Chrome 飞鸽伴侣插件</option>
            </select>
            <label for="inpDevName" class="sr-only">设备备注名</label>
            <input id="inpDevName" style="flex:1;min-width:180px" value="${escHtml(STATE.newDeviceName)}" placeholder="输入设备备注名（如：杭州运营机 #2）" />
            <button class="btn btn-primary btn-xs" id="btnIssueDevice" type="button">签发 30 天配对码</button>
          </div>
          <div class="filter-bar" style="margin-top:6px">
            <label for="inpWorkstationToken" class="sr-only">本机电脑助手访问令牌</label>
            <input id="inpWorkstationToken" type="password" style="flex:1;min-width:180px" value="${escHtml(STATE.workstationToken || "")}" placeholder="本机助手 X-Workstation-Token（线上托管页连接 :3881 时填写）" />
            <button class="btn btn-soft btn-xs" id="btnSaveWorkstationToken" type="button">保存工作站令牌</button>
          </div>
          ${STATE.issuedDeviceBanner ? `
            <div class="secret-banner" id="issuedDeviceBanner">
              <div class="kv-line">
                <strong>🔑 新签发 30 天免密配对码（${escHtml(STATE.issuedDeviceBanner.deviceId)}）</strong>
                <div style="display:flex;gap:6px">
                  <button class="btn btn-primary btn-compact" data-copy-txt="${escHtml(STATE.issuedDeviceBanner.pairingCode)}" data-copy-lbl="完整配对码" type="button">复制完整配对码</button>
                  <button class="btn btn-ghost btn-compact" id="btnDismissIssuedBanner" type="button">我已保存</button>
                </div>
              </div>
              <div class="q-sub">⚠️ 完整配对码仅本次明文展示，刷新或吊销后即清除。</div>
              <div class="mono-code" style="word-break:break-all">${escHtml(STATE.issuedDeviceBanner.pairingCode)}</div>
            </div>
          ` : ""}
          <div style="display:flex;flex-direction:column;gap:6px;margin-top:4px" id="authorizedDevicesList">
            ${cfg.devices.length ? cfg.devices.map((d) => `
              <div class="row-item" style="padding:7px 10px">
                <div>
                  <strong>${escHtml(d.name || d.deviceId)}</strong>
                  <span class="badge ${d.active ? "b-ok" : "b-muted"}" style="margin-left:5px">${d.active ? "有效" : d.revoked ? "已吊销" : "已过期"}</span>
                  <div class="q-sub">类型：${escHtml(DEVICE_TYPE_LABELS[d.deviceType] || d.deviceType)} · 凭证：<span class="mono-code">${escHtml(d.tokenPreview)}</span> · 有效期至 ${escHtml(formatCstDateTime(d.expiresAt))}</div>
                </div>
                <div style="display:flex;gap:5px">
                  ${d.active ? `<button class="btn btn-soft btn-compact" data-copy-txt="${escHtml(d.tokenPreview)}" data-copy-lbl="凭证摘要" type="button">复制摘要</button>` : ""}
                  <button class="btn btn-err btn-compact" data-revoke-dev="${escHtml(d.deviceId)}" ${!d.active ? "disabled" : ""} type="button">${d.active ? "一键吊销" : "已吊销"}</button>
                </div>
              </div>
            `).join("") : `<div class="q-sub">暂无已签发的 30 天设备配对凭证。</div>`}
          </div>
        </div>
      </div>

      <div class="card tabular">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <h2 style="margin:0;font-size:var(--fs-lg)">2. 冷静期、排产熔断（config 集合）与毛线退货策略（P1）</h2>
          <button class="btn btn-primary btn-xs" id="btnSaveAllCfg" type="button">保存全部排产与熔断参数</button>
        </div>
        <div class="row-item">
          <div><strong>预售定制冷静期（自动拦秒退 + 同买家合单）</strong><div class="q-sub">支持 0 分钟立即入派或 1/2/3 小时冷静观察</div></div>
          <div class="seg-ctrl">${[0, 60, 120, 180].map((m) => `<button class="seg-btn${cfg.doudian.presaleCoolMin === m ? " active" : ""}" data-cool="${m}" type="button">${m === 0 ? "0 冷静立即派" : `${m / 60} 小时`}</button>`).join("")}</div>
        </div>
        <div class="row-item">
          <div><strong>现货直发冷静期（含 0 冷静单件直拍立即入派）</strong><div class="q-sub">当前现货冷静期 ${cfg.doudian.spotCoolMin} 分钟</div></div>
          <div class="seg-ctrl">${[0, 15, 30, 60].map((m) => `<button class="seg-btn${cfg.doudian.spotCoolMin === m ? " active" : ""}" data-spot-cool="${m}" type="button">${m === 0 ? "0 冷静直派" : `${m} 分钟`}</button>`).join("")}</div>
        </div>
        <div class="row-item">
          <div><strong>抖店自动发件波次策略</strong><div class="q-sub">临期（&lt;8h）与满 3 包织女始终支持随时手动单发</div></div>
          <div class="seg-ctrl">
            <button class="seg-btn${cfg.doudian.shipPolicy === "dual" ? " active" : ""}" data-policy="dual" type="button">双波次 10:30+15:30</button>
            <button class="seg-btn${cfg.doudian.shipPolicy === "single" ? " active" : ""}" data-policy="single" type="button">单波次 15:30</button>
            <button class="seg-btn${cfg.doudian.shipPolicy === "manual" ? " active" : ""}" data-policy="manual" type="button">纯手动随时发</button>
          </div>
        </div>
        <div class="form-grid-3">
          <div class="field"><label for="cfgDispStart">每日派单开始（dispatchWindow）</label><input id="cfgDispStart" value="${escHtml(cfg.dispatch.dispatchStart)}" /></div>
          <div class="field"><label for="cfgDispEnd">每日派单截止（整点派单）</label><input id="cfgDispEnd" value="${escHtml(cfg.dispatch.dispatchEnd)}" /></div>
          <div class="field"><label for="cfgRevSla">审照超时升运营 reviewSlaHours（时）</label><input id="cfgRevSla" type="number" min="1" max="12" value="${cfg.dispatch.reviewSlaHours}" /></div>
          <div class="field"><label for="cfgHorMini">小程序排队上限 queueHorizonDays（天）</label><input id="cfgHorMini" type="number" min="1" max="14" value="${cfg.dispatch.miniappHorizonDays}" /></div>
          <div class="field"><label for="cfgHorDy">抖店预售排队上限（天）</label><input id="cfgHorDy" type="number" min="1" max="20" value="${cfg.dispatch.douyinHorizonDays}" /></div>
          <div class="field"><label for="cfgCancelFree">接单无责退单窗 stallGuard（时）</label><input id="cfgCancelFree" type="number" min="1" max="48" value="${cfg.dispatch.cancelFreeHours}" /></div>
          <div class="field"><label for="cfgStallPing">队首无动静询问（时）</label><input id="cfgStallPing" type="number" min="6" max="72" value="${cfg.dispatch.stallPingHours}" /></div>
          <div class="field"><label for="cfgStallReclaim">询问不回自动收回改派（时）</label><input id="cfgStallReclaim" type="number" min="1" max="24" value="${cfg.dispatch.stallReclaimHours}" /></div>
          <div class="field"><label for="cfgSkeinVal">每团免费毛线折算 skeinRedeemUnit（元）</label><input id="cfgSkeinVal" type="number" step="0.1" min="0.5" value="${escHtml(fenToInputYuan(cfg.yarn.skeinRedeemUnitFen))}" /></div>
          <div class="field"><label for="cfgMinSkein">免费毛线起发团数 minShipSkeins</label><input id="cfgMinSkein" type="number" min="1" max="100" value="${cfg.yarn.minShipSkeins}" /></div>
          <div class="field"><label for="cfgYarnIn">毛线运费基准（省内 / 跨省 元）</label><div style="display:flex;gap:5px"><input id="cfgYarnIn" type="number" step="0.5" value="${escHtml(fenToInputYuan(cfg.yarn.shippingFeeInProvFen))}" aria-label="省内运费" /><input id="cfgYarnOut" type="number" step="0.5" value="${escHtml(fenToInputYuan(cfg.yarn.shippingFeeCrossProvFen))}" aria-label="跨省运费" /></div></div>
          <div class="field"><label for="cfgRetAdv">抖店退货先付工价 % / 余货提醒（天）</label><div style="display:flex;gap:5px"><input id="cfgRetAdv" type="number" min="1" max="100" value="${Math.round(cfg.settlementPolicy.douyinReturnAdvanceBp / 100)}" aria-label="退货先付比例" /><input id="cfgClearDays" type="number" min="1" max="30" value="${cfg.dispatch.stockClearDays}" aria-label="余货提醒天数" /></div></div>
        </div>
      </div>

      <div class="card tabular">
        <h2 style="margin:0;font-size:var(--fs-lg)">3. 袋码按织女工号定向印刷（防串袋代钩）与低库存 &lt;10 自动补寄队列（P1）</h2>
        <div class="sub-panel">
          <div class="kv-line"><strong>按织女工号绑定生成袋码批次（admin.generateBagStickers）</strong><span class="badge b-brand">当前包材总余量 ${cfg.bagStickers.bagStockTotal} 枚</span></div>
          <div class="filter-bar">
            <label for="selBagWeaver" class="sr-only">选择织女</label>
            <select id="selBagWeaver">
              ${weavers.length ? weavers.map((w) => `<option value="${escHtml(w.weaverId)}"${STATE.bagBindWeaver === w.weaverId ? " selected" : ""}>${escHtml(w.weaverNo)} · ${escHtml(w.realName)}（${escHtml(w.region)} · 余 ${w.unusedCount}）</option>`).join("") : `<option value="">暂无在岗织女</option>`}
            </select>
            <label for="selBagQty" class="sr-only">印刷数量</label>
            <select id="selBagQty">
              ${[20, 50, 100].map((n) => `<option value="${n}"${STATE.bagBindQty === n ? " selected" : ""}>${n} 枚${escHtml(bagPrefix)}</option>`).join("")}
            </select>
            <button class="btn btn-primary btn-xs" id="btnGenBagStickers" ${weavers.length ? "" : "disabled"} type="button">生成织女专属袋码 CSV</button>
          </div>
        </div>
        <div class="sec-lbl"><span>织女袋码低库存 &lt;10 自动补寄待办队列（${lowQueue.length} 人）</span></div>
        <div id="bagLowStockList" style="display:flex;flex-direction:column;gap:6px">
          ${lowQueue.length ? (STATE.showAllLowBagQueue ? lowQueue : lowQueue.slice(0, 15)).map((item) => `
            <div class="row-item">
              <div>
                <strong>${escHtml(item.weaverNo)} · ${escHtml(item.realName)}（${escHtml(item.region)}）</strong>
                <span class="badge ${item.status === "sent" ? "b-ok" : "b-err"}" style="margin-left:5px">${item.status === "sent" ? "已安排补寄" : `仅剩 ${item.remainingCount} 枚（<10 预警）`}</span>
                <div class="q-sub">${escHtml(item.note || "")}</div>
              </div>
              ${item.status === "pending" ? `
                <div style="display:flex;gap:5px;flex-wrap:wrap">
                  <button class="btn btn-soft btn-xs" data-bag-replenish="${escHtml(item.weaverId)}:solo" type="button">异地独立补寄 30 枚</button>
                  <button class="btn btn-ghost btn-xs" data-bag-replenish="${escHtml(item.weaverId)}:yarn" type="button">随本周毛线合并寄</button>
                </div>
              ` : `<span class="badge b-ok">补寄已登记 ✓</span>`}
            </div>
          `).join("") : `<div class="q-sub">当前所有在岗织女袋码余量均 ≥ 10 枚。</div>`}
          ${lowQueue.length > 15 ? `
            <div style="display:flex;justify-content:space-between;align-items:center;padding-top:4px">
              <span class="q-sub">${STATE.showAllLowBagQueue ? `已展开全部 ${lowQueue.length} 位低库存织女` : `仅展示最紧缺前 15 位（其余 ${lowQueue.length - 15} 位已折叠）`}</span>
              <button class="btn btn-ghost btn-xs" id="btnToggleLowBagQueue" type="button">${STATE.showAllLowBagQueue ? "收起至前 15 位" : `展开全部 ${lowQueue.length} 位`}</button>
            </div>
          ` : ""}
        </div>
      </div>

      <div class="card tabular" id="cfgTaxRow">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <h2 style="margin:0;font-size:var(--fs-lg)">4. 多主体迁移（mchId / 换绑开关）、退货收样址与多抖店 500 槽位（P2）</h2>
          <button class="btn btn-primary btn-xs" id="btnSaveEntityCfg" type="button">保存主体与免税阈值</button>
        </div>
        <div class="form-grid-3">
          <div class="field">
            <label for="cfgLegalEntity">当前运行主体 legalEntityId</label>
            <select id="cfgLegalEntity">
              <option value="sole_prop"${cfg.entity.legalEntityId === "sole_prop" ? " selected" : ""}>个体工商户（sole_prop · 阶段 0/1）</option>
              <option value="ltd"${cfg.entity.legalEntityId === "ltd" ? " selected" : ""}>有限责任公司（ltd · 升公司态）</option>
            </select>
          </div>
          <div class="field"><label for="cfgOldMch">旧个体户微信支付 mchId</label><input id="cfgOldMch" value="${escHtml(cfg.entity.oldMchId)}" placeholder="个体户商户号" /></div>
          <div class="field"><label for="cfgNewMch">新有限公司微信支付 mchId（迁移用）</label><input id="cfgNewMch" value="${escHtml(cfg.entity.newMchId)}" placeholder="升公司后填入新商户号" /></div>
          <div class="field"><label for="cfgSelfShip">村镇自寄邮费补贴 selfShipReimbFen（元）</label><input id="cfgSelfShip" type="number" step="0.5" min="0" value="${escHtml(fenToInputYuan(cfg.entity.selfShipReimbFen))}" /></div>
          <div class="field"><label for="cfgTaxWarn">免税提醒阈值（元）</label><input id="cfgTaxWarn" type="number" step="1000" value="${escHtml(fenToInputYuan(cfg.entity.monthlyRevenueTaxAlertFen))}" /></div>
          <div class="field"><label for="cfgTaxBrake">免税自动刹车线（元）</label><input id="cfgTaxBrake" type="number" step="1000" value="${escHtml(fenToInputYuan(cfg.entity.taxBrakeFen))}" /></div>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <label style="display:inline-flex;align-items:center;gap:7px;cursor:pointer;font-size:var(--fs-sm)">
            <input type="checkbox" id="cfgOpenidRebind" ${cfg.entity.allowOpenidRebind ? "checked" : ""} />开启受控 openid / unionid 换绑开关（升公司不断链迁移期间临时开启）
          </label>
          <span class="badge b-brand">生效商户号：${escHtml(cfg.entity.activeMchId)}</span>
        </div>
        <div class="section-split">
          <div class="sub-panel">
            <div class="kv-line"><strong>抖店 D1（个体主店）</strong><span>${cfg.entity.d1SlotsUsed} / ${cfg.entity.doudianSlotLimit} 槽</span></div>
            <div class="meter-bar"><div class="meter-fill ${d1Pct >= 90 ? "err" : d1Pct >= 75 ? "warn" : "ok"}" style="width:${d1Pct}%"></div></div>
          </div>
          <div class="sub-panel">
            <div class="kv-line"><strong>抖店 D2（有限公司备店）</strong><span>${cfg.entity.d2SlotsUsed} / ${cfg.entity.doudianSlotLimit} 槽</span></div>
            <div class="meter-bar"><div class="meter-fill ${d2Pct >= 90 ? "err" : d2Pct >= 75 ? "warn" : "ok"}" style="width:${d2Pct}%"></div></div>
          </div>
        </div>
        <div class="field">
          <label for="cfgRetAddr">平台退货站点与考级收样真实收件地址（同步织女寄样页与抖店默认退货址）</label>
          <input id="cfgRetAddr" value="${escHtml(cfg.warehouse.returnAddr)}" />
        </div>
        <div class="row-item">
          <div><strong>法务协议版本（${escHtml(cfg.legal.contractTitle)} ${escHtml(cfg.legal.contractVersion)}）</strong><div class="q-sub">${escHtml(cfg.legal.contractSummary)}</div></div>
          <button class="btn btn-ghost btn-sm" id="btnToggleLegalEditor" type="button">${STATE.showLegalEditor ? "收起协议编辑" : "编辑协议版本"}</button>
        </div>
        ${STATE.showLegalEditor ? `
          <div class="sub-panel" id="legalContractEditor">
            <div class="form-grid-2">
              <div class="field"><label for="cfgLegalVersion">协议版本号</label><input id="cfgLegalVersion" value="${escHtml(cfg.legal.contractVersion)}" /></div>
              <div class="field"><label for="cfgLegalTitle">协议标题</label><input id="cfgLegalTitle" value="${escHtml(cfg.legal.contractTitle)}" /></div>
            </div>
            <div class="field"><label for="cfgLegalSummary">协议摘要（展示于织女签约页）</label><input id="cfgLegalSummary" value="${escHtml(cfg.legal.contractSummary)}" /></div>
            <div class="field"><label for="cfgLegalBody">协议正文（选填，留档备查）</label><textarea id="cfgLegalBody" rows="3">${escHtml(cfg.legal.contractBody)}</textarea></div>
            <div style="display:flex;justify-content:flex-end"><button class="btn btn-primary btn-xs" id="btnSaveLegalCfg" type="button">保存法务协议版本</button></div>
          </div>
        ` : ""}
      </div>

      <div class="card tabular" id="cfgHealthCard">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <h2 style="margin:0;font-size:var(--fs-lg)">5. 系统健康巡检与死信队列（systemHealthCheck / DLQ）</h2>
          <button class="btn btn-soft btn-xs" id="btnRefreshHealth" type="button">立即体检</button>
        </div>
        ${STATE.health ? `
          <div class="section-split">
            <div class="sub-panel">
              <div class="kv-line">
                <strong>综合状态</strong>
                <span class="badge ${STATE.health.status === "green" ? "b-ok" : STATE.health.status === "yellow" ? "b-warn" : "b-err"}">${STATE.health.status === "green" ? "健康 green" : STATE.health.status === "yellow" ? "预警 yellow" : "异常 red"}</span>
              </div>
              <div class="q-sub">${escHtml(STATE.health.checks?.ledgerReconcile?.summary || "账本正常")} · ${escHtml(STATE.health.checks?.manualBacklog?.summary || "人工待办正常")}</div>
            </div>
            <div class="sub-panel">
              <div class="kv-line">
                <strong>未处理死信（DLQ）</strong>
                <span class="badge ${(STATE.deadLetters?.length || Number(STATE.health.checks?.deadLetters?.metrics?.openCount ?? 0)) > 0 ? "b-err" : "b-ok"}">${STATE.deadLetters?.length || Number(STATE.health.checks?.deadLetters?.metrics?.openCount ?? 0)} 条</span>
              </div>
              <div class="q-sub">${escHtml(STATE.health.checks?.taxHeadroom?.summary || "")} · 巡检于 ${escHtml(formatCstDateTime(STATE.health.checkedAt))}</div>
            </div>
          </div>
        ` : `<div class="q-sub">尚未拉取健康巡检，点击右上角「立即体检」读取云端探针状态。</div>`}
        <div style="display:flex;flex-direction:column;gap:6px">
          ${(STATE.deadLetters || []).length ? STATE.deadLetters.map((dl) => `
            <div class="row-item" style="padding:8px 10px">
              <div>
                <strong>${escHtml(dl.service || "external")} · ${escHtml(dl.operation || dl.id)}${dl.targetId ? ` (${escHtml(dl.targetId)})` : ""}</strong>
                <span class="badge b-err" style="margin-left:5px">重试 ${Number(dl.retryCount || 1)} 次</span>
                <div class="q-sub">${escHtml(dl.errorMessage || "")} · ${escHtml(formatCstDateTime(dl.updatedAt || dl.createdAt))}</div>
              </div>
              <button class="btn btn-soft btn-compact" data-resolve-dlq="${escHtml(dl.id)}" type="button">归档已处理</button>
            </div>
          `).join("") : `<div class="q-sub">当前 0 条未处理死信事件。</div>`}
        </div>
      </div>
    `);
  }

  // tab === "csv"
  const inTransit = STATE.overview?.inTransitPackages || [];
  return wrap(`
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <h2 style="margin:0;font-size:var(--fs-lg)">抖店离线全 4 跳兜底中心（助手离线 100% 闭环）</h2>
        <span class="badge ${STATE.wsOnline ? "b-ok" : "b-warn"}">${STATE.wsOnline ? "助手在线（备用）" : "当前离线兜底模式"}</span>
      </div>
      <div class="sub-panel">
        <div class="kv-line"><strong>第 1 / 2 跳 · 订单表与退单表导入（防漏退、自动合单进冷静期）</strong><span class="badge b-brand">冷静期：预售 ${cfg.doudian.presaleCoolMin} 分 / 现货 ${cfg.doudian.spotCoolMin} 分</span></div>
        <div class="row-item"><label for="csvOrderFile">① 抖店订单表 (.csv)${STATE.csvOrderFileName ? ` · 已选 ${escHtml(STATE.csvOrderFileName)} (${STATE.csvOrderRows.length} 行)` : ""}</label><input id="csvOrderFile" type="file" accept=".csv,.txt" /></div>
        <div class="row-item"><label for="csvRefundFile">② 抖店退单表 (.csv)${STATE.csvRefundFileName ? ` · 已选 ${escHtml(STATE.csvRefundFileName)} (${(STATE.csvRefundRows || []).length} 行${STATE.csvClosedRefundExternalIds?.length ? `，关闭撤回 ${STATE.csvClosedRefundExternalIds.length} 单` : ""})` : ""}</label><input id="csvRefundFile" type="file" accept=".csv,.txt" /></div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center">
            <label style="display:inline-flex;align-items:center;gap:7px;min-height:36px;cursor:pointer"><input type="checkbox" id="chkZeroRefund" ${STATE.csvZeroRefund ? "checked" : ""} /> 今日确认零退单</label>
            <label style="display:inline-flex;align-items:center;gap:7px;min-height:36px;cursor:pointer"><input type="checkbox" id="chkAutoDispatchNow" ${STATE.csvAutoDispatchNow ? "checked" : ""} /> 跳过冷静期立即派单</label>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-ghost btn-sm" data-csv-op="demo_seed" type="button">载入 2 笔测试订单</button>
            <button class="btn btn-primary btn-sm" data-csv-op="step12" type="button">预检并导入订单/退单</button>
          </div>
        </div>
        ${STATE.csvStep12Summary ? `<div class="transparent-box">${escHtml(STATE.csvStep12Summary)}</div>` : ""}
      </div>

      <div class="sub-panel">
        <div class="kv-line"><strong>第 3 跳 · 包裹中心物流表回导（admin.importDouyinLogistics）</strong><span class="badge b-warn">凭非空「揽件时间」计提毛线池</span></div>
        <p class="q-sub" style="margin:0">上传抖店「包裹中心 .xlsx / .csv」，服务端严格以「揽件时间非空」区分 <span class="mono-code">pickup_scheduled</span> 与 <span class="mono-code">shipped</span>。</p>
        <div class="row-item">
          <label for="csvLogFile">③ 抖店包裹中心导出表 (.xlsx / .csv)${STATE.csvLogFileName ? ` · 已解析 ${STATE.csvLogRows.length} 单` : ""}</label>
          <input id="csvLogFile" type="file" accept=".xlsx,.csv" />
          <button class="btn btn-primary btn-sm" data-csv-op="step3" type="button">回导运单与揽收时间</button>
        </div>
        ${STATE.csvStep3Summary ? `<div class="transparent-box">${escHtml(STATE.csvStep3Summary)}</div>` : ""}
      </div>

      <div class="sub-panel">
        <div class="kv-line"><strong>第 4 跳 · 在线寄件运费账单对账（admin.reconcileDouyinShippingBills）</strong><span class="badge b-ok">预扣 + 尾差双笔合算</span></div>
        <p class="q-sub" style="margin:0">上传抖店「在线寄件账单 .xlsx / .csv」，自动按运单号合并下单预扣运费与签收续重尾差。</p>
        <div class="row-item">
          <label for="csvBillFile">④ 抖店在线寄件运费账单 (.xlsx / .csv)${STATE.csvBillFileName ? ` · 已聚合 ${STATE.csvBills.length} 笔` : ""}</label>
          <input id="csvBillFile" type="file" accept=".xlsx,.csv" />
          <button class="btn btn-primary btn-sm" data-csv-op="step4" type="button">合算双笔运费并核账</button>
        </div>
        ${STATE.csvStep4Summary ? `<div class="transparent-box">${escHtml(STATE.csvStep4Summary)}</div>` : ""}
      </div>
    </div>

    <div class="card tabular">
      <h2 style="margin:0;font-size:var(--fs-lg)">在途包裹手动确认签收（admin.confirmPackageSigned · 兜底解冻工价）</h2>
      ${inTransit.length ? inTransit.map((pkg) => `
        <div class="row-item">
          <div>
            <strong>${escHtml(pkg.packageId)} · 订单 ${escHtml(pkg.orderId)}（织女 ${escHtml(pkg.weaverId || "-")}）</strong>
            <span class="badge b-brand" style="margin-left:5px">在途 shipped</span>
            <div class="q-sub">运单号 ${escHtml(pkg.trackingNo || "待回流")} · 揽收时间 ${escHtml(formatCstDateTime(pkg.pickedUpAt))}</div>
          </div>
          <button class="btn btn-ok btn-xs" data-confirm-signed="${escHtml(pkg.packageId)}" type="button">手动确认签收</button>
        </div>
      `).join("") : `<div class="q-sub">当前无待确认签收的在途包裹。</div>`}
    </div>
  `);
}

function renderRightAutopilot() {
  if (!isAdminAuthed()) return "";
  const rs = readyStats();
  if (effectiveRightCollapsed()) {
    return `<aside id="rightAutopilotAside" class="collapsed-rail" aria-label="已收起的自动驾驶侧栏">
      <button class="rail-icon-btn" data-toggle-right title="展开自动驾驶与波次栏" aria-label="展开自动驾驶与波次栏" type="button">⇤</button>
      <span class="helper-dot" style="background:${STATE.wsOnline ? "var(--ok)" : "var(--warn)"}" title="${STATE.wsOnline ? "电脑助手在线" : "电脑助手离线"}"></span>
      <button class="rail-icon-btn" style="background:var(--brand);color:#FFF;border-color:var(--brand)" data-wave="dispatch_all" title="一键发全部待发包" aria-label="一键发全部 ${rs.totalPkgs} 包" type="button">发${rs.totalPkgs}</button>
    </aside>`;
  }

  const shipPolicy = getSettingsDefaults().doudian.shipPolicy;
  const policyLabel = shipPolicy === "dual" ? "双波次：10:30 / 15:30" : shipPolicy === "single" ? "单波次：15:30 统一发" : "纯手动随时发";
  const wsSnap = STATE.wsSnapshot || null;
  const sweep = wsSnap?.lastReadonlySweep;
  const riskPaused = wsSnap?.riskPaused || null;
  const riskExportUrl = riskPaused?.exportPageUrl && isValidHttpUrl(riskPaused.exportPageUrl) ? String(riskPaused.exportPageUrl).trim() : "";
  const frontierOnline = Boolean(wsSnap?.frontierStatus?.installed && wsSnap?.frontierStatus?.wsReadyState === 1);
  const currentSyncMode =
    wsSnap?.config?.syncMode === "page_json" || wsSnap?.config?.syncMode === "scheduled_csv"
      ? wsSnap.config.syncMode
      : "auto";
  const weaverHtml = STATE.showWeaverRows ? `<div style="display:flex;flex-direction:column;gap:6px">
    ${rs.list.map((w) => {
      const orderCsv = w.orderNos.join(",");
      return `<div style="background:var(--card);border:1px solid ${w.mixRiskCls === "b-err" ? "var(--err-line)" : "var(--line)"};border-radius:7px;padding:7px 8px;font-size:var(--fs-xs)">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:5px">
          <span><strong>${escHtml(w.weaverNo)}</strong>（${w.pkgs}包）<span class="badge ${w.tagCls}" style="margin-left:3px">${escHtml(w.tag)}</span></span>
          <button class="btn ${STATE.wsOnline ? "btn-ghost" : "btn-warn"} btn-compact" data-ship-weaver="${escHtml(w.weaverId)}" type="button">${STATE.wsOnline ? "单发" : "手工发"}</button>
        </div>
        <div style="display:flex;align-items:center;gap:4px;margin-top:4px;flex-wrap:wrap">
          <span class="badge ${w.mixRiskCls}">${escHtml(w.mixRisk)}</span>
          <span style="color:var(--ink-sub);font-size:11px">${escHtml(w.senderAlias)}</span>
        </div>
        <div class="copy-strip">
          <button class="btn btn-soft btn-compact" data-copy-txt="${escHtml(orderCsv)}" data-copy-lbl="${escHtml(w.weaverNo)} 订单号串" type="button">复制单号串</button>
          <button class="btn btn-ghost btn-compact" data-copy-txt="${escHtml(w.weaverNo)}" data-copy-lbl="短码" type="button">短码</button>
          <button class="btn btn-ghost btn-compact" data-copy-txt="${escHtml(w.senderAlias)}" data-copy-lbl="发件别名" type="button">发件别名</button>
        </div>
      </div>`;
    }).join("") || `<div style="font-size:var(--fs-xs);color:var(--ok)">当前 0 包待发 ✓</div>`}
  </div>` : "";

  const wsLogs = (STATE.wsSnapshot?.recentLogs || []).slice(0, 6).map((l) => ({ t: formatCstDateTime(l.ts).slice(11), txt: l.text }));
  const mergedLogs = [...STATE.logs, ...wsLogs].slice(0, 8);
  const wsRunning = Boolean(STATE.wsSnapshot?.running);
  const wsTaskText = STATE.wsSnapshot?.currentTaskText || "";
  const wsExceptions = Array.isArray(STATE.wsSnapshot?.exceptions) ? STATE.wsSnapshot.exceptions : [];
  const wsQueue = STATE.wsSnapshot?.queue || null;
  const wsQueueCounts = wsQueue?.counts || {};
  const wsQueuePending =
    Number(wsQueueCounts.queued || 0) +
    Number(wsQueueCounts.running || 0) +
    Number(wsQueueCounts.retrying || 0);
  const wsQueueBlocked =
    Number(wsQueueCounts.paused_auth || 0) +
    Number(wsQueueCounts.paused_captcha || 0) +
    Number(wsQueueCounts.dead_letter || 0);
  const showWsQueueBar = Boolean(wsQueue && (wsQueue.breakerState !== "closed" || wsQueuePending > 0 || wsQueueBlocked > 0));
  const sc = STATE.selfCheckReport || STATE.wsSnapshot?.lastSelfCheck || null;
  const scBusy = Boolean(STATE.selfCheckRunning || STATE.wsSnapshot?.phase === "self_check");
  const scBadgeCls = scBusy
    ? "b-brand"
    : !sc
      ? "b-muted"
      : sc.status === "green"
        ? "b-ok"
        : sc.status === "yellow"
          ? "b-warn"
          : "b-err";
  const scBadgeTxt = scBusy
    ? "自检中…"
    : !sc
      ? (STATE.wsOnline ? "待自检" : "助手离线")
      : sc.status === "green"
        ? (sc.counts?.healed > 0 ? `已自愈 ${sc.counts.healed}` : "自检通过")
        : sc.status === "yellow"
          ? `预警 ${sc.counts?.warn || 1}`
          : `异常 ${sc.counts?.fail || 1}`;
  const scSubTxt = scBusy
    ? "正在分层探测链路与抖店状态…"
    : sc
      ? `${sc.summaryText} · ${formatCstDateTime(sc.checkedAt).slice(11)}${sc.fromCache ? " (缓存)" : ""}`
      : (STATE.selfCheckError ? STATE.selfCheckError.slice(0, 48) : "开屏自动轻量检，点按钮跑真单演练");

  return `<aside id="rightAutopilotAside" class="col-right" aria-label="自动巡航与发件波次控制栏">
    <div class="sec-lbl">
      <span>发件队列 · 防贴错 + 三件套</span>
      <div style="display:flex;align-items:center;gap:4px">
        <span class="badge ${STATE.wsOnline ? "b-brand" : "b-warn"}">${STATE.wsOnline ? "一键自动" : "手工兜底"}</span>
        <button class="btn btn-ghost btn-compact" data-toggle-right type="button">收起 ⇥</button>
      </div>
    </div>

    <div id="selfCheckRailStrip" style="background:var(--card);border:1px solid ${sc?.status === "red" ? "var(--err-line,#FECACA)" : sc?.status === "yellow" ? "var(--warn-line,#FDE68A)" : "var(--line)"};border-radius:8px;padding:7px 9px;display:flex;flex-direction:column;gap:5px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
        <div style="display:flex;align-items:center;gap:5px;min-width:0">
          <strong style="font-size:var(--fs-xs)">寄件自检</strong>
          <span class="badge ${scBadgeCls}">${escHtml(scBadgeTxt)}</span>
        </div>
        <div style="display:flex;gap:4px;flex-shrink:0">
          <button class="btn btn-ghost btn-compact" id="btnOpenSelfCheckModal" type="button">详情</button>
          <button class="btn btn-soft btn-compact" id="btnRunFullSelfCheck" ${scBusy || !STATE.wsOnline ? "disabled" : ""} type="button">${scBusy ? "自检中" : "一键自检"}</button>
        </div>
      </div>
      <div class="q-sub" style="margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${escHtml(scSubTxt)}">${escHtml(scSubTxt)}</div>
    </div>

    ${wsRunning ? `<div class="urgent-strip" style="background:var(--brand-soft);border-color:var(--brand);color:var(--brand-dark)">
      <span style="flex:1">⏳ ${escHtml(wsTaskText || "工作站正在执行任务…")}</span>
      <button class="btn btn-ghost btn-compact" id="btnWsStopNow" type="button">停止</button>
    </div>` : ""}

    ${showWsQueueBar ? `<div class="urgent-strip" style="${wsQueueBlocked > 0 || wsQueue.breakerState !== "closed" ? "background:var(--err-bg,#FEF2F2);border-color:var(--err-line,#FECACA);color:var(--err)" : ""}">
      <span style="flex:1">队列 待跑 ${wsQueuePending} / 阻断 ${wsQueueBlocked}${wsQueue.breakerState && wsQueue.breakerState !== "closed" ? ` (${escHtml(wsQueue.breakerState)})` : ""}</span>
      ${wsQueueBlocked > 0 || wsQueue.breakerState !== "closed" ? `<button class="btn btn-soft btn-compact" id="btnResumeWsQueue" type="button">恢复队列</button>` : ""}
    </div>` : ""}

    ${wsExceptions.length ? `<div style="display:flex;flex-direction:column;gap:5px">
      ${wsExceptions.slice(0, 3).map((ex) => `
        <div class="guard-note" role="alert" style="margin:0;display:flex;flex-direction:column;gap:4px">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
            <strong>⚠️ ${escHtml(ex.title || "工作站安全拦截")}</strong>
            <button class="btn btn-ghost btn-compact" data-resolve-ws-exc="${escHtml(ex.id)}" type="button">已知晓</button>
          </div>
          <div style="font-size:11px;line-height:1.45">${escHtml(ex.detail || "")}</div>
          ${ex.evidenceCopy ? `<button class="btn btn-soft btn-compact" style="align-self:flex-start" data-copy-txt="${escHtml(ex.evidenceCopy)}" data-copy-lbl="无敏举证话术" type="button">复制举证话术</button>` : ""}
        </div>
      `).join("")}
    </div>` : ""}

    <div class="dispatch-card" id="dispatchCard">
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:var(--fs-xs);color:var(--brand);gap:4px">
        <strong>${policyLabel}</strong>
        <span class="badge b-brand tabular">${rs.weavers}人 · ${rs.totalPkgs}包</span>
      </div>
      ${rs.urgentPkgs > 0 ? `<div class="urgent-strip">
        <span>含 ${rs.urgentPkgs} 包临期加急</span>
        <button class="btn btn-warn btn-compact" data-wave="dispatch_urgent" type="button">先发临期</button>
      </div>` : ""}
      ${weaverHtml}
      <div style="display:flex;gap:5px">
        <button class="btn btn-primary btn-sm" style="flex:1" data-wave="dispatch_all" ${rs.totalPkgs === 0 ? "disabled" : ""} type="button">${rs.totalPkgs ? (STATE.wsOnline ? `一键发全部（${rs.totalPkgs} 包）` : `展开手工复制发（${rs.totalPkgs} 包）`) : "当前 0 包待发"}</button>
        <button class="btn btn-ghost btn-sm" style="padding:0 9px" data-toggle-weavers type="button">${STATE.showWeaverRows ? "收起" : "按人发 ▾"}</button>
      </div>
    </div>

    ${riskPaused ? `<div class="guard-note" id="wsRiskPausedAlert" role="alert" style="margin:0 0 8px;background:var(--err-bg,#FEF2F2);border:1px solid var(--err-line,#FECACA);color:var(--err);display:flex;flex-direction:column;gap:6px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
        <strong>⛔ 自动巡航已暂停（风控/验证门禁）</strong>
        <span class="badge b-err">RISK_PAUSED</span>
      </div>
      <div style="font-size:11px;line-height:1.45">${escHtml(riskPaused.reason || "抖店触发安全验证，请人工在浏览器完成后恢复自动巡航")}</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
        ${riskExportUrl ? `<a class="btn btn-ghost btn-compact" href="${escHtml(riskExportUrl)}" target="_blank" rel="noopener noreferrer">前往抖店验证页 ↗</a>` : ""}
        <button class="btn btn-primary btn-compact" data-ws-action="resume-risk-pause" type="button">已完成验证，恢复自动巡航</button>
      </div>
    </div>` : ""}

    ${wsSnap?.lastOrderPull?.overflowWarning?.overflow ? `<div class="ex-box" style="margin-bottom:8px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
        <strong>⚠️ 建议切定时导单 CSV（已达 ${Number(wsSnap.lastOrderPull.overflowWarning.utilizationPct || 100)}%）</strong>
        <button class="btn btn-soft btn-compact" data-tab="csv" type="button">去导单 CSV</button>
      </div>
      <div style="font-size:11px;line-height:1.45">${escHtml(wsSnap.lastOrderPull.overflowWarning.reason || "当前订单规模接近页面直抓阈值")}</div>
    </div>` : ""}

    <div class="sec-lbl">
      <span>本机抖店工作站（ws://127.0.0.1:3881）</span>
      <span class="badge ${frontierOnline ? "b-ok" : "b-muted"}" id="wsFrontierBadge">${frontierOnline ? "实时推送在线" : (STATE.wsOnline ? "实时推送待机" : "推送离线")}</span>
    </div>
    <div class="slim-row">
      <label for="selWsSyncMode" style="font-size:var(--fs-xs);color:var(--ink-mid)">同步策略</label>
      <select id="selWsSyncMode" data-ws-sync-mode style="min-height:28px;padding:2px 6px;border:1px solid var(--line-strong);border-radius:6px;font-size:var(--fs-xs);background:var(--card);color:var(--ink)" ${!STATE.wsOnline ? "disabled" : ""}>
        <option value="auto"${currentSyncMode === "auto" ? " selected" : ""}>智能切换 (auto)</option>
        <option value="page_json"${currentSyncMode === "page_json" ? " selected" : ""}>页面直调 (page_json)</option>
        <option value="scheduled_csv"${currentSyncMode === "scheduled_csv" ? " selected" : ""}>定时导表 (scheduled_csv)</option>
      </select>
    </div>
    <div class="slim-row">
      <span>热文件夹与导出中心</span>
      <div style="display:flex;gap:4px">
        <button class="btn btn-soft btn-compact" data-ws-action="scan-hotfolder" ${!STATE.wsOnline ? "disabled" : ""} type="button">扫描热文件夹</button>
        <button class="btn btn-ghost btn-compact" data-ws-action="trigger-export" data-report-kind="orders" ${!STATE.wsOnline ? "disabled" : ""} type="button">触发订单导表</button>
      </div>
    </div>
    <div class="slim-row">
      <span>6 页只读巡检 ${sweep ? `<strong style="color:var(--ok)">品${sweep.products?.length ?? 0}/址${sweep.addressBook?.normalAddressCount ?? 0}</strong>` : `<strong style="color:var(--ink-sub)">${STATE.wsOnline ? "待命" : "离线"}</strong>`}</span>
      <button class="btn btn-soft btn-compact" data-wave="readonly" type="button">巡检</button>
    </div>
    <div class="slim-row">
      <span>进单滤退同步</span>
      <button class="btn btn-soft btn-compact" data-wave="sync" type="button">立即拉</button>
    </div>
    <div class="slim-row">
      <span>包裹与运费对账</span>
      <button class="btn btn-ghost btn-compact" data-wave="reconcile" type="button">补跑</button>
    </div>
    <div class="slim-row">
      <span>开播安全库存 <strong style="color:var(--brand)">${escHtml(STATE.safeStock.pushedSummary || "待演算")}</strong></span>
      <button class="btn btn-soft btn-compact" data-open-safestock type="button">调参并推</button>
    </div>

    <div class="sec-lbl"><span>发件自动档位</span></div>
    <div class="seg-ctrl" style="width:100%">
      <button class="seg-btn${STATE.mode === "assist" ? " active" : ""}" style="flex:1" data-mode="assist" type="button">仅填单</button>
      <button class="seg-btn${STATE.mode === "confirm" ? " active" : ""}" style="flex:1" data-mode="confirm" type="button">确认后发</button>
      <button class="seg-btn${STATE.mode === "full" ? " active" : ""}" style="flex:1" data-mode="full" type="button">全自动</button>
    </div>

    <div class="sec-lbl"><span>实时操作流水</span><span class="badge b-muted">只读</span></div>
    <div class="log-box tabular">
      ${mergedLogs.length ? mergedLogs.map((l) => `<div class="log-line"><span class="log-time">${escHtml(l.t)}</span><span>${escHtml(l.txt)}</span></div>`).join("") : `<div class="q-sub">暂无本次操作流水。</div>`}
    </div>
  </aside>`;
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
export function renderWorkstationRailOnly() {
  document.body.classList.toggle("helper-offline", !STATE.wsOnline);
  const pill = document.getElementById("btnHelperStatus");
  if (pill) {
    pill.classList.toggle("is-offline", !STATE.wsOnline);
    const lbl = pill.querySelector("span:last-child");
    if (lbl) lbl.textContent = STATE.wsOnline ? "助手在线" : "助手离线";
  }
  const aside = document.getElementById("rightAutopilotAside");
  if (!isAdminAuthed()) {
    if (aside) aside.remove();
    return;
  }
  if (!aside) {
    renderAll();
    return;
  }
  const focusSnap = captureActiveFocus(aside);
  aside.outerHTML = renderRightAutopilot();
  restoreActiveFocus(focusSnap);
}

export function renderAll() {
  document.body.classList.toggle("helper-offline", !STATE.wsOnline);
  const root = document.getElementById("appRoot");
  const focusSnap = root ? captureActiveFocus(root) : null;
  const openCnt = STATE.tasks.length;
  const unreadCs = Number(STATE.overview?.openTicketsCount ?? STATE.tickets.filter((t) => t.status !== "resolved").length);
  const coolingCnt = (STATE.overview?.coolingOrders || []).length;
  const rs = readyStats();
  const collapsed = effectiveRightCollapsed();
  const tax = getTaxMetrics();
  const taxUsedK = (tax.salesYuan / 1000).toFixed(1);
  const taxLimW = (tax.limitYuan / 10000).toFixed(0);
  const taxColor = tax.salesYuan >= tax.brakeYuan ? "var(--err)" : tax.salesYuan >= tax.warnYuan ? "var(--warn)" : "var(--ok)";
  const recon = STATE.overview?.latestReconcileStatus;
  const reconOk = !recon || (recon.ok === true && Number(recon.mismatchCount ?? 0) === 0);
  const healthStatus = STATE.health?.status || "unknown";
  const openDlqCnt = STATE.deadLetters?.length || Number(STATE.health?.checks?.deadLetters?.metrics?.openCount ?? 0);
  const healthColor = healthStatus === "red" || openDlqCnt > 0 ? "var(--err)" : healthStatus === "yellow" ? "var(--warn)" : "var(--ok)";
  const healthLabel = healthStatus === "red" ? "异常" : openDlqCnt > 0 ? `死信${openDlqCnt}` : healthStatus === "yellow" ? "预警" : "正常";

  let workspaceHtml = "";
  if (STATE.tab === "inbox") workspaceHtml = renderInboxView();
  else if (STATE.tab === "cs") workspaceHtml = renderCsView();
  else if (STATE.tab === "product") workspaceHtml = renderProductStudioView();
  else workspaceHtml = renderSecondaryPages(STATE.tab);

  const activeTabMeta = NAV_TABS.find((x) => !x.sep && x.key === STATE.tab);
  const moreIsActive = activeTabMeta && !activeTabMeta.primary;

  const dbMode = getActiveDbMode();
  const canSwitchDb = isLoopbackOriginPage();
  const envSwitchHtml = canSwitchDb
    ? `<div class="env-switch" id="envSwitchGroup" role="group" aria-label="切换测试库或线上真实数据库">
        <button class="env-btn is-local${dbMode === "local" ? " active" : ""}" data-switch-db="local" aria-pressed="${dbMode === "local" ? "true" : "false"}" type="button" title="本机测试库（演练用，不影响真实店铺）">测试库</button>
        <button class="env-btn is-cloud${dbMode === "cloud" ? " active" : ""}" data-switch-db="cloud" aria-pressed="${dbMode === "cloud" ? "true" : "false"}" type="button" title="CloudBase 线上真实数据库">线上库</button>
      </div>`
    : `<span class="env-pill-static is-cloud" title="当前直连 CloudBase 线上真实数据库">线上库</span>`;

  document.getElementById("appRoot").innerHTML = `
    <header class="app-topbar tabular ${dbMode === "local" ? "env-is-local" : "env-is-cloud"}">
      <nav class="topbar-left" aria-label="全业务工作流一级导航">
        <div class="brand-chip">
          <span class="brand-mark" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M12 12l8-4.5"/><path d="M12 12v9"/><path d="M12 12L4 7.5"/>
            </svg>
          </span>
          <span class="brand-name">无限天真</span>
          ${envSwitchHtml}
        </div>
        ${NAV_TABS.map((item) => {
          if (item.sep) return `<span class="nav-sep" aria-hidden="true"></span>`;
          const cnt = item.key === "inbox" ? openCnt : item.key === "cs" ? unreadCs : null;
          const bCls = item.key === "inbox" ? (openCnt ? "b-warn" : "b-ok") : (unreadCs ? "b-err" : "b-muted");
          const cls = [
            "nav-tab",
            STATE.tab === item.key ? "active" : "",
            item.primary ? "" : "nav-secondary",
            item.hideXs ? "nav-hide-xs" : "",
          ].filter(Boolean).join(" ");
          return `<button class="${cls}" data-tab="${item.key}" aria-current="${STATE.tab === item.key ? "page" : "false"}" type="button">
            <span>${escHtml(item.lbl)}</span>${cnt !== null ? `<span class="badge ${bCls}">${cnt}</span>` : ""}
          </button>`;
        }).join("")}
        <span class="nav-more-wrap">
          <button class="nav-tab${moreIsActive ? " active" : ""}" id="btnOpenMoreNav" type="button">
            <span>${moreIsActive ? `${escHtml(activeTabMeta.lbl)} ▾` : "更多 ▾"}</span>
          </button>
        </span>
      </nav>

      <div class="topbar-right">
        <button class="kpi-chip" data-jump-tax type="button" title="查看主体、多抖店与免税额度阈值">免税 <strong style="color:${taxColor}">¥${taxUsedK}k/${taxLimW}万</strong></button>
        <button class="kpi-chip" data-open-cooling type="button" title="查看新单冷静期队列">冷静 <strong style="color:var(--brand)">${coolingCnt} ▸</strong></button>
        <button class="kpi-chip" data-focus-dispatch type="button" title="定位到今日待发波次队列">待发 <strong>${rs.totalPkgs}</strong></button>
        <button class="kpi-chip" data-tab="finance" type="button" title="前往财税与复式账本">账本 <strong style="color:${reconOk ? "var(--ok)" : "var(--err)"}">${reconOk ? "0差" : "异常"}</strong></button>
        <button class="kpi-chip" id="btnHealthChip" data-jump-health type="button" title="查看系统健康巡检与死信队列">系统 <strong style="color:${healthColor}">${healthLabel}</strong></button>
        <button class="helper-pill${STATE.wsOnline ? "" : " is-offline"}" id="btnHelperStatus" type="button" title="本机抖店工作站 WebSocket 连接态（点击尝试重连）">
          <span class="helper-dot"></span><span>${STATE.wsOnline ? "助手在线" : "助手离线"}</span>
        </button>
        <button class="kpi-chip" id="btnOpenAuth" type="button" title="运营鉴权与锁屏退出">${isAdminAuthed() ? escHtml(STATE.adminUser) : "未登录"}</button>
      </div>
    </header>

    <div class="main-shell${collapsed ? " right-collapsed" : ""}">
      <div class="workspace-pane">${workspaceHtml}</div>
      ${renderRightAutopilot()}
    </div>
  `;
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
      <button class="btn btn-soft btn-xs" id="btnSsCalc" type="button">立即从云端演算（admin.liveSafeStockPlan）</button>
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
  } else if (task.rejectChips && STATE.rejectChips.size > 0) {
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
    rerunBtn.textContent = scBusy ? "正在全量自检…" : "立即全量自检";
  }

  if (scBusy && !sc) {
    el.innerHTML = `<div class="sub-panel"><strong>⏳ 正在执行分层自检（L1–L4）…</strong><div class="q-sub">依次核对云端凭证与配置、抖店登录/滑块、地址簿与退单碰撞、在线寄件页 DOM 契约及真单不提交演练。</div></div>`;
    return;
  }
  if (!sc) {
    el.innerHTML = `<div class="sub-panel"><strong>尚未生成寄件自检报告</strong><div class="q-sub">${STATE.wsOnline ? "点击右上角「立即全量自检」即可执行 L1–L4 完整体检（含真单不提交演练）。" : "请先启动本机工作站（npm run workstation）连接 ws://127.0.0.1:3881。"}</div>${STATE.selfCheckError ? `<div class="field-error" style="margin-top:6px">${escHtml(STATE.selfCheckError)}</div>` : ""}</div>`;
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
    L1: "L1 · 本地与云端底座（含静默自愈）",
    L2: "L2 · 抖店会话与风控状态",
    L3: "L3 · 地址簿槽位、待发织女与退单碰撞",
    L4: "L4 · 在线寄件 DOM 契约与真单不提交演练",
  };
  const overallCls = sc.status === "green" ? "b-ok" : sc.status === "yellow" ? "b-warn" : "b-err";
  const overallTxt = sc.status === "green" ? "绿灯可发" : sc.status === "yellow" ? "黄灯预警（不阻断）" : "红灯异常（建议先修，不阻断）";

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
    <div class="sub-panel">
      <div class="kv-line">
        <strong>${sc.mode === "full" ? "全量自检（L1–L4）" : "开屏轻量自检（L1–L3）"}${sc.fromCache ? " · 5 分钟防抖缓存" : ""}</strong>
        <span class="badge ${overallCls}">${overallTxt}</span>
      </div>
      <div class="q-sub">${escHtml(sc.summaryText)} · 耗时 ${Number(sc.durationMs || 0)} ms · 体检于 ${escHtml(formatCstDateTime(sc.checkedAt))}${scBusy ? " · 正在重新体检…" : ""}</div>
    </div>
    ${dryRunHtml}
    ${groupedHtml}
  `;
}

export function renderMoreNavBody() {
  const openCnt = STATE.tasks.length;
  const unreadCs = Number(STATE.overview?.openTicketsCount ?? 0);
  document.getElementById("moreNavBody").innerHTML = NAV_TABS.filter((t) => !t.sep).map((t) => {
    const cnt = t.key === "inbox" ? openCnt : t.key === "cs" ? unreadCs : null;
    return `
      <button class="more-nav-item${STATE.tab === t.key ? " active" : ""}" data-tab="${t.key}" type="button">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;width:100%">
          <strong>${escHtml(t.lbl)}</strong>
          ${cnt !== null ? `<span class="badge ${cnt ? "b-warn" : "b-ok"}">${cnt}</span>` : `<span class="badge b-muted">${escHtml(t.group.slice(0, 4))}</span>`}
        </div>
        <span>${escHtml(t.desc)}</span>
      </button>
    `;
  }).join("");
}
