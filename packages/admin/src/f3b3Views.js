import {
  APP_BUILD_DATE, APP_VERSION, DB_MODE_META, DEVICE_TYPE_LABELS, FORBIDDEN_TITLE_WORDS, NAV_TABS, STATE, STITCH_VIDEOS,
  byteLen, calcProductEconomics, computeDualEnvState, escHtml as esc, fenToInputYuan, fenToYuan, formatCstDateTime,
  formatEndpointShort, getActiveDbMode, getParentNavKey, getYarnLib, hasDistinctStagingEndpoint, isAdminAuthed, isLoopbackOriginPage, isValidHttpUrl, renderQrSvg,
} from "./f3b3Core.js";
/** @type {(id: string) => any} */
const byId = (id) => document.getElementById(id);
const badge = (cls, txt, extra = "") => `<span class="badge ${cls}"${extra}>${txt}</span>`;
const btn = (cls, label, attrs = "") => `<button class="btn ${cls}" ${attrs} type="button">${label}</button>`;
const kv = (k, v) => `<div class="kv-line"><span>${k}</span>${v}</div>`;
const ri = (left, right = "", cls = "sm") => `<div class="row-item${cls ? ` ${cls}` : ""}">${left}${right}</div>`;
const grpRow = (left, right = "", cls = "") => `<div class="grouped-row${cls ? ` ${cls}` : ""}">${left}${right}</div>`;
const dlgFld = (id, lbl, ctrl) => `<div class="field"><label for="${id}">${lbl}</label>${ctrl}</div>`;
const fldIn = (id, lbl, val, extra = "") =>
  `<label class="fld"><span class="q-sub">${lbl}</span><input id="${id}" class="grouped-input tabular" value="${esc(val)}" ${extra} /></label>`;
const fldGrid = (rows) => rows.map(([id, l, v, ex]) => fldIn(id, l, v, ex)).join("");
const segBtn = (active, attr, lbl) => `<button class="seg-btn seg-pill${active ? " active" : ""}" ${attr} type="button">${lbl}</button>`;
const segBar = (items, cur, attr) => items.map(([k, l]) => segBtn(cur === k, `${attr}="${esc(k)}"`, l)).join("");
const pillBar = (items, cur, attr, cls = "filter-pill tap-btn") =>
  items.map(([k, l]) => `<button class="${cls}${cur === k ? " active" : ""}" ${attr}="${esc(k)}" type="button">${l}</button>`).join("");
const optList = (items, cur) => items.map(([v, l]) => `<option value="${esc(v)}"${cur === v ? " selected" : ""}>${esc(l)}</option>`).join("");
const selBox = (id, items, cur, extra = "") => `<select id="${id}" class="grouped-select"${extra}>${optList(items, cur)}</select>`;
const swBtn = (checked, attrs) =>
  `<button type="button" role="switch" aria-checked="${checked}" ${attrs} class="ios-switch"><span class="ios-switch-knob"></span></button>`;
const cardBox = (body, cls = "p16 col g12", extra = "") => `<div class="apple-card ${cls}"${extra}>${body}</div>`;
const foldBox = (sum, body, extra = 'class="apple-card p14"') =>
  `<details ${extra}><summary class="details-sum">${sum}</summary><div class="details-body">${body}</div></details>`;
const subBox = (body, extra = "") => `<div class="sub-panel"${extra}>${body}</div>`;
const taskCard = (head, info, actions, body = "") =>
  `<article class="task-card"><div class="task-card-head">${head}</div><div class="task-card-info">${info}</div>${body}<div class="task-card-actions">${actions}</div></article>`;
const copyPill = (val, lbl, extra = "") => `<button class="copy-pill${extra ? ` ${extra}` : ""}" data-copy-inline="${esc(val)}" type="button">${lbl}</button>`;
const popBtn = (label, attrs = "", right = "") => `<button class="popover-item" ${attrs} type="button"><span>${label}</span>${right}</button>`;
const emptyRow = (txt, pad = "20px") => `<div class="tc q-sub" style="padding:${pad}">${txt}</div>`;
const fx6 = (body) => `<div class="fx g6">${body}</div>`;
const btnSet = (items, sz = "btn-xs") => items.map(([c, l, a]) => btn(`${c} ${sz}`, l, a)).join("");

export function getActivePart() {
  const parts = STATE.prod.parts || [];
  return parts[STATE.prod.activePartIdx] || parts[0] || { name: "主体", rounds: [] };
}

const URGENT_DOUDIAN_TAG_RE = /催发货|明日达|优先发货|超时未发货|客服承诺早发货/;
const URGENT_RISK_TAG_RE = /加急|临期|超时|urgent/i;
const CARRIER_OPTIONS = [
  ["韵达快递", "韵达快递"], ["中通快递", "中通快递"], ["极兔速递", "极兔速递"], ["申通快递", "申通快递"],
  ["圆通速递", "圆通速递"], ["京东物流", "京东物流"], ["顺丰速运", "顺丰速运"], ["邮政快递包裹", "邮政快递包裹"],
];
const VALID_HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const HOLD_ELIGIBLE_PKG_STATUSES = new Set([
  "confirming", "waiting_dispatch", "offered", "making", "photo_review", "awaiting_seal", "ready_to_ship",
]);
const HOLD_BLOCKED_SHIP_STATUSES = new Set(["pickup_scheduled", "in_transit", "signed"]);

export function isPackageEligibleForManualHold(pkg) {
  if (!pkg || typeof pkg !== "object") return false;
  const pkgId = String(pkg._id || pkg.packageId || "").trim();
  if (!pkgId) return false;
  const st = String(pkg.status || pkg.packageStatus || "").trim();
  if (!st || !HOLD_ELIGIBLE_PKG_STATUSES.has(st)) return false;
  const shipSt = String(pkg.shipmentStatus || "").trim();
  if (HOLD_BLOCKED_SHIP_STATUSES.has(shipSt)) return false;
  return true;
}

export function getWsScheduleDefaults(wsCfg = STATE.wsSnapshot?.config || {}) {
  const validHm = (v, fb) => (typeof v === "string" && VALID_HM_RE.test(v.trim()) ? v.trim() : fb);
  const rawMax = Number(wsCfg?.maxFreightFen);
  return {
    primaryCarrier: String(wsCfg?.primaryCarrier || "").trim() || "韵达快递",
    fallbackCarrier: String(wsCfg?.fallbackCarrier || "").trim() || "中通快递",
    maxFreightFen: Number.isFinite(rawMax) && rawMax > 0 ? Math.round(rawMax) : 600,
    reconcileTimeCst: validHm(wsCfg?.reconcileTimeCst, "09:30"),
    morningDispatchTimeCst: validHm(wsCfg?.morningDispatchTimeCst, "10:30"),
    dispatchTimeCst: validHm(wsCfg?.dispatchTimeCst, "15:30"),
    enableAutoStockCruise: wsCfg?.enableAutoStockCruise !== false,
  };
}

function carrierOptionsWithCurrent(cur) {
  const c = String(cur || "").trim();
  return c && !CARRIER_OPTIONS.some(([v]) => v === c) ? [[c, c], ...CARRIER_OPTIONS] : CARRIER_OPTIONS;
}

export function renderWorkstationExceptionActions(ex) {
  const eid = esc(ex?.id || "");
  const wid = esc(ex?.weaverId || "");
  const freightFen = Number(ex?.suggestedFreightFen || 0);
  const hasFreightOverride = Boolean(ex?.weaverId) && Number.isFinite(freightFen) && freightFen > 0;
  const extOrderId = esc(ex?.externalOrderId || (Array.isArray(ex?.orderIds) ? ex.orderIds[0] : "") || "");
  const dismiss = (lbl = "知道了") => btn("btn-ghost btn-sm tap-btn", lbl, `data-resolve-ws-exc="${eid}"`);
  switch (ex?.kind) {
    case "dispatch_ready":
      return fx6(`${btn("btn-primary btn-sm tap-btn", "确认发出", `data-confirm-ready-wave="1" data-wave="dispatch_all" data-ws-exc-id="${eid}"`)}${dismiss("先不发")}`);
    case "awaiting_confirm":
      return fx6(`${btn("btn-primary btn-sm tap-btn", "确认发出", `data-ws-confirm-weaver="${wid}" data-ws-exc-id="${eid}"`)}${dismiss("先不发")}`);
    case "freight_over_limit":
      return hasFreightOverride
        ? fx6(`${btn("btn-primary btn-sm tap-btn", `按 ¥${(freightFen / 100).toFixed(2)} 放行发出`, `data-ws-freight-weaver="${wid}" data-ws-freight-fen="${freightFen}" data-ws-exc-id="${eid}"`)}${dismiss("跳过")}`)
        : fx6(`${btn("btn-soft btn-sm tap-btn", "调整运费上限", 'data-settings-sec="auto"')}${dismiss("知道了")}`);
    case "dispatch_wal_stuck":
      return btn("btn-danger btn-sm tap-btn", "我已在抖店核实未发出，解除锁定", `data-ws-wal-resolve="${wid}" data-ws-exc-id="${eid}"`);
    case "auth_expired":
      return fx6(`${btn("btn-primary btn-sm tap-btn", "检测并恢复登录", 'data-ws-action="resume-risk-pause"')}${dismiss("知道了")}`);
    case "captcha":
      return fx6(`${btn("btn-primary btn-sm tap-btn", "我已完成验证，检测并恢复", 'data-ws-action="resume-risk-pause"')}${dismiss("知道了")}`);
    case "making_refund_alert":
      return fx6(
        `${btn("btn-danger btn-sm tap-btn", "去售后看板拦截", "data-open-aftersales")}`
        + `${extOrderId ? btn("btn-soft btn-sm tap-btn", "透视订单进度", `data-ws-lookup-order="${extOrderId}"`) : ""}`
        + `${dismiss("知道了")}`,
      );
    case "dispatch_blocked": {
      if (wid) {
        return fx6(`${btn("btn-primary btn-sm tap-btn", "重试该织女发件", `data-ws-retry-weaver="${wid}" data-ws-exc-id="${eid}"`)}${btn("btn-soft btn-sm tap-btn", "查看织女地址", `data-open-weaver-drawer="${wid}"`)}${dismiss("知道了")}`);
      }
      const txt = `${String(ex?.detail || "")} ${String(ex?.title || "")}`;
      if (ex?.sourcePhase === "reconciling" || /对账|运单/.test(txt)) {
        return fx6(`${btn("btn-primary btn-sm tap-btn", "现在对账", 'data-wave="reconcile"')}${dismiss("知道了")}`);
      }
      if (ex?.sourcePhase === "sync_orders" || /热文件夹|配对|售后表/.test(txt)) {
        return fx6(`${btn("btn-primary btn-sm tap-btn", "扫描热文件夹", 'data-ws-action="scan-hotfolder"')}${dismiss("知道了")}`);
      }
      return fx6(`${btn("btn-primary btn-sm tap-btn", "去织女地址核对", 'data-settings-sec="weaver"')}${dismiss("知道了")}`);
    }
    case "daily_slot_exhausted": {
      const isReconcileSlot = ex?.sourcePhase === "reconciling" || String(ex?.detail || "").includes("（reconcile）");
      return fx6(
        `${btn("btn-primary btn-sm tap-btn", isReconcileSlot ? "手动执行对账" : "手动补跑发件", isReconcileSlot ? 'data-wave="reconcile"' : 'data-wave="dispatch_all"')}`
        + `${dismiss("知道了")}`,
      );
    }
    case "stock_mismatch":
      return fx6(`${btn("btn-primary btn-sm tap-btn", "打开安全库存同步", "data-open-safestock")}${btn("btn-soft btn-sm tap-btn", "下载库存 .xlsx", 'data-ws-download-xlsx="stock"')}${dismiss("知道了")}`);
    case "listing_fallback":
      return fx6(`${btn("btn-primary btn-sm tap-btn", "下载建品 .xlsx", `data-ws-download-xlsx="product" data-ws-sku="${esc(ex?.skuCode || "")}"`)}${btn("btn-soft btn-sm tap-btn", "去产品管理", 'data-tab="product"')}${dismiss("知道了")}`);
    case "tax_redline":
      return fx6(`${btn("btn-danger btn-sm tap-btn", "核查免税刹车线", 'data-settings-sec="more"')}${btn("btn-soft btn-sm tap-btn", "查看账单报表", 'data-settings-sec="money"')}${dismiss("知道了")}`);
    case "system_error":
    default:
      return fx6(`${btn("btn-primary btn-sm tap-btn", "运行系统自检", 'data-ws-run-selfcheck="full"')}${btn("btn-soft btn-sm tap-btn", "手动导表兜底", 'data-tab="csv"')}${dismiss("知道了")}`);
  }
}

function getDispatchGroups() {
  const urgentCutoffMs = Date.now() + 12 * 3600_000;
  return (STATE.overview?.doudianDispatchGroups || [])
    .filter((g) => (g.unscheduledPackageCount ?? g.packageCount ?? 0) > 0)
    .map((g) => {
      const orderNos = String(g.unscheduledCommaOrderIds ?? g.commaOrderIds ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const pkgs = Number(g.unscheduledPackageCount ?? g.packageCount ?? orderNos.length ?? 0);
      const isUrgent = g.riskLevel === "urgent" || g.riskLevel === "deadline_urgent" || Boolean(g.preferJdUrgentRelay)
        || Number(g.urgentPackageCount || 0) > 0
        || (typeof g.earliestDeadlineAt === "number" && Number.isFinite(g.earliestDeadlineAt) && g.earliestDeadlineAt > 0 && g.earliestDeadlineAt <= urgentCutoffMs)
        || (Array.isArray(g.riskTags) && g.riskTags.some((t) => URGENT_RISK_TAG_RE.test(String(t))))
        || (Array.isArray(g.packages) && g.packages.some((p) =>
          Boolean(p?.preferJdUrgentRelay)
          || (typeof p?.promisedShipDeadlineAt === "number" && Number.isFinite(p.promisedShipDeadlineAt) && p.promisedShipDeadlineAt > 0 && p.promisedShipDeadlineAt <= urgentCutoffMs)
          || (Array.isArray(p?.doudianRiskTags) && p.doudianRiskTags.some((t) => URGENT_DOUDIAN_TAG_RE.test(String(t))))));
      const isCol = g.riskLevel === "collision_high_risk";
      return {
        weaverId: g.weaverId || "", weaverNo: g.weaverNo || g.weaverId || "",
        name: g.doudianAddressAlias || g.weaverNo || g.weaverId || "织女", pkgs, isUrgent,
        mixRisk: isCol ? "同城异款高危撞车" : g.riskLevel === "mixed_sku" ? "异款需扫面单" : pkgs > 1 ? "同款多包" : "单包直发",
        mixRiskCls: isCol ? "b-err" : g.riskLevel === "mixed_sku" ? "b-warn" : pkgs > 1 ? "b-ok" : "b-muted",
        orderNos, senderAlias: g.doudianAddressAlias || g.weaverNo || "", blockedReason: g.blockedReason || "",
        packages: Array.isArray(g.packages) ? g.packages : [],
      };
    });
}

export function readyStats() {
  const list = getDispatchGroups(), urgentList = list.filter((w) => w.isUrgent);
  return {
    list, urgentList, urgentWeaverIds: urgentList.map((w) => w.weaverId).filter(Boolean),
    weavers: list.length, totalPkgs: list.reduce((s, w) => s + w.pkgs, 0), urgentPkgs: urgentList.reduce((s, w) => s + w.pkgs, 0),
  };
}

function getTaxMetrics() {
  const salesFen = Number(STATE.overview?.currentMonthSalesFen ?? STATE.settings?.entity?.currentMonthSalesFen ?? 0);
  const tp = STATE.overview?.taxPolicy || STATE.settings?.entity || {};
  return {
    salesYuan: salesFen / 100, warnYuan: Number(tp.monthlyRevenueTaxAlertFen ?? 8_000_000) / 100,
    brakeYuan: Number(tp.taxBrakeFen ?? 9_500_000) / 100, limitYuan: Number(tp.solePropMonthlyCeilingFen ?? 10_000_000) / 100,
  };
}

function mergeDef(base, src) {
  const out = { ...base };
  if (src) for (const k of Object.keys(base)) if (src[k] !== undefined && src[k] !== "") out[k] = src[k];
  return out;
}

function getSettingsDefaults() {
  const s = STATE.settings || {}, e = s.entity || {};
  return {
    doudian: mergeDef({ driver: "ego_cdp", shipPolicy: "dual", presaleCoolMin: 120, spotCoolMin: 30 }, s.doudian),
    dispatch: mergeDef({
      dispatchStart: "08:00", dispatchEnd: "21:00", reviewSlaHours: 2, miniappHorizonDays: 3, douyinHorizonDays: 5,
      cancelFreeHours: 12, stallPingHours: 24, stallReclaimHours: 6, stockClearDays: 7,
    }, s.dispatch),
    yarn: mergeDef({ skeinRedeemUnitFen: 510, minShipSkeins: 3, shippingFeeInProvFen: 250, shippingFeeCrossProvFen: 400 }, s.yarn),
    settlementPolicy: { douyinReturnAdvanceBp: s.settlementPolicy?.douyinReturnAdvanceBp ?? 5000 },
    entity: {
      ...mergeDef({
        activeMchId: "MCH_DEFAULT", oldMchId: "", newMchId: "", selfShipReimbFen: 500,
        monthlyRevenueTaxAlertFen: 8_000_000, taxBrakeFen: 9_500_000, solePropMonthlyCeilingFen: 10_000_000,
        currentMonthSalesFen: STATE.overview?.currentMonthSalesFen ?? 0,
        d1SlotsUsed: STATE.d1SlotsUsed ?? 0, d2SlotsUsed: STATE.d2SlotsUsed ?? 0, doudianSlotLimit: 500,
      }, e),
      legalEntityId: e.legalEntityId === "ltd" ? "ltd" : "sole_prop",
      allowOpenidRebind: Boolean(e.allowOpenidRebind || e.allowUnionidRebind),
    },
    warehouse: { returnAddr: s.warehouse?.returnAddr || "" },
    legal: mergeDef({
      contractVersion: "v2026.12", contractTitle: "《织女订单承揽合作协议》",
      contractSummary: "含个体户升有限公司自动承继条款与零押金声明，主键全部使用内部 usr_/ord_/pkg_ ID", contractBody: "",
    }, s.legal),
    alertWebhook: s.alertWebhook || null,
    devices: Array.isArray(s.devices) ? s.devices : [],
    bagStickers: s.bagStickers || { bagStockTotal: 0, lowStockThreshold: 10, weavers: [], lowStockQueue: [] },
  };
}
const getSelectedYarns = () => {
  const lib = getYarnLib();
  return Object.entries(STATE.prod.selectedYarns || {}).map(([code, g]) => {
    const f = lib.find((y) => y.code === code);
    return { code, name: f?.name || code, hex: f?.hex || "#CFD7E8", g };
  });
};

export function renderPhonePreviewHtml() {
  const p = STATE.prod, part = getActivePart(), eco = calcProductEconomics(), yarns = getSelectedYarns();
  if (STATE.previewRole === "weaver") {
    const curRound = part.rounds[p.curPreviewRound] || part.rounds[0];
    const curVid = curRound?.videoId ? STITCH_VIDEOS.find((v) => v.id === curRound.videoId) : null;
    const vidSay = esc(curVid ? curVid.title : "本圈无视频");
    return `<div class="phone-nav"><span>← 返回</span><span>歌词式图解 · ${esc(part.name)}</span><span class="c-ok">防截屏</span></div>
      <div class="phone-body">
        <div class="row-item sm col g4" style="align-items:stretch">
          <div class="fx-b g6"><strong class="fs-sm">${esc(p.skuCode)} · 工价 ¥${esc(p.craftFeeYuan)}${p.enableCustom ? `（绣字+¥${esc(p.customCraftBonusYuan)}）` : ""}</strong>${badge("b-brand", `${esc(p.standardMin)} 分钟`)}</div>
          <div class="fx g4">${yarns.map((y) => `<span class="badge b-muted" style="font-weight:400"><span class="swatch-dot" style="background:${esc(y.hex)}"></span>${esc(y.name)} ${esc(y.g)}g</span>`).join("")}</div>
        </div>
        <div class="fx g4">${(p.parts || []).map((pt, idx) => segBtn(idx === p.activePartIdx, `data-prod-part="${idx}"`, esc(pt.name))).join("")}</div>
        <div class="col g4">${(part.rounds || []).map((rd, i) => {
          const vObj = rd.videoId ? STITCH_VIDEOS.find((v) => v.id === rd.videoId) : null;
          return `<button class="lyric-line${i === p.curPreviewRound ? " cur" : ""}" data-prev-round="${i}" aria-pressed="${i === p.curPreviewRound}" type="button">
            <div class="fx-b g4"><strong>${esc(rd.r)}</strong><span>${vObj ? "▶ 针法视频 · " : ""}${esc(rd.sts)} 针</span></div>
            <div>${esc(rd.text)}</div>${rd.note ? `<div class="fs-xs" style="opacity:0.88;margin-top:2px">提示：${esc(rd.note)}</div>` : ""}</button>`;
        }).join("")}</div>
        <div class="fx g4" style="margin-top:auto">
          ${btn("btn-soft btn-xs f1", curVid ? `▶ ${esc(curVid.title.slice(0, 8))}` : "本圈无视频", `${curVid ? "" : "disabled"} data-say="本圈短视频：${vidSay}（零音频焦点抢占）"`)}
          ${btn("btn-primary btn-xs f1", "下一圈 ✓", "data-next-round")}
        </div>
      </div>`;
  }
  const matYuan = Math.max(eco.materialCostWithWaste, Number(p.yarnPoolYuan || 0)).toFixed(1);
  return `<div class="phone-nav"><span>←</span><span>天真市集（买家视角）</span><span>···</span></div>
    <div class="phone-body">
      <div class="col g4 tc phone-cover">${badge(p.isZeroProfitSku ? "b-ok" : "b-brand", p.isZeroProfitSku ? "无利润公开账目专款" : "主图 1:1 实拍封面")}<strong class="fs-sm">${esc(p.skuCode)}</strong></div>
      <div><div class="tabular c-brand" style="font-size:var(--fs-xl);font-weight:700">¥${Number(p.priceYuan || 0).toFixed(2)}</div>
        <div class="fs-sm" style="font-weight:600;margin-top:2px;line-height:1.38">${esc(p.title)}</div></div>
      <div class="fx g4">
        ${badge("b-muted", String(p.shipMode).startsWith("presale") ? "纯手工预售 5 天发" : "48h 现货直发")}
        ${p.enableCustom ? badge("b-warn", `直绣字母 +¥${esc(p.customExtraYuan)}`) : ""}
        ${p.isZeroProfitSku ? badge("b-ok", "公开透明账目") : ""}
        ${p.isCreatorCollab && p.creatorName ? badge("b-brand", `联名：${esc(p.creatorName)}`) : ""}
      </div>
      ${p.isZeroProfitSku
        ? `<div class="transparent-box tabular"><strong>公开透明成本拆解（无利润专款）：</strong><br/>手艺人净工价 ¥${esc(p.craftFeeYuan)} · 毛线与辅料 ¥${esc(matYuan)} · 运费补贴 ¥${esc(p.shipShareYuan)} · 通道费 ¥${esc(eco.platformFee.toFixed(1))}</div>`
        : `<div class="row-item sm fs-xs c-mid">手艺人纯手工制作 · 随袋附工号护照卡 · 配色：${yarns.map((y) => esc(y.name)).join(" / ") || "基础配色"}</div>`}
      ${btn("btn-ok btn-sm w100", `微信立即支付 ¥${esc(p.priceYuan)}`, 'data-say="模拟预览：买家点击后将拉起微信支付" style="margin-top:auto"')}
    </div>`;
}

export function patchProductDerivedUI() {
  const p = STATE.prod, eco = calcProductEconomics(), bLen = byteLen(p.title);
  const hits = FORBIDDEN_TITLE_WORDS.filter((w) => String(p.title || "").includes(w));
  const titleOk = bLen >= 15 && bLen <= 60 && hits.length === 0, hasOut = eco.outOfStockYarns.length > 0;
  const setBadge = (id, cls, txt) => { const el = byId(id); if (el) { el.className = `badge ${cls} tabular`; el.textContent = txt; } };
  setBadge("titleByteBadge", titleOk ? "b-ok" : "b-err", hits.length ? `含禁用词：${hits.join("、")}` : `${bLen} / 60 字节`);
  setBadge("yarnCostBadge", eco.yarnPoolDeficit ? "b-err" : "b-brand", `线费 ¥${eco.rawYarnCost.toFixed(2)} · 含损耗 ¥${eco.materialCostWithWaste.toFixed(2)}`);
  const gm = byId("yarnPoolGuardMount");
  if (gm) {
    gm.innerHTML = (hasOut ? `<div class="guard-note" role="alert">包含已断色毛线（${esc(eco.outOfStockYarns.join("、"))}），请先取消勾选或去「毛线断色」恢复后再上架。</div>` : "")
      + (eco.yarnPoolDeficit ? `<div class="guard-note" role="alert">毛线补贴（¥${Number(p.yarnPoolYuan || 0).toFixed(2)}）低于实际用线成本（¥${eco.materialCostWithWaste.toFixed(2)}），请调高毛线补贴。</div>` : "");
  }
  const blocked = eco.yarnPoolDeficit || hasOut || !titleOk;
  for (const id of ["btnProdPubAll", "btnProdPubMini"]) if (byId(id)) byId(id).disabled = blocked;
  if (byId("btnProdDownloadXlsx")) byId("btnProdDownloadXlsx").disabled = blocked || !STATE.wsOnline;
  const mb = byId("marginBarMount");
  if (mb) {
    const warn = (!p.isZeroProfitSku && eco.marginPct < 20) || eco.yarnPoolDeficit;
    const head = p.isZeroProfitSku ? `零利润款结余 ¥${eco.netProfit.toFixed(2)}` : `每件毛利 ¥${eco.netProfit.toFixed(2)}（${eco.marginPct.toFixed(1)}%）`;
    mb.innerHTML = `<strong class="${warn ? "c-err" : "c-ok"}">${esc(head)}</strong>
      <span class="q-sub">工钱 ¥${esc(p.craftFeeYuan)} · 线费 ¥${esc(p.yarnPoolYuan)} · 运费 ¥${esc(p.shipShareYuan)} · 辅料 ¥${esc(p.accessoryYuan)}</span>`;
  }
  const pm = byId("phonePreviewMount") || byId("phonePreviewBody");
  if (pm && (!byId("phonePreviewModal") || byId("phonePreviewModal").open)) pm.innerHTML = `<div class="phone-frame">${renderPhonePreviewHtml()}</div>`;
}
const renderUnauthedCard = () => `<main class="col-center"><div class="secondary-wrap"><div class="card tc" style="align-items:center;padding:36px 20px">
  ${badge("b-warn", "尚未登录运营后台")}
  <h2 class="fs-lg" style="margin:6px 0 0">请点击右上角「登录」输入运营口令鉴权</h2>
  <p class="q-sub" style="margin:4px 0 0">支持直连本地开发服或正式 CloudBase HTTP 网关。</p>
  ${btn("btn-primary btn-sm", "打开运营登录弹窗", 'id="btnOpenAuthInline" style="margin-top:8px"')}
</div></div></main>`;
const ADDR_SYNC_LABELS = { synced: "地址已同步", dirty_addr_changed: "地址待更新", pending_sync: "待登记地址", cold_evicted: "很久没接单", retired: "已退出" };
const plainAddrSyncLabel = (s) => ADDR_SYNC_LABELS[s] || s || "待核对";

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
  const syncMode = ["page_json", "scheduled_csv"].includes(ws?.config?.syncMode) ? ws.config.syncMode : "auto";
  const autoOn = ws?.config?.autopilotEnabled !== false, wsRun = Boolean(ws?.running), disWs = !STATE.wsOnline ? "disabled" : "";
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
  const weaverQuick = STATE.showWeaverRows ? `<div class="bt col g6">${rs.list.length ? rs.list.map((w) => {
    const holdPkgs = (w.packages || []).filter((p) => isPackageEligibleForManualHold({ status: p.status || "ready_to_ship", ...p }));
    const pkgRows = holdPkgs.length
      ? `<div class="col g4" style="padding-left:10px">${holdPkgs.map((p) => {
          const pid = esc(p.packageId || p._id || "");
          const ext = esc((p.externalOrderIds || []).join(" / ") || pid);
          return ri(
            `<div class="q-sub mono-code">${pid} · ${ext}${p.skuSummary ? ` · ${esc(p.skuSummary)}` : ""}</div>`,
            btn("btn-warn btn-xs", "暂挂防自动发件", `data-hold-pkg="${pid}"`),
          );
        }).join("")}</div>`
      : "";
    return `${ri(
      `<div><strong>${esc(w.name)}</strong>（${w.pkgs} 包） ${badge(w.mixRiskCls, esc(w.mixRisk))}</div>`,
      `<div class="fx g6">${copyPill(w.orderNos.join(","), "复制单号")}${btn(`${STATE.wsOnline ? "btn-soft" : "btn-warn"} btn-xs`, STATE.wsOnline ? "单发" : "手工发", `data-ship-weaver="${esc(w.weaverId)}"`)}</div>`,
    )}${pkgRows}`;
  }).join("") : `<div class="q-sub">当前没有待发包裹</div>`}</div>` : "";
  const manualHoldList = Array.isArray(STATE.overview?.manualHoldPackages) ? STATE.overview.manualHoldPackages : [];
  const manualHoldStrip = manualHoldList.length ? `<div class="bt col g6">${manualHoldList.slice(0, 5).map((p) => {
    const pid = esc(p._id || p.packageId || "");
    const ext = esc((p.externalOrderIds || []).join(" / ") || p.orderId || pid);
    return ri(
      `<div class="q-sub mono-code">暂挂 · ${pid} · ${ext}${p.manualHoldReason ? ` · ${esc(p.manualHoldReason)}` : ""}</div>`,
      `<div class="fx g6">${btn("btn-primary btn-xs tap-btn", "解除暂挂", `data-release-hold-pkg="${pid}"`)}${btn("btn-soft btn-xs tap-btn", "改派其他人", `data-reassign-hold-pkg="${pid}"`)}</div>`,
    );
  }).join("")}</div>` : "";
  const scheduledPickups = (STATE.overview?.doudianDispatchGroups || []).flatMap((g) =>
    (g.packages || [])
      .filter((p) => p.shipmentStatus === "pickup_scheduled" && p.trackingNo)
      .map((p) => ({ ...p, weaverId: g.weaverId, weaverNo: g.weaverNo || g.weaverId })),
  );
  const scheduledPickupStrip = scheduledPickups.length ? `<div class="bt col g6" id="scheduledPickupStrip">
    <div class="fx-b"><span class="q-sub">已约取件待揽收 · <strong class="tabular">${scheduledPickups.length}</strong> 包（若在抖店手动取消寄件，可一键重置待重发）</span></div>
    ${scheduledPickups.slice(0, 8).map((p) => {
      const pid = esc(p.packageId || ""), trk = esc(p.trackingNo || "");
      const ext = esc((p.externalOrderIds || []).join(" / ") || pid);
      return ri(
        `<div class="q-sub mono-code"><strong>${esc(p.weaverNo)}</strong> · ${ext} · 运单 ${trk}${p.bagQrCode ? ` · 袋码 ${esc(p.bagQrCode)}` : ""}</div>`,
        `<div class="fx g6">${copyPill(p.trackingNo, "复制单号")}${btn("btn-warn btn-xs tap-btn", "抖店已取消·重置重发", `data-reset-cancelled-pickup="${pid}" data-tracking-no="${trk}"`)}</div>`,
      );
    }).join("")}</div>` : "";
  const blockedTxt = blocked.slice(0, 2).map((d) => `${d.weaverNo || d.weaverId}：${d.reason || "地址或规则受阻"}`).join("；");
  const retryAttr = `data-wave="dispatch_blocked_retry" data-blocked-weavers="${esc(retryIds.join(","))}"`;
  const modeLabel = STATE.mode === "full" ? "全自动" : STATE.mode === "assist" ? "只填单" : "确认后发";
  return `<section class="auto-banner ${isRed ? "state-red" : isGreen ? "state-green" : ""}" id="dispatchCard" aria-label="自动运行状态">
    <div class="auto-banner-row">
      <div class="fx f1 min0" style="align-items:flex-start;gap:14px">
        <span class="status-orb ${orbCls}" aria-hidden="true"></span>
        <div class="col g6 min0">
          <div class="fx"><h1 class="type-title">${esc(headline)}</h1>${frontierOn ? badge("b-ok", "实时推送在线", ' id="wsFrontierBadge"') : ""}</div>
          <div class="banner-metrics tabular">
            <span>档位 <strong>${autoOn ? modeLabel : `已暂停（${modeLabel}）`}</strong></span><span>下次发件 <strong>${esc(nextShip)}</strong></span><span>待发 <strong>${rs.totalPkgs}</strong></span>
            ${ws?.lastOrderPull ? `<span>拉单 <strong>${Number(ws.lastOrderPull.ordersCount || 0)}</strong></span>` : ""}
            ${coolingCnt > 0 ? `<button class="copy-pill" data-open-cooling type="button">待派 ${coolingCnt}</button>` : ""}
            <span>对账 <strong class="${reconOk ? "c-ok" : "c-err"}">${reconOk ? "平账" : "有差"}</strong></span>
          </div>
        </div>
      </div>
      <div class="fx shrink0">
        ${wsRun ? `${badge("b-brand", "执行中")}${btn("btn-ghost tap-btn", "停止（会暂停自动）", 'id="btnWsStopNow" title="停止当前任务，并同时暂停自动运行"')}` : ""}
        ${rs.totalPkgs > 0 ? btn("btn-primary tap-btn", STATE.wsOnline ? `现在发件（${rs.totalPkgs}）` : `手工发件（${rs.totalPkgs}）`, 'data-wave="dispatch_all"') : ""}
        ${STATE.wsOnline ? btn("btn-ghost tap-btn", autoOn ? "暂停自动" : "恢复自动", 'data-ws-action="toggle-auto"') : ""}
        <div class="manual-menu-wrap">
          <button class="btn btn-ghost tap-btn" id="btnManualMenu" data-toggle-manual-menu aria-expanded="${STATE.manualMenuOpen}" type="button">手动执行 ▾</button>
          <div class="glass-popover" id="manualMenuPopover"${STATE.manualMenuOpen ? "" : " hidden"}>
            ${popBtn("现在拉单", `data-wave="sync_all" ${disWs}`)}
            ${popBtn("现在发件", `data-wave="dispatch_all" ${rs.totalPkgs === 0 ? "disabled" : ""}`, `<span class="tabular q-sub">${rs.totalPkgs} 包</span>`)}
            ${popBtn("现在对账", `data-wave="reconcile" ${disWs}`)}
            ${rs.urgentPkgs > 0 ? popBtn("先发加急单", 'data-wave="dispatch_urgent"', badge("b-err", rs.urgentPkgs)) : ""}
            ${retryIds.length > 0 && STATE.wsOnline ? popBtn(`重发被拦 ${retryIds.length} 人`, retryAttr) : ""}
            <div class="popover-sep"></div>
            <button class="popover-item c-brand" data-tab="csv" type="button"><span>导入订单表格</span></button>
            <details style="padding:2px 6px 4px"><summary class="q-sub" style="cursor:pointer;list-style:none;padding:4px 6px">更多工具 ▾</summary>
              <div class="col g4" style="padding-top:4px">
                ${popBtn(STATE.showWeaverRows ? "收起按人发件" : "按织女单发", "data-toggle-weavers", `<span class="q-sub">${rs.weavers}人</span>`)}
                ${popBtn("更新开播库存", "data-open-safestock")}
                <div class="fx-b g6" style="padding:4px 8px"><label for="selWsSyncMode" class="q-sub">读取方式</label>
                  <select id="selWsSyncMode" class="mini-sel" data-ws-sync-mode ${disWs}>${optList([["auto", "自动"], ["page_json", "网页直读"], ["scheduled_csv", "定时表格"]], syncMode)}</select></div>
                ${popBtn("读取下载表格", `data-ws-action="scan-hotfolder" ${disWs}`)}
                ${popBtn("导出抖店订单表", `data-ws-action="trigger-export" data-report-kind="orders" ${disWs}`)}
              </div>
            </details>
          </div>
        </div>
      </div>
    </div>
    ${riskPaused ? `<div class="guard-note col" id="wsRiskPausedAlert" role="alert" style="border-radius:14px;padding:12px 14px">
      <div class="fx-b"><strong>${isCloudPause ? "运营后台登录已过期，自动任务已暂停" : isAuthPause ? "抖店登录已失效，自动发件已暂停" : "抖店需要安全验证，发件已暂停"}</strong>${badge("b-err", "已暂停")}</div>
      <div class="fs-xs" style="line-height:1.5">${esc(riskPaused.reason || (isCloudPause ? "在运营总控台重新登录后会自动恢复，或点下方按钮继续" : "去抖店页面过完验证后，系统会自动恢复或点下方按钮继续"))}</div>
      <div class="fx">${riskUrl && !isCloudPause ? `<a class="btn btn-danger btn-sm" href="${esc(riskUrl)}" target="_blank" rel="noopener noreferrer">去抖店过验证 ↗</a>` : ""}
        ${btn("btn-primary btn-sm tap-btn", isCloudPause ? "我已重新登录，检测并恢复" : "我已完成验证，检测并恢复", 'data-ws-action="resume-risk-pause"')}</div></div>` : ""}
    ${ws?.lastOrderPull?.overflowWarning?.overflow ? `<div class="guard-note fx-b" style="border-radius:14px">
      <span>单量已达网页读取负荷 ${Number(ws.lastOrderPull.overflowWarning.utilizationPct || 100)}%，建议改用表格导入</span>${btn("btn-soft btn-xs", "去导入表格", 'data-tab="csv"')}</div>` : ""}
    ${blocked.length > 0 ? `<div class="fx-b fs-xs warn-strip">
      <span class="c-warn">上次发件成功 ${Number(ld?.dispatchedWeavers || 0)} 人，跳过 ${blocked.length} 人（${esc(blockedTxt)}）</span>
      ${retryIds.length > 0 && STATE.wsOnline ? btn("btn-warn btn-xs", `只重发被跳过的 ${retryIds.length} 人`, retryAttr) : ""}</div>` : ""}${weaverQuick}${manualHoldStrip}${scheduledPickupStrip}
  </section>`;
}
const TASK_CAT_MAP = {
  address_sync: ["addr", "改地址"], review: ["qc", "看照片"],
  aftersale: ["refund", "退单拦截"], mp_refund: ["refund", "退单拦截"], manual_hold: ["refund", "退单拦截"],
  ticket: ["chat", "买家客服"], ticket_alert: ["chat", "买家客服"], funnel: ["recruit", "新人与发包"], starter_kit: ["recruit", "新人与发包"],
};
const mapTaskCat = (t) => { const [key, label] = TASK_CAT_MAP[t.kind] || ["pay", "工资与签收"]; return { key, label }; };

function getDedupedOpenTickets() {
  const alertIds = new Set(
    (STATE.tasks || []).filter((t) => t.kind === "ticket_alert" || t.kind === "ticket")
      .map((t) => String(t.raw?._id || t.id.replace(/^tkt:/, ""))).filter(Boolean),
  );
  return (STATE.tickets || []).filter((t) => t.status !== "resolved" && !alertIds.has(String(t._id || "")));
}

function renderInboxView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const open = STATE.tasks, wsSnap = STATE.wsSnapshot || null;
  const wsExc = Array.isArray(wsSnap?.exceptions) ? wsSnap.exceptions : [], openTkts = getDedupedOpenTickets();
  const cur = open.find((t) => t.id === STATE.selectedId) || open[0] || null;
  if (cur && STATE.selectedId !== cur.id) STATE.selectedId = cur.id;
  const counts = { all: open.length + wsExc.length + openTkts.length };
  for (const t of open) { const k = mapTaskCat(t).key; counts[k] = (counts[k] || 0) + 1; }
  if (wsExc.length) counts.alert = wsExc.length;
  if (openTkts.length) counts.chat = (counts.chat || 0) + openTkts.length;
  if (STATE.inboxFilter !== "all" && !counts[STATE.inboxFilter]) STATE.inboxFilter = "all";
  const filters = [["all", "全部"], ["alert", "助手提醒"], ["addr", "改地址"], ["qc", "看照片"], ["refund", "退单拦截"], ["chat", "买家客服"], ["recruit", "新人与发包"], ["pay", "工资与签收"]]
    .filter(([k]) => k === "all" || (counts[k] || 0) > 0);
  const filterHtml = counts.all > 0 ? `<div class="filter-pills" role="tablist" aria-label="按类别筛选待处理">${filters.map(([k, lbl]) =>
    `<button class="filter-pill tap-btn${STATE.inboxFilter === k ? " active" : ""}" data-inbox-filter="${k}" role="tab" aria-selected="${STATE.inboxFilter === k}" type="button">${esc(lbl)} ${counts[k] || 0}</button>`
  ).join("")}</div>` : "";
  const cards = [];
  if (STATE.inboxFilter === "all" || STATE.inboxFilter === "alert") {
    for (const ex of wsExc) {
      const isCritical = ex.severity === "critical" || ex.kind === "daily_slot_exhausted";
      const sevBadge = isCritical ? badge("b-err", "需要处理") : badge("b-warn", "提醒");
      const copyValue = ex.evidenceCopy || (Array.isArray(ex.orderIds) && ex.orderIds.length ? ex.orderIds.join(",") : "");
      const actions = renderWorkstationExceptionActions(ex);
      cards.push(taskCard(
        `${sevBadge}<h3 class="type-heading">${esc(ex.title || "需要核对")}</h3>${copyValue ? copyPill(copyValue, "复制详情") : ""}`,
        esc(ex.detail || ""), actions,
      ));
    }
  }
  const selfShipYuan = fenToInputYuan(getSettingsDefaults().entity.selfShipReimbFen);
  for (const t of open) {
    const cat = mapTaskCat(t);
    if (STATE.inboxFilter !== "all" && STATE.inboxFilter !== cat.key) continue;
    const isSel = STATE.selectedId === t.id, defCnt = isSel && t.rejectChips ? STATE.rejectChips.size : 0, tid = esc(t.id);
    const copyVal = t.addrSmartText || t.raw?.externalOrderIds?.[0] || t.raw?.trackingNo || "";
    const copyLbl = t.kind === "aftersale" ? (t.raw?.trackingNo ? `单号 ${t.raw.trackingNo}` : "复制话术")
      : t.addrSmartText ? "复制地址" : (t.raw?.trackingNo ? `单号 ${t.raw.trackingNo}` : "复制单号");
    const photoStrip = t.photos ? fx6(btn("btn-ghost btn-xs tap-btn", "看大图对比", `data-zoom-idx="0" data-zoom-task="${tid}"`) + (t.rejectChips || []).map((r) => {
      const picked = isSel && STATE.rejectChips.has(r);
      return btn(`${picked ? "btn-err" : "btn-ghost"} btn-xs tap-btn`, esc(r), `data-chip-task="${tid}" data-chip="${esc(r)}"${picked ? "" : ' style="font-weight:400"'}`);
    }).join("")) : "";
    const kitErr = STATE.kitTrackErrorById?.[t.id] ?? "";
    const kitInput = t.kind === "starter_kit" ? `<div class="fx"><label for="kitTrack_${tid}" class="sr-only">快递单号</label>
      <input id="kitTrack_${tid}" data-kit-track="${tid}" class="grouped-input" style="max-width:240px" value="${esc(STATE.kitTrackingById?.[t.id] ?? "")}" placeholder="填快递单号，如 ZT7580098877" />
      ${kitErr ? `<span class="field-err" id="kitTrackErr_${tid}" role="alert">${esc(kitErr)}</span>` : ""}</div>` : "";
    const pickupChoice = t.pickupChoice ? `<div class="fx">${[
      ["auto_pickup", "快递可上门取件", "发抖店订单"], ["self_dropoff", "自己去网点寄", `每单补 ¥${esc(selfShipYuan)} 运费`],
    ].map(([v, h, sub]) => `<label class="radio-card${t.pickupChoice === v ? " selected" : ""}"><input type="radio" name="pickup_${tid}" value="${v}" `
      + `data-task-pickup="${esc(t.raw.userId)}" ${t.pickupChoice === v ? "checked" : ""} /><div><strong>${h}</strong><div class="q-sub">${sub}</div></div></label>`).join("")}</div>` : "";
    const useAutofill = t.kind === "address_sync" && STATE.wsOnline && !t.missingSendAddr;
    const more = [
      useAutofill && [`data-resolve="${tid}"`, "抖店已改好，标记完成"], t.secondaryLabel && [`data-secondary="${tid}"`, esc(t.secondaryLabel)],
      t.hasRetakeBtn && [`data-retake="${tid}"`, "退回重拍照片"],
      t.hasStationReturnBtn && [`data-as-station-inbox="${esc(t.raw.packageId)}"`, "改退回余货站（先付 50%）"],
      t.kind === "aftersale" && ["data-open-aftersales", "去售后详情页"], t.kind === "address_sync" && ['data-settings-sec="weaver"', "去织女名册查看"],
    ].filter(Boolean).map(([a, l]) => `<button class="popover-item" ${a} type="button">${l}</button>`);
    cards.push(taskCard(
      `<span class="task-tag-pill">${esc(cat.label)}</span><h3 class="type-heading">${esc(t.title)}</h3>${copyVal ? copyPill(copyVal, esc(copyLbl), "tap-btn") : ""}`,
      `${esc(t.sub || "")}${t.missingSendAddr ? " · 织女还没在小程序填发货地址" : ""}`,
      `<div class="fx g10">${useAutofill
        ? `${btn("btn-primary tap-btn", "去抖店填地址", `data-inbox-autofill-addr="${esc(t.raw.userId)}"`)}<span class="q-sub">存完自动补发</span>`
        : btn("btn-primary tap-btn", esc(t.primaryLabel), `data-resolve="${tid}"${defCnt > 0 || t.missingSendAddr ? " disabled" : ""}`)}
        ${t.kind === "manual_hold" ? btn("btn-soft tap-btn", "解除暂挂", `data-release-hold-pkg="${esc(t.raw._id)}"`) : ""}
        ${defCnt > 0 ? btn("btn-danger tap-btn", `打回重做（${defCnt}）`, `data-secondary="${tid}"`) : ""}</div>`
      + (more.length ? `<details class="card-more-details"><summary>更多</summary><div class="card-more-menu">${more.join("")}</div></details>` : ""),
      `${photoStrip}${kitInput}${pickupChoice}`,
    ));
  }
  if (STATE.inboxFilter === "all" || STATE.inboxFilter === "chat") {
    for (const tk of openTkts) cards.push(taskCard(
      `${badge("b-warn", "买家客服")}<h3 class="type-heading">${esc(tk.senderName || tk.weaverName || tk.title || "待回复消息")}</h3>`,
      esc((tk.messages || []).slice(-1)[0]?.text || tk.summary || "等待回复"), btn("btn-primary btn-sm tap-btn", "去回复", `data-open-ticket="${esc(tk._id)}"`),
    ));
  }
  const mergedLogs = [
    ...STATE.logs, ...STATE.resolvedToday.slice(0, 8).map((d) => ({ t: "本次", txt: `${d.title} · ${d.doneText}` })),
    ...(wsSnap?.recentLogs || []).slice(0, 12).map((l) => ({ t: formatCstDateTime(l.ts).slice(11), txt: l.text })),
  ].slice(0, 20);
  const logRows = mergedLogs.length
    ? mergedLogs.map((l) => `<div class="auto-log-row"><span class="shrink0 mono-sub">${esc(l.t)}</span><span>${esc(l.txt)}</span></div>`).join("")
    : `<div class="auto-log-row"><span class="q-sub">今天还没有记录</span></div>`;
  return `<div class="page-wrap">${renderAutopilotBanner()}${filterHtml}
    ${cards.length ? `<div class="task-cards-stack">${cards.join("")}</div>` : `<div class="zen-empty-card">
      <div class="zen-check-ring" aria-hidden="true">✓</div><div class="type-heading">今天的事都处理完了</div>
      <div class="q-sub">系统会继续自动发件和对账，有新情况会弹窗提醒你</div>
      <div class="fx" style="margin-top:6px;justify-content:center">${btnSet([["btn-ghost", "刷新状态", "data-refresh-overview"], ["btn-ghost", "去产品管理", 'data-tab="product"']], "btn-sm tap-btn")}</div></div>`}
    <details class="auto-log-fold">
      <summary><span class="fx"><span class="dot-ok" aria-hidden="true"></span><span>今天自动与操作记录（<strong class="tabular">${mergedLogs.length}</strong> 条）</span></span><span class="q-sub">查看记录 ▾</span></summary>
      <div class="auto-log-list tabular">${logRows}</div></details></div>`;
}
const AS_STAGE = {
  pending_review: ["待审冻结", "b-warn", (p) => [
    ["btn-primary", "确认已退单（按阶段止损）", `data-as-confirm-refund="${p}"`], ["btn-soft", "买家撤回 / 解除冻结", `data-as-release="${p}"`],
  ]],
  cancel_pickup_pending: ["待撤快递", "b-err", (p) => [
    ["btn-primary", "确认已撤件（转余货）", `data-as-pickup-outcome="cancelled" data-as-pkg="${p}"`],
    ["btn-danger", "已被揽收 → 转在途拦截", `data-as-pickup-outcome="already_picked_up" data-as-pkg="${p}"`],
  ]],
  in_transit_intercept: ["在途拦截", "b-err", (p) => [
    ["btn-primary", "拦截退回织女余货", `data-as-transit-outcome="return_to_weaver_stock" data-as-pkg="${p}"`],
    ["btn-warn", "改退平台站点（50%预付）", `data-as-transit-outcome="return_to_station" data-as-pkg="${p}"`],
    ["btn-ghost", "拦截失败 → 签收退货", `data-as-transit-outcome="failed_to_signed_return" data-as-pkg="${p}"`],
    ["btn-danger", "快递丢件立项", `data-as-loss="${p}"`],
  ]],
  signed_return_pending: ["签收退货", "b-warn", (p) => [
    ["btn-primary", "登记退货到站（50%预付）", `data-as-return-station="${p}"`],
    ["btn-danger", "快递丢件立项", `data-as-loss="${p}"`], ["btn-soft", "解除冻结（恢复结算）", `data-as-release="${p}"`],
  ]],
};

function renderAftersaleKanbanView() {
  const ov = STATE.overview || {}, cases = Array.isArray(ov.aftersaleCases) ? ov.aftersaleCases : [];
  const station = Array.isArray(ov.returnStationItems) ? ov.returnStationItems : [], refunds = Array.isArray(ov.pendingRefunds) ? ov.pendingRefunds : [];
  const filter = STATE.aftersaleFilter || "all", cnt = (st) => cases.filter((c) => c.aftersaleState === st).length;
  const visible = filter === "station_and_mp" ? [] : cases.filter((c) => filter === "all" || c.aftersaleState === filter);
  const showStMp = filter === "all" || filter === "station_and_mp";
  const filterBar = segBar([
    ["all", `全部 (${cases.length + station.length + refunds.length})`], ["pending_review", `待审冻结 (${cnt("pending_review")})`],
    ["cancel_pickup_pending", `待撤快递 (${cnt("cancel_pickup_pending")})`], ["in_transit_intercept", `在途拦截 (${cnt("in_transit_intercept")})`],
    ["signed_return_pending", `签收退货 (${cnt("signed_return_pending")})`], ["station_and_mp", `站点与小程序 (${station.length + refunds.length})`],
  ], filter, "data-as-filter");
  return `<div class="secondary-wrap"><div class="card g10">
    <div class="fx-b">
      <div><strong class="fs-md">全阶段售后与退货看板</strong><div class="q-sub">覆盖未发货待审冻结、已预约待撤快递、已揽收在途拦截、签收7天退货与站点待重售</div></div>
      <div class="fx g6">${filterBar}</div>
    </div>
    ${!visible.length && (!showStMp || (!station.length && !refunds.length)) ? emptyRow("当前筛选下没有待处理售后或退货案件。", "28px 16px") : ""}
    ${visible.map((c) => {
      const [lbl, bCls, mkBtns] = AS_STAGE[c.aftersaleState] || [c.aftersaleState, "b-muted", () => []], pid = esc(c.packageId);
      const contact = [c.trackingNo && `运单 ${c.trackingNo}`, c.courierName && `快递员 ${c.courierName}`, c.courierPhone, c.stationPhone && `网点 ${c.stationPhone}`].filter(Boolean).join(" · ");
      return subBox(`<div class="fx-b">
          <div class="fx g6">${badge(bCls, esc(lbl))}${badge("b-muted", esc(c.status))}<strong>${esc(c.skuSummary || c.packageId)}</strong><span class="q-sub mono-code">${pid}</span></div>
          <span class="q-sub">${c.weaverNo ? `织女 ${esc(c.weaverNo)}` : "未派织女"} · 工价 ¥${fenToYuan(c.craftFeeFen || 0)}</span></div>
        <div class="q-sub">外部单号：${esc((c.externalOrderIds || []).join(" / ") || c.packageId)}${contact ? ` · ${esc(contact)}` : ""}</div>
        ${c.aftersaleNote ? `<div class="q-sub c-mid">说明：${esc(c.aftersaleNote)}</div>` : ""}
        <div class="fx g6">
          <input id="asTrack_${pid}" class="grouped-input fs-xs" style="width:210px;height:30px;padding:4px 8px;border-radius:6px" placeholder="登记买家退回运单号…" value="${esc(c.aftersaleReturnTrackingNo || "")}" />
          ${btn("btn-ghost btn-xs", "保存退回单号", `data-as-save-track="${pid}"`)}
          ${c.safeProofText ? btn("btn-soft btn-xs", "复制无敏话术", `data-copy-txt="${esc(c.safeProofText)}" data-copy-lbl="无敏举证话术"`) : ""}</div>
        <div class="fx g6 bt" style="padding-top:6px">${btnSet(mkBtns(pid))}</div>`);
    }).join("")}
    ${showStMp && refunds.length ? `<div class="sec-lbl" style="margin-top:4px"><span>小程序待审退款 (${refunds.length})</span>${badge("b-err", "待人工拍板")}</div>
      ${refunds.map((rf) => {
        const rid = esc(rf._id);
        return ri(`<div><strong>${rid} · ¥${fenToYuan(rf.amountFen || 0)}</strong><div class="q-sub">订单 ${esc(rf.orderId)} · 包裹 ${esc(rf.packageId)} · ${esc(rf.trigger)} · ${esc(rf.reason || "")}</div></div>`,
          fx6(btnSet([["btn-primary", "同意退款", `data-mp-refund-act="approve" data-mp-refund-id="${rid}"`], ["btn-danger", "驳回", `data-mp-refund-act="reject" data-mp-refund-id="${rid}"`]])), "");
      }).join("")}` : ""}
    ${showStMp && station.length ? `<div class="sec-lbl" style="margin-top:4px"><span>平台退货站点待重售 (${station.length})</span>${badge("b-brand", "已付50% · 重售后补尾款")}</div>
      ${station.map((it) => ri(
        `<div><strong>退款单 ${esc(it._id)} · 包裹 ${esc(it.packageId)}</strong>
          <div class="q-sub">已预付 ¥${fenToYuan(it.returnAdvanceFen || 0)} · 待补尾款 ¥${fenToYuan(it.returnBalanceFen || 0)} · 状态 ${esc(it.returnStationStatus || "pending_resale")}</div></div>`,
        btn("btn-soft btn-xs", "去财务页核销重售尾款 →", 'data-tab="finance"'), "",
      )).join("")}` : ""}
  </div></div>`;
}

function renderCsView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const tickets = STATE.tickets || [], ov = STATE.overview || {};
  const asTotal = (ov.aftersaleCases?.length || 0) + (ov.returnStationItems?.length || 0) + (ov.pendingRefunds?.length || 0);
  const modeBar = `<div class="fx-b" style="margin-bottom:8px"><div class="fx g6">
    ${segBar([["tickets", `工单沟通 (${tickets.length})`], ["aftersales", `售后退货看板 (${asTotal})`]], STATE.csViewMode === "aftersales" ? "aftersales" : "tickets", "data-cs-mode")}
  </div>${btn("btn-ghost btn-xs", "刷新售后状态", "data-refresh-overview")}</div>`;
  if (STATE.csViewMode === "aftersales") return `<div class="col" style="height:100%;overflow:auto">${modeBar}${renderAftersaleKanbanView()}</div>`;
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
  const csRow = (k, v) => `<div class="row-item col g4" style="align-items:flex-start"><span class="q-sub">${k}</span>${v}</div>`;
  return `<div class="col" style="height:100%">${modeBar}<div class="cs-grid f1 min0">
    <aside class="pane-box" aria-label="客服会话列表">
      <div class="fx g4" style="padding:8px 9px;border-bottom:1px solid var(--line)">${segBar([["all", "全部"], ["weaver", "织女工单"], ["wechat", "微信买家"], ["douyin", "抖店联动"]], STATE.csFilter, "data-cs-f")}</div>
      <div class="f1" style="overflow-y:auto">${filtered.length ? filtered.map((t) => {
        const b1 = badge(t.role === "weaver" ? "b-brand" : "b-ok", t.role === "weaver" ? "织女工单" : "买家咨询");
        const b2 = badge(t.status === "resolved" ? "b-ok" : "b-err", t.status === "resolved" ? "已结案" : "待处理");
        return `<div class="q-item no-leading${cur?._id === t._id ? " active" : ""}">
          <button class="q-row-btn" data-cs-pick="${esc(t._id)}" aria-current="${cur?._id === t._id}" type="button">
            <div class="fx-b g6 w100" style="margin-bottom:2px">${b1}${b2}</div>
            <div class="q-title">${esc(t.userId || t._id)} · ${esc(TKT_TYPES[t.type] || t.type || "常规工单")}</div>
            <div class="q-sub">${esc(t.content || "")}</div></button></div>`;
      }).join("") : emptyRow("当前无待处理工单，所有织女/买家工单已清空。", "18px 12px")}</div>
    </aside>
    <section class="pane-box cs-chat-wrap" aria-label="会话沟通区">
      ${cur ? `<div class="cs-head">
          <div><strong class="fs-md">${esc(cur.userId || cur._id)}（${esc(cur._id)}）</strong><div class="q-sub">创建于 ${esc(formatCstDateTime(cur.createdAt))} · 状态 ${esc(cur.status)}</div></div>
          ${badge(cur.status === "resolved" ? "b-ok" : "b-warn", cur.status === "resolved" ? "已结案" : "处理中")}</div>
        <div class="cs-messages">
          <div class="msg msg-in"><div class="msg-meta">${esc(cur.userId || "用户")} · ${esc(formatCstDateTime(cur.createdAt))}</div><div>${esc(cur.content || "")}</div></div>
          ${(cur.reply || cur.adminReply) ? `<div class="msg msg-out"><div class="msg-meta">运营回复 · ${esc(formatCstDateTime(cur.updatedAt))}</div><div>${esc(cur.reply || cur.adminReply)}</div></div>` : ""}
        </div>
        <div class="cs-composer">
          <div class="fx g4">${quick.map(([l, txt]) => btn("btn-soft btn-xs", `+ ${esc(l)}`, `data-cs-quick="${esc(txt)}"`)).join("")}</div>
          <div class="fx g6" style="align-items:flex-end"><label for="csInputBox" class="sr-only">客服回复输入框</label>
            <textarea id="csInputBox" rows="2" class="f1 fs-sm cs-textarea" placeholder="输入回复内容并提交 admin.resolveTicket…">${esc(STATE.csDraft)}</textarea>
            <button class="btn btn-primary btn-sm" id="btnCsSend" type="button">回复并结案</button></div></div>`
        : emptyRow("当前无活跃工单。你也可以在右侧输入抖店订单号进行无敏履约 X 光透视查询。", "36px 20px")}
    </section>
    <aside class="pane-box col" style="padding:11px 12px" aria-label="订单履约透视卡">
      <div class="sec-lbl"><span>抖店订单 X 光履约透视</span>${badge("b-muted", "只读无敏")}</div>
      <div class="filter-bar"><input id="inpCsLookupOrder" class="f1" value="${esc(STATE.csLookupQuery || "")}" placeholder="输入抖店订单号查询…" />${btn("btn-soft btn-xs", "透视", 'id="btnCsLookupOrder"')}</div>
      ${card ? `${csRow("查询结果", `<strong>${card.found ? esc(card.externalOrderId || "命中") : "未找到对应订单"}</strong>`)}${card.found ? `${csRow("包裹状态", `<strong class="c-brand">${esc(card.packageStatus || "-")}</strong>`)}
          ${csRow("匿名手艺人（无敏）", `<strong>${esc(card.weaverRegion || "江浙沪")} · ${esc(card.weaverNo || "待派")}</strong>`)}
          ${btn("btn-soft btn-sm", "一键复制无敏举证", `data-copy-txt="${esc(card.safeProofText || `订单 ${card.externalOrderId} 当前状态：${card.packageStatus}`)}" data-copy-lbl="无敏举证话术"`)}
          ${isPackageEligibleForManualHold(card) ? btn("btn-warn btn-sm", "暂挂防自动发件", `data-hold-pkg="${esc(card.packageId)}"`) : ""}
          ${card.packageStatus === "manual_hold" ? `<div class="fx g6">${btn("btn-primary btn-xs tap-btn", "解除暂挂", `data-release-hold-pkg="${esc(card.packageId)}"`)}${btn("btn-soft btn-xs tap-btn", "改派其他人", `data-reassign-hold-pkg="${esc(card.packageId)}"`)}</div>` : ""}` : ""}`
        : `<div class="q-sub">输入抖店单号可即时查询真实钩织进度与无敏飞鸽举证话术（admin.lookupOrderFulfillmentCard）。</div>`}
      ${btn("btn-ghost btn-sm", "去系统配置补印袋码 →", 'data-tab="settings"')}
    </aside>
  </div></div>`;
}

function renderProductStudioView() {
  if (!isAdminAuthed()) return renderUnauthedCard();
  const p = STATE.prod, part = getActivePart(), eco = calcProductEconomics(), lib = getYarnLib();
  const outCnt = lib.filter((y) => !y.active).length, styles = STATE.studioAssets.styles || [];
  const bLen = byteLen(p.title), hits = FORBIDDEN_TITLE_WORDS.filter((w) => String(p.title || "").includes(w));
  const titleOk = bLen >= 15 && bLen <= 60 && hits.length === 0;
  const blocked = eco.yarnPoolDeficit || eco.outOfStockYarns.length > 0 || !titleOk;
  const yarns = getSelectedYarns(), mainYarn = yarns[0] || { code: lib[0]?.code || "YARN-WHITE-01", name: lib[0]?.name || "奶白", g: 20 };
  const marginWarn = (!p.isZeroProfitSku && eco.marginPct < 20) || eco.yarnPoolDeficit;
  const draftBtn = (lbl) => `<button class="btn btn-ghost btn-compact" data-reset-prod-draft type="button" style="min-height:22px;padding:0 7px;margin-left:4px">${lbl}</button>`;
  const titleBadge = !titleOk
    ? `<span id="titleByteBadge" class="field-err tabular">${hits.length ? `含禁用词：${hits.join("、")}` : `需 15–60 字节（当前 ${bLen}）`}</span>`
    : `<span id="titleByteBadge" class="sr-only">${bLen} / 60 字节</span>`;
  const extraYarns = yarns.length > 1
    ? `<div class="price-grid-3">${fldGrid(yarns.slice(1).map((y) => [`yarnG_${esc(y.code)}`, `${esc(y.name)}（克）`, y.g, `type="number" inputmode="numeric" min="1" max="200" data-yarn-g="${esc(y.code)}"`]))}</div>` : "";
  const partTabs = (p.parts || []).length > 1 ? `<div class="part-tabs">${(p.parts || []).map((pt, idx) => {
    const act = idx === p.activePartIdx;
    return `<button class="part-tab${act ? " active" : ""}" data-prod-part="${idx}" type="button"><span>${esc(pt.name)}</span>${badge(act ? "b-ok" : "b-muted", `${(pt.rounds || []).length}圈`)}</button>`;
  }).join("")}${btn("btn-ghost btn-xs", "+ 加部件", "data-add-part")}</div>` : "";
  const custFields = p.enableCustom ? [
    ["inpProdCustomExtra", "绣字买家加价（元）", p.customExtraYuan, 'type="number" step="1" min="0"'],
    ["inpProdCustomBonus", "绣字织女加钱（元）", p.customCraftBonusYuan, 'type="number" step="0.5" min="0"'],
  ] : [];
  const creatorFields = p.isCreatorCollab ? `<div class="price-grid-3">${fldGrid([
    ["inpProdCreatorName", "创作者编号", p.creatorName],
    ["inpProdRoyalty", "版权费（元）", p.royaltyYuan, 'type="number" step="0.5" min="0"'],
    ["inpProdTraffic", "分润（%）", p.trafficPct, 'type="number" min="0" max="50"'],
  ])}</div>` : "";
  return `<div class="page-wrap">
    <div class="fx-b g12">
      <div><h1 class="type-title">产品管理</h1><div class="q-sub tabular" style="margin-top:3px">共 ${styles.length} 款 · ${outCnt > 0 ? `${outCnt} 色毛线断货` : `${lib.length} 色毛线全有货`}</div></div>
      <div class="fx">
        <button class="btn btn-card tap-btn" id="btnOpenYarnModal" type="button"><span>毛线断色</span>${badge(`${outCnt > 0 ? "b-err" : "b-ok"} tabular`, outCnt > 0 ? `${outCnt} 断` : "全有货")}</button>
        ${btn("btn-card tap-btn", "复制当前款", 'id="btnProdClone"')}
        ${btn("btn-card tap-btn c-brand", "+ 新建商品", 'style="border-color:var(--brand);font-weight:600" data-new-prod')}
      </div>
    </div>
    <div class="two-col-shell">
      <aside class="grouped-list" aria-label="商品清单">
        ${styles.length ? styles.map((st) => {
          const po = (STATE.studioAssets.products || []).find((x) => x.skuCode === st._id);
          const firstY = Array.isArray(st.yarnBom) ? (st.yarnBom[0]?.yarnCode || "") : (Object.keys(st.yarnBom || {})[0] || "");
          const hex = lib.find((y) => y.code === firstY)?.hex || "#CFD7E8", live = po?.status !== "draft" && po?.status !== "inactive";
          return `<button class="prod-list-btn tap-btn${STATE.activeProdKey === st._id ? " active" : ""}" data-load-prod="${esc(st._id)}" type="button">
            <span class="fx g10 f1 min0"><span class="yarn-swatch" style="background:${hex}" aria-hidden="true"></span>
              <span class="f1 min0"><strong class="fs-md trunc" style="display:block;color:var(--ink)">${esc(po?.title || st._id)}</strong>
              <span class="q-sub tabular trunc" style="display:block;margin-top:2px">售价 ¥${fenToInputYuan(po?.priceFen || 0)} · 工钱 ¥${fenToInputYuan(st.craftFeeFen || 0)}</span></span></span>
            ${badge(`${live ? "b-ok" : "b-muted"} shrink0`, live ? "在售" : "草稿")}</button>`;
        }).join("") : `<div class="tc q-sub" style="padding:20px">暂无商品，点右上角「+ 新建商品」开始</div>`}
      </aside>
      <main class="col g16 min0">
        <div class="grouped-list">
          ${grpRow('<label for="inpProdTitle" class="shrink0">商品名称</label>', `<div class="col g4 f1" style="align-items:flex-end;min-width:220px;max-width:340px">
            <input id="inpProdTitle" class="grouped-input w100" value="${esc(p.title)}" placeholder="比如：泡泡花钥匙扣" />${titleBadge}
            <div class="field-err" id="prodNameError" role="alert"${STATE.prodNameError ? "" : " hidden"}>${esc(STATE.prodNameError || "")}</div></div>`)}
          <div class="grouped-row" style="display:block"><div class="price-grid-3">${fldGrid([
            ["inpProdPrice", "售价（元）", p.priceYuan, 'type="number" inputmode="decimal" step="1" min="1" style="font-weight:600"'],
            ["inpProdCraft", "织女工钱（元）", p.craftFeeYuan, 'type="number" inputmode="decimal" step="0.5" min="0" style="font-weight:600"'],
            [`yarnG_${esc(mainYarn.code)}`, "主用线量（克）", mainYarn.g, `type="number" inputmode="numeric" min="1" max="200" data-yarn-g="${esc(mainYarn.code)}" style="font-weight:600"`],
          ])}</div></div>
          <div class="grouped-row col g10" style="align-items:stretch">
            <div class="fx-b"><span class="grouped-row-label">主用毛线颜色</span>
              <span id="yarnCostBadge" class="q-sub tabular">${esc(yarns.map((y) => y.name).join(" / "))} · 线费 ¥${eco.materialCostWithWaste.toFixed(2)}</span></div>
            <div class="fx g6">${lib.map((y) => {
              const on = y.code in (p.selectedYarns || {});
              return `<button class="copy-pill tap-btn${on ? " is-on" : ""}" style="${!y.active ? "opacity:0.45" : ""}" data-toggle-yarn="${esc(y.code)}" aria-pressed="${on}" type="button">
                <span class="yarn-swatch" style="width:10px;height:10px;background:${y.hex}" aria-hidden="true"></span><span>${esc(y.name)}</span></button>`;
            }).join("")}</div>${extraYarns}
            <div id="yarnPoolGuardMount">
              ${eco.outOfStockYarns.length ? `<div class="guard-note" role="alert">包含已断色毛线（${esc(eco.outOfStockYarns.join("、"))}），请取消勾选或去「毛线断色」恢复。</div>` : ""}
              ${eco.yarnPoolDeficit ? `<div class="guard-note" role="alert">毛线补贴（¥${Number(p.yarnPoolYuan || 0).toFixed(2)}）低于用线成本（¥${eco.materialCostWithWaste.toFixed(2)}），请在下方展开调高毛线补贴。</div>` : ""}
            </div>
          </div>
          ${[["lblProdCustom", `支持绣字母定制（+¥${p.customExtraYuan}）`, "chkProdCustom", p.enableCustom], ["lblProdZero", "设为引流测试款（零利润）", "chkProdZeroProfit", p.isZeroProfitSku]]
            .map(([lid, lbl, cid, on]) => grpRow(
              `<span id="${lid}" class="grouped-row-label">${lbl}</span><input type="checkbox" id="${cid}" class="sr-only" ${on ? "checked" : ""} />`,
              swBtn(on, `aria-labelledby="${lid}" data-prod-switch="${cid}"`),
            )).join("")}
        </div>
        ${cardBox(`<div class="fx-b"><strong class="fs-md">织女图解圈数</strong>
            <div class="fx">${btn("btn-ghost btn-xs tap-btn", "预览织女手机页", 'id="btnOpenPhonePreview"')}${btn("btn-ghost btn-xs tap-btn", "+ 加一圈", "data-add-round")}</div></div>${partTabs}
          <div class="col">${(part.rounds || []).map((rd, i) => {
            const vObj = rd.videoId ? STITCH_VIDEOS.find((v) => v.id === rd.videoId) : null;
            return `<div class="round-simple-row"><span class="round-simple-label tabular">第 ${i + 1} 圈</span>
              <input class="grouped-input f1" value="${esc(rd.text)}" data-rd-f="${i}:text" data-rd-enter="${i === part.rounds.length - 1 ? "1" : "0"}" placeholder="写这一圈怎么钩…" aria-label="第 ${i + 1} 圈钩法" />
              ${btn("btn-ghost btn-xs tap-btn", vObj ? "▶ 视频" : "+ 视频", `data-open-vid-pick="${i}"`)}
              ${part.rounds.length > 1 ? btn("btn-ghost btn-xs tap-btn", "删除", `data-rd-op="del:${i}" aria-label="删除第 ${i + 1} 圈"`) : ""}</div>`;
          }).join("")}</div><div class="q-sub">在最后一圈按回车可直接加下一圈</div>`)}
        ${foldBox("抖店发布参数与成本明细（默认继承全店设置）", `<div id="marginBarMount" class="tabular q-sub fx-b g6">
            <strong class="${marginWarn ? "c-err" : "c-ok"}">${p.isZeroProfitSku ? `零利润款结余 ¥${eco.netProfit.toFixed(2)}` : `每件毛利 ¥${eco.netProfit.toFixed(2)}（${eco.marginPct.toFixed(1)}%）`}</strong>
            <span>工钱 ¥${p.craftFeeYuan} · 线费 ¥${p.yarnPoolYuan} · 运费 ¥${p.shipShareYuan} · 辅料 ¥${p.accessoryYuan}</span></div>
          <div class="price-grid-3">${fldIn("inpProdSku", "款式编号", p.skuCode)}
            <label class="fld"><span class="q-sub">发货时间</span>${selBox("selProdShip", [["presale_5", "预售 5 天"], ["presale_7", "预售 7 天"], ["spot_48", "现货 48 小时"], ["spot_24", "现货 24 小时"]], p.shipMode)}</label>
            ${fldGrid([
              ["inpProdMin", "标准工时（分钟）", p.standardMin, 'type="number" min="10" max="600"'],
              ["inpProdYarnPool", "毛线补贴（元）", p.yarnPoolYuan, 'type="number" step="0.5" min="0"'],
              ["inpProdShipShare", "运费补贴（元）", p.shipShareYuan, 'type="number" step="0.5" min="0"'],
              ["inpProdWaste", "毛线损耗（%）", Math.round((p.wasteRateBp || 1000) / 100), 'type="number" step="1" min="0" max="30"'],
              ["inpProdAcc", "辅料成本（元）", p.accessoryYuan, 'type="number" step="0.1" min="0"'],
              ["inpProdDyTpl", "抖店模板商品号", p.douyinTemplateId], ["inpProdLeafCid", "抖店类目编号", p.leafCategoryId], ...custFields,
            ])}</div>
          <div class="fx g12">
            <label class="inline-chk"><span class="q-sub">发到抖店时</span>${selBox("selProdPubMode", [["save_draft", "先存草稿"], ["pause_before_publish", "发布前停下核对"], ["submit_publish", "直接提交审核"]], p.publishMode)}</label>
            ${btn("btn-ghost btn-xs", "+ 套用圆头模板", "data-add-module")}${btn("btn-ghost btn-xs", "+ 新增部件", "data-add-part")}
            <label class="inline-chk"><input type="checkbox" id="chkProdCreator" ${p.isCreatorCollab ? "checked" : ""} /> 联名款</label>
          </div>${creatorFields}`)}
        <div class="fx-b g10" style="padding-top:4px">
          <span class="q-sub" id="prodDraftStatus">${STATE.prodDraftRestored ? `已恢复本地草稿 ${draftBtn("重置")}` : STATE.prodDraftSavedAt ? `刚刚已自动存草稿 ${draftBtn("清空草稿")}` : "草稿会自动保存在本地"}</span>
          <div class="fx">
            <button class="btn btn-ghost tap-btn" id="btnProdDownloadXlsx" ${blocked || !STATE.wsOnline ? "disabled" : ""} type="button"${!STATE.wsOnline ? ' title="需先连接本机电脑助手"' : ""}>下载表格</button>
            <button class="btn btn-card tap-btn" id="btnProdPubMini" ${blocked ? "disabled" : ""} type="button">仅发小程序</button>
            <button class="btn btn-primary tap-btn" id="btnProdPubAll" ${blocked ? "disabled" : ""} type="button">保存并上架</button>
          </div>
        </div>
      </main>
    </div>
  </div>`;
}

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
    ? badge("b-ok", "云端已启用（env）")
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

function renderSettingsHub(forcedSec) {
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

function renderCsvView() {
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

function captureActiveFocus(root) {
  /** @type {any} */
  const el = document.activeElement;
  if (!el || !root.contains(el) || !el.id) return null;
  const isTxt = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
  return { id: el.id, start: isTxt && typeof el.selectionStart === "number" ? el.selectionStart : null, end: isTxt && typeof el.selectionEnd === "number" ? el.selectionEnd : null };
}
function restoreActiveFocus(snap) {
  const next = snap && byId(snap.id);
  if (!next || typeof next.focus !== "function") return;
  next.focus({ preventScroll: true });
  if (snap.start !== null && typeof next.setSelectionRange === "function") try { next.setSelectionRange(snap.start, snap.end ?? snap.start); } catch {}
}

function computeUnifiedStatus() {
  const recon = STATE.overview?.latestReconcileStatus, reconOk = !recon || (recon.ok === true && Number(recon.mismatchCount ?? 0) === 0);
  const hs = STATE.health?.status || "unknown", dlq = STATE.deadLetters?.length || Number(STATE.health?.checks?.deadLetters?.metrics?.openCount ?? 0);
  const sc = STATE.selfCheckReport || STATE.wsSnapshot?.lastSelfCheck || null, rp = STATE.wsSnapshot?.riskPaused || null;
  const exc = Array.isArray(STATE.wsSnapshot?.exceptions) ? STATE.wsSnapshot.exceptions : [];
  if (rp) return { cls: "is-err", label: rp.source === "cloud" ? "后台掉登录" : rp.kind === "auth_expired" ? "抖店掉登录" : "待人工验证", title: rp.reason || (rp.source === "cloud" ? "运营后台登录已过期，请重新登录" : "抖店触发验证，点开查看并恢复") };
  if (!reconOk || hs === "red" || sc?.status === "red" || exc.length > 0) {
    return { cls: "is-err", label: !reconOk ? "账本有差" : sc?.status === "red" ? "体检异常" : exc.length ? `拦截 ${exc.length}` : "云端异常", title: "存在需要查看的运行异常，点开总览处理" };
  }
  if (!STATE.wsOnline) return { cls: "is-offline", label: "助手离线", title: "本机电脑助手未连接，点开查看状态或一键重启" };
  if (hs === "yellow" || dlq > 0 || sc?.status === "yellow") return { cls: "is-offline", label: dlq > 0 ? `预警(${dlq})` : "有预警", title: "运行存在提醒项，点开查看详情" };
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
  if (banner && isAdminAuthed() && STATE.tab === "inbox") { const snap = captureActiveFocus(banner); banner.outerHTML = renderAutopilotBanner(); restoreActiveFocus(snap); }
}

const ICO_LOCK = '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
const ICO_CHEV = '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>';
const ICO_ALERT = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
const ICO_SHIELD = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/></svg>';
const ICO_CHECK = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><path d="M20 6 9 17l-5-5"/></svg>';

function renderEnvCapsuleAndPopover(dual, hasProd, hasStaging) {
  const dbMode = dual.webMode;
  const prodTitle = hasProd
    ? "线上正式库（生产环境，允许全部真实抖店写操作）"
    : "正式云环境尚未配置（在 .env.prod.local 填入 WXTZ_PROD_API_URL 后启用）";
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
  } else if (dual.kind === "local_drill") {
    capCls = "st-local";
    capLabel = "本机测试 · 抖店禁写";
  } else if (dual.kind === "staging_drill") {
    capCls = "st-brand";
    capLabel = "线上测试 · 云端预发";
  }
  const showLock = !STATE.envSwitching && dual.prodLocked && (dual.kind === "prod_synced" || dual.kind === "split_web_local_ws_prod");
  const webMeta = DB_MODE_META[dbMode] || DB_MODE_META.local;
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
    wsBadgeCls = "b-ok"; wsBadgeTxt = "正式在线";
  } else if (dual.wsStage === "local") {
    wsBadgeCls = "b-warn"; wsBadgeTxt = "本机演练";
  } else if (dual.wsStage === "staging") {
    wsBadgeCls = "b-brand"; wsBadgeTxt = "线上测试";
  } else {
    wsBadgeCls = "b-ok"; wsBadgeTxt = "在线";
  }
  const lockRow = STATE.wsOnline
    ? `<div class="env-lock-row">
        <div class="min0">
          <div class="fs-xs" style="font-weight:700;color:var(--ink)">生产防劫持锁</div>
          <div class="q-sub" style="font-size:11px">锁定后，本地测试页不再静默改写助手网关</div>
        </div>
        ${swBtn(dual.prodLocked, 'id="swProdEndpointLock" data-ws-bool="prodEndpointLocked" aria-label="生产防劫持锁"')}
      </div>`
    : "";
  const switchGroupHtml = isLoopbackOriginPage()
    ? `<div class="env-switch env-switch-full" id="envSwitchGroup" role="group" aria-label="切换数据库环境">
        <button class="env-btn is-local${dbMode === "local" ? " active" : ""}" data-switch-db="local" aria-pressed="${dbMode === "local"}" type="button" title="本机测试库（演练环境，严禁向真实抖店写操作）">本机测试</button>
        <button class="env-btn is-staging${dbMode === "staging" ? " active" : ""}" data-switch-db="staging" aria-pressed="${dbMode === "staging"}" type="button"${hasStaging ? "" : " hidden disabled"} title="线上测试库（云端预发，仅白名单测试款可写真实抖店）">线上测试</button>
        <button class="env-btn is-prod${dbMode === "prod" ? " active" : ""}" data-switch-db="prod" aria-pressed="${dbMode === "prod"}" type="button"${hasProd ? "" : " disabled"} title="${esc(prodTitle)}">线上正式</button>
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
  const gearActive = (key) => (!STATE.wsOnline || wsAutoOn) && curMode === key;
  const modeSwitchHtml = `<div class="col g4">
      <div class="kv-line"><span class="q-sub" style="font-size:11px;font-weight:600">自动发件档位</span><span class="q-sub" style="font-size:11px">${modeHint}</span></div>
      <div class="env-switch env-switch-full" id="envAutopilotModeGroup" role="group" aria-label="切换自动发件档位">
        <button class="env-btn is-local${pauseActive ? " active" : ""}" data-mode="pause" aria-pressed="${pauseActive}" type="button"${canClickGear ? "" : " disabled"} title="暂停定时抓单、库存巡航与自动发件">暂停</button>
        <button class="env-btn${gearActive("assist") ? " active" : ""}" data-mode="assist" aria-pressed="${gearActive("assist")}" type="button"${canClickGear ? "" : " disabled"} title="助手只帮你在抖店填好地址选好快递，不点提交">只填单</button>
        <button class="env-btn${gearActive("confirm") ? " active" : ""}" data-mode="confirm" aria-pressed="${gearActive("confirm")}" type="button"${canClickGear ? "" : " disabled"} title="自动抓单拦退单，到点弹卡片等你点一次确认再发件">确认后发</button>
        <button class="env-btn is-prod${gearActive("full") ? " active" : ""}" data-mode="full" aria-pressed="${gearActive("full")}" type="button"${canClickGear ? "" : " disabled"} title="抓单、拦退单、到点检查无误后全自动下单发件">全自动</button>
      </div>
    </div>`;
  const showOneClickCta = hasProd && (dual.kind !== "prod_synced" || !STATE.wsOnline);
  const oneClickCta = showOneClickCta
    ? `<button class="btn ${dual.kind === "split_ws_on_local" ? "btn-danger" : "btn-ok"} btn-sm w100 tap-btn" data-one-click-prod type="button"${STATE.envSwitching ? " disabled" : ""}>${STATE.envSwitching ? "正在切回正式云端…" : "一键切回正式云端"}</button>`
    : "";
  const pairRow = !isLoopbackOriginPage() && !STATE.wsOnline
    ? `<div class="env-pair-box">
        <div class="q-sub" style="font-size:11px">线上 HTTPS 绑定本机电脑助手（:3881）</div>
        <div class="env-pair-row">
          <input id="inpPairWsToken" class="grouped-input" type="password" value="${esc(STATE.workstationToken || "")}" placeholder="粘贴本机 wxtz_ws_token" aria-label="本机电脑助手访问令牌" />
          <button class="btn btn-primary btn-xs shrink0 tap-btn" id="btnSavePairWsToken" data-save-pair-ws-token type="button">配对</button>
        </div>
      </div>`
    : "";
  return `<div class="env-capsule-wrap" id="envCapsuleWrap">
    <button class="env-capsule tap-btn ${capCls}" id="btnEnvCapsule" data-toggle-env-popover aria-expanded="${STATE.envPopoverOpen}" aria-haspopup="dialog" aria-controls="envCapsulePopover" type="button" title="点击查看或切换双端环境状态">
      <span class="env-pulse-dot" aria-hidden="true"></span>
      <span class="env-capsule-lbl">${esc(capLabel)}</span>
      ${showLock ? ICO_LOCK : ""}
      ${ICO_CHEV}
    </button>
    <div class="env-popover glass-popover" id="envCapsulePopover" role="dialog" aria-label="双端环境连接状态"${STATE.envPopoverOpen ? "" : " hidden"}>
      <div class="kv-line">
        <strong class="fs-xs">双端环境连接状态</strong>
        ${badge(isLoopbackOriginPage() ? "b-muted" : "b-brand", isLoopbackOriginPage() ? "本机入口" : "线上 HTTPS")}
      </div>
      <div class="env-dual-box">
        <div class="env-dual-row">
          <span class="env-dual-k">网页总控台</span>
          <div class="env-dual-v">
            ${badge(webMeta.badgeCls, esc(webMeta.shortLabel))}
            <span class="mono-code">${esc(webShort)}</span>
          </div>
        </div>
        <div class="env-dual-row">
          <span class="env-dual-k">本机电脑助手 (:3881)</span>
          <div class="env-dual-v">
            <div class="fx g4" style="justify-content:flex-end">
              ${badge(wsBadgeCls, esc(wsBadgeTxt))}
              ${dual.hasProdRefresh ? badge("b-ok", "30 天免密") : ""}
            </div>
            <span class="mono-code">${esc(dual.wsOnline ? (dual.wsEndpointShort || "未配置") : "未连接")}</span>
          </div>
        </div>
      </div>
      ${lockRow}
      ${switchGroupHtml}
      ${modeSwitchHtml}
      ${oneClickCta}
      ${pairRow}
    </div>
  </div>`;
}

function renderEnvRescueBanner(dual, hasProd) {
  if (STATE.envSwitching) {
    return `<div id="envRescueBanner" class="env-rescue-banner is-brand" role="status" aria-live="polite">
      <div class="env-rescue-inner">
        <div class="env-rescue-left">${ICO_SHIELD}<div class="env-rescue-text"><strong class="env-rescue-title">正在一键切回正式云端：${esc(STATE.envSwitchStepText || "正在校验凭证并执行自检…")}</strong></div></div>
      </div>
    </div>`;
  }
  if (dual.kind === "split_ws_on_local") {
    const portLabel = esc(dual.wsEndpointShort || dual.wsEndpointUrl || "测试端口");
    const staleNote = dual.heartbeatAgeMin > 0 ? `，云端心跳已失联 ${dual.heartbeatAgeMin} 分钟` : "";
    const subNote = dual.hasProdRefresh
      ? "检测到本机持有 30 天正式凭证，点击右侧将自动切回正式云端、开启生产防劫持锁、清扫测试残留并自检。"
      : "点击右侧将切回正式云端、开启生产防劫持锁并执行 L1–L3 轻量自检。";
    return `<div id="envRescueBanner" class="env-rescue-banner is-err" role="alert">
      <div class="env-rescue-inner">
        <div class="env-rescue-left">${ICO_ALERT}<div class="env-rescue-text"><strong class="env-rescue-title">双端脑裂异常：本机电脑助手当前卡在 ${portLabel}${staleNote}</strong><span class="env-rescue-sub">${subNote}</span></div></div>
        <div class="fx g6 shrink0"><button class="btn btn-danger btn-xs tap-btn" id="btnOneClickSwitchProd" data-one-click-prod type="button"${hasProd ? "" : " disabled"}>一键切回正式云端</button></div>
      </div>
    </div>`;
  }
  if (dual.kind === "prod_heartbeat_stale") {
    return `<div id="envRescueBanner" class="env-rescue-banner is-warn" role="alert">
      <div class="env-rescue-inner">
        <div class="env-rescue-left">${ICO_ALERT}<div class="env-rescue-text"><strong class="env-rescue-title">正式云端检测到电脑助手已失联 ${dual.heartbeatAgeMin} 分钟</strong><span class="env-rescue-sub">助手可能未启动、掉在测试端口或尚未完成本机配对，请点右侧面板检查连接。</span></div></div>
        <div class="fx g6 shrink0"><button class="btn btn-warn btn-xs tap-btn" data-toggle-env-popover type="button">打开环境面板连接助手</button></div>
      </div>
    </div>`;
  }
  if (dual.kind === "local_drill") {
    return `<div id="envRescueBanner" class="env-rescue-banner is-warn">
      <div class="env-rescue-inner">
        <div class="env-rescue-left">${ICO_SHIELD}<div class="env-rescue-text"><strong class="env-rescue-title">当前为本机测试演练 · 真实抖店巡航与写操作已自动暂停隔离（正式 30 天免密凭证独立保留）</strong></div></div>
        ${hasProd ? `<div class="fx g6 shrink0"><button class="btn btn-ok btn-xs tap-btn" id="btnOneClickSwitchProd" data-one-click-prod type="button">一键切回正式云端</button></div>` : ""}
      </div>
    </div>`;
  }
  if (dual.kind === "split_web_local_ws_prod") {
    return `<div id="envRescueBanner" class="env-rescue-banner is-brand">
      <div class="env-rescue-inner">
        <div class="env-rescue-left">${ICO_SHIELD}<div class="env-rescue-text"><strong class="env-rescue-title">当前网页查看本机测试库 · 本机电脑助手仍安全锁定在线上正式云端</strong></div></div>
        <div class="fx g6 shrink0">
          ${hasProd ? `<button class="btn btn-ok btn-xs tap-btn" id="btnOneClickSwitchProd" data-one-click-prod type="button">网页切回线上正式</button>` : ""}
          <button class="btn btn-ghost btn-xs tap-btn" data-switch-db="local" type="button">助手也切来本机演练</button>
        </div>
      </div>
    </div>`;
  }
  if (STATE.envRecoveredBannerText) {
    return `<div id="envRescueBanner" class="env-rescue-banner is-ok" role="status">
      <div class="env-rescue-inner">
        <div class="env-rescue-left">${ICO_CHECK}<div class="env-rescue-text"><strong class="env-rescue-title">${esc(STATE.envRecoveredBannerText)}</strong></div></div>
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
  const tabs = {
    inbox: renderInboxView, product: renderProductStudioView, media: renderProductStudioView, csv: renderCsvView,
    cs: () => `<div class="page-wrap" style="max-width:1160px"><div class="fx-b"><h1 class="type-title">客服与售后</h1>${btn("btn-ghost btn-sm tap-btn", "← 返回待处理", 'data-tab="inbox"')}</div>${renderCsView()}</div>`,
    people: () => renderSettingsHub("weaver"), funnel_cfg: () => renderSettingsHub("weaver"),
    finance: () => renderSettingsHub("money"), analytics: () => renderSettingsHub("more"),
  };
  const tabHtml = (tabs[STATE.tab] || renderSettingsHub)();
  const primaryTabs = NAV_TABS.filter((x) => x.primary), activeParent = getParentNavKey(STATE.tab), dbMode = getActiveDbMode();
  const hasProd = Boolean(STATE.prodApiUrl);
  const hasStaging = hasDistinctStagingEndpoint();
  const dual = computeDualEnvState();
  const envHtml = renderEnvCapsuleAndPopover(dual, hasProd, hasStaging);
  const rescueBannerHtml = renderEnvRescueBanner(dual, hasProd);
  const navBtns = primaryTabs.map((item) => {
    const act = activeParent === item.key, pill = item.key === "inbox" && openCnt > 0 ? `<span class="nav-count-pill tabular">${openCnt}</span>` : "";
    return `<button class="seg-nav-btn tap-btn${act ? " active" : ""}" data-tab="${item.key}" aria-current="${act ? "page" : "false"}" type="button"><span>${esc(item.lbl)}</span>${pill}</button>`;
  }).join("");
  root.innerHTML = `<header class="glass-topbar app-topbar env-is-${esc(dbMode)}${dual.kind === "split_ws_on_local" ? " env-is-split" : ""} tabular" id="topChromeHeader">
    <div class="glass-topbar-inner">
      <div class="topbar-brand-group"><span class="topbar-brand-title">无限天真</span><span class="topbar-version-tag tabular" id="appVersionBadge" title="前端版本 v${esc(APP_VERSION)} · 构建日期 ${esc(APP_BUILD_DATE)} · 当前：${dbMode === "local" ? "开发版" : "正式版"}">v${esc(APP_VERSION)}</span>${envHtml}</div>
      <nav class="seg-nav desktop-nav-seg" aria-label="主导航">${navBtns}</nav>
      <div class="topbar-actions-group">
        <button class="topbar-chip tap-btn" id="btnOpenSpotlight" type="button" aria-label="搜索单号、织女或设置" title="搜订单号、快递号、织女或设置 (⌘K)">
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.6-3.6"/></svg>
          <span class="hide-sm">搜索</span><kbd class="hide-sm">⌘K</kbd></button>
        <button class="topbar-status-btn tap-btn${st.cls ? ` ${st.cls}` : ""}" id="btnHelperStatus" type="button" aria-label="查看系统状态：${esc(short)}" title="${esc(st.title)}">
          <span class="helper-dot" aria-hidden="true"></span><span class="hide-sm">${esc(short)}</span></button>
        <button class="topbar-chip tap-btn" id="btnOpenAuth" type="button" title="管理员账号与退出">${isAdminAuthed() ? "账号" : "登录"}</button>
      </div>
    </div>
    <nav class="mobile-nav-row" aria-label="移动端主导航"><div class="seg-nav">${navBtns}</div></nav>
  </header>${rescueBannerHtml}<div class="main-shell"><div class="workspace-pane">${tabHtml}</div></div>`;
  if (typeof window !== "undefined" && window.scrollY > 4) byId("topChromeHeader")?.classList.add("is-scrolled");
  restoreActiveFocus(focusSnap);
}

export function renderCoolingModalBody() {
  const cfg = getSettingsDefaults().doudian, list = STATE.overview?.coolingOrders || [];
  byId("coolTitle").textContent = `新单冷静期队列（预售 ${cfg.presaleCoolMin} 分 / 现货 ${cfg.spotCoolMin} 分 · 共 ${list.length} 笔）`;
  byId("coolingList").innerHTML = list.length ? list.map((o) => ri(
    `<div><strong>${esc(o.externalOrderIds?.[0] || o.packageId)} · ${esc(o.skuSummary)}</strong>
      <div class="q-sub">渠道 ${esc(o.channel)} · ${o.remainMin > 0 ? `预计剩余 ${o.remainMin} 分钟自动派单` : "冷静期已满，等待下一轮派单"}</div></div>`,
    fx6(`${badge(o.remainMin > 0 ? "b-brand" : "b-ok", o.remainMin > 0 ? "冷静观察中" : "待下轮派单")}${btn("btn-primary btn-xs tap-btn", "立即放行派单", `data-release-cooling="${esc(o.packageId)}"`)}${btn("btn-warn btn-xs tap-btn", "暂挂防自动发件", `data-hold-pkg="${esc(o.packageId)}"`)}`), "",
  )).join("") : `<div class="q-sub">当前无处于冷静期等待中的订单包裹。</div>`;
}

export function renderAuthModalBody() {
  const el = byId("authModalBody"), cfg = getSettingsDefaults(), dbMode = getActiveDbMode();
  const modeMeta = DB_MODE_META[dbMode] || DB_MODE_META.local;
  const envBadge = badge(modeMeta.badgeCls, modeMeta.label);
  const showPersist30d = dbMode !== "local" || STATE.pendingProdSwitchAfterLogin;
  const errHtml = STATE.authInlineError
    ? `<div id="authInlineError" class="field-error" role="alert">${esc(STATE.authInlineError)}</div>`
    : "";
  const persistHtml = showPersist30d
    ? `<label class="inline-chk fs-xs"><input type="checkbox" id="chkAuthPersist30d" ${STATE.authIssue30dDevice !== false ? "checked" : ""} /><span>同时签发 30 天免密设备凭证并写入本机电脑助手</span></label>`
    : "";
  const submitLabel = STATE.pendingProdSwitchAfterLogin ? "验证口令并切回正式云端" : "验证口令并登录";
  el.innerHTML = isAdminAuthed()
    ? `${subBox(`${kv("当前数据库", envBadge)}${kv("当前登录账号", `<strong>${esc(STATE.adminUser)}</strong>`)}
        ${kv("后台网关地址", `<span class="mono-code">${esc(STATE.endpointUrl)}</span>`)}
        ${kv("当前抖店驱动通道", badge("b-brand", cfg.doudian.driver === "ego_cdp" ? "个体店浏览器 (ego_cdp)" : "有限公司官方 API (doudian_openapi)"))}
        ${kv("有效授权设备", `<strong>${cfg.devices.filter((d) => d.active).length} 台</strong>`)}`)}
      <div class="fx-e">${btn("btn-soft btn-sm", "去管理设备配对", 'id="btnAuthGoSettings"')}${btn("btn-danger btn-sm", "退出登录 / 锁屏", 'id="btnAdminLogout"')}</div>`
    : `<div class="kv-line"><span class="q-sub">目标数据库</span>${envBadge}</div>
      ${dlgFld("inpAuthPasscode", "运营口令（Passcode）", `<input id="inpAuthPasscode" type="password" placeholder="输入运营口令（至少 8 位）" autocomplete="current-password"${STATE.authInlineError ? ' class="has-err" aria-invalid="true"' : ""} />${errHtml}`)}
      ${persistHtml}
      <details><summary class="q-sub" style="cursor:pointer;user-select:none">高级：查看或修改后台网关地址</summary>
        <div style="margin-top:6px">${dlgFld("inpAuthEndpoint", "CloudBase / 本地 HTTP 网关地址", `<input id="inpAuthEndpoint" value="${esc(STATE.endpointUrl || `${location.origin}/wxtz-api`)}" />`)}</div></details>
      <div class="fx-e">${btn("btn-primary btn-sm", submitLabel, 'id="btnAdminLoginSubmit"')}</div>`;
}

export function renderSafeStockModalBody() {
  const s = STATE.safeStock, tax = getTaxMetrics(), entries = s.plan ? Object.entries(s.plan) : [];
  const rem = Math.max(0, tax.brakeYuan - tax.salesYuan), fmt = (n, d = 0) => n.toLocaleString("zh-CN", { minimumFractionDigits: d, maximumFractionDigits: d });
  const wsDis = !STATE.wsOnline ? ' disabled title="需先连接本机电脑助手"' : "";
  const planHtml = entries.length ? `<div class="section-split">${entries.map(([sku, v]) =>
    subBox(`<div class="kv-line"><strong>${esc(sku)}</strong>${badge("b-brand", `推荐可售 ${v.totalSafeQty} 件`)}</div><div class="q-sub">现货余货 ${v.readyStock} + 排产净产能 ${v.craftCapacity}</div>`),
  ).join("")}</div>` : `<div class="q-sub">点击「重新实时演算可售库存」读取实时产能与余货上限。</div>`;
  byId("safeStockBody").innerHTML = `<div class="form-grid-2">
      ${dlgFld("inpSsHorizon", "制作窗口天数 H（天）", `<input id="inpSsHorizon" type="number" min="1" max="30" value="${s.horizonDays}" />`)}
      ${dlgFld("inpSsWeight", `主款 sasa 工时占比（%，papa 自动 ${100 - s.sasaWeightPct}%）`, `<input id="inpSsWeight" type="number" min="0" max="100" step="5" value="${s.sasaWeightPct}" />`)}
    </div><div class="fx">${btn("btn-soft btn-xs", "重新实时演算可售库存", 'id="btnSsCalc"')}${btn("btn-ghost btn-xs", "下载官方 .xlsx 库存表", `id="btnSsXlsx"${wsDis}`)}</div>${planHtml}
    <div class="${tax.salesYuan >= tax.warnYuan ? "guard-note" : "transparent-box"}">本月已卖 ¥${fmt(tax.salesYuan, 2)} · 提醒线 ¥${fmt(tax.warnYuan)} · 刹车线 ¥${fmt(tax.brakeYuan)}（距刹车还剩 ¥${fmt(rem)}）</div>
    <div class="modal-foot">${btn("btn-ghost btn-sm", "关闭", 'id="btnSsCancel"')}${btn("btn-primary btn-sm", "通过本机助手同步库存到抖店", `id="btnSsPush"${wsDis}`)}</div>`;
}

export function renderOfflineShipModalBody() {
  const w = getDispatchGroups().find((x) => x.weaverId === STATE.offlineShipWeaverId);
  if (!w) return;
  const row = (lbl, val, copyLbl, brk = false) =>
    `<div class="kv-line"><span class="q-sub">${lbl}</span>${btn("btn-soft btn-compact", "一键复制", `data-copy-txt="${esc(val)}" data-copy-lbl="${copyLbl}"`)}</div>`
    + `<div class="mono-code${brk ? " break" : ""}">${esc(val || "无")}</div>`;
  byId("offlineShipBody").innerHTML = `${subBox(`<div class="kv-line"><strong>${esc(w.weaverNo)}（${w.pkgs} 包）</strong>${badge(w.mixRiskCls, esc(w.mixRisk))}</div>
    ${row("1. 逗号分隔订单号串", w.orderNos.join(","), "逗号订单号串", true)}${row("2. 织女短码", w.weaverNo, "织女短码")}${row("3. 抖店动态发件别名", w.senderAlias, "动态发件别名")}`)}
    <div class="fx-e">${btn("btn-ghost btn-sm", "关闭", 'id="btnOffShipCancel"')}</div>`;
}

export function renderSettlementModalBody() {
  const all = [...(STATE.overview?.openSettlementBatches || []), ...(STATE.overview?.settledBatches || [])];
  const b = all.find((x) => (x._id || x.batchId) === STATE.activeSettleBatchId) || all[0];
  if (!b) return;
  const bid = b._id || b.batchId || "", items = Array.isArray(b.items) ? b.items : [], totalFen = Number(b.totalAmountFen || 0);
  const failed = items.filter((it) => STATE.settleFailedMap.has(it.weaverId));
  const okFen = Math.max(0, totalFen - failed.reduce((s, it) => s + Number(it.amountFen || 0), 0));
  const isOpen = b.status === "exported" || b.status === "confirming", dis = !isOpen ? "disabled" : "";
  const stBadge = badge(b.status === "paid" || b.status === "settled" ? "b-ok" : b.status === "voided" ? "b-muted" : "b-warn", esc(b.status));
  byId("settlementBody").innerHTML = `${subBox(`<div class="kv-line"><strong>批次 ${esc(bid)}</strong>${stBadge}</div>
      <div class="kv-line"><span>原始批次总额：¥${fenToYuan(totalFen)}（${b.payeeCount || items.length} 人）</span><strong>本次核销落账：¥${fenToYuan(okFen)}（剔除退票 ${failed.length} 人）</strong></div>`)}
    ${items.length ? `<div class="sec-lbl"><span>勾选网银退票失败织女（failedWeaverIds，自动退回待结余额）</span></div><div class="col g6">${items.map((it) => {
      const f = STATE.settleFailedMap.has(it.weaverId);
      return ri(`<label class="fx" style="cursor:pointer"><input type="checkbox" data-settle-fail="${esc(it.weaverId)}" ${f ? "checked" : ""} ${dis} />
        <div><strong>${esc(it.weaverNo || it.weaverId)} · ${esc(it.realName || "")}</strong><div class="q-sub">应发 ¥${fenToYuan(it.amountFen || 0)}</div></div></label>`, badge(f ? "b-err" : "b-ok", f ? "退票剔除" : "正常汇出"));
    }).join("")}</div>` : `<div class="q-sub">点击下方按钮确认整批 ¥${fenToYuan(totalFen)} 已完成对公网银汇出并写入复式账本。</div>`}
    <div class="fx-b bt">${btn("btn-err btn-sm", "作废整批（voidSettlementBatch）", `id="btnSettleVoid" ${dis}`)}
      <div class="fx">${btn("btn-ghost btn-sm", "取消", 'id="btnSettleCancel"')}${btn("btn-primary btn-sm", `确认核销 ¥${fenToYuan(okFen)} 并写复式账本`, `id="btnSettleConfirm" ${dis}`)}</div></div>`;
}

export function renderReviewerModalBody() {
  const rev = (STATE.reviewers || []).find((r) => r._id === STATE.editingReviewerId);
  byId("revModalTitle").textContent = rev ? `编辑专职审核员 · ${rev.displayName}` : "新增专职审核员账号";
  byId("reviewerModalBody").innerHTML = `${dlgFld("inpRevName", "审核员姓名", `<input id="inpRevName" value="${esc(rev ? rev.displayName : "")}" placeholder="例如：周岚" />`)}
    ${dlgFld("inpRevAcc", "织女端隐藏入口登录账号", `<input id="inpRevAcc" value="${esc(rev ? rev.username : "")}" ${rev ? "readonly" : ""} placeholder="例如：reviewer_zhou" />`)}
    ${dlgFld("inpRevPwd", rev ? "重置登录口令（留空不修改）" : "初始登录口令", `<input id="inpRevPwd" type="password" placeholder="${rev ? "留空不修改" : "设置至少 6 位口令"}" />`)}
    ${dlgFld("selRevBound", "防自审绑定织女（boundUserId，禁止审核该织女成品）",
      `<select id="selRevBound"><option value="">无关联织女（外部专职审核员）</option>${optList((STATE.weavers || []).map((w) => [w.userId, `${w.weaverNo} · ${w.name}（${w.region}）`]), rev?.boundUserId)}</select>`)}
    <div class="fx-e" style="padding-top:6px">${btnSet([["btn-ghost", "取消", 'id="btnRevCancel"'], ["btn-primary", "保存审核员配置", 'id="btnRevSave"']], "btn-sm")}</div>`;
}

export function renderVideoPickerModalBody() {
  const t = STATE.vidPickTarget, part = t && STATE.prod.parts[t.partIdx], rd = part?.rounds?.[t.roundIdx];
  if (!rd) return;
  byId("vidPickTitle").textContent = `为 ${part.name} · ${rd.r} 挂载针法短视频`;
  byId("videoPickerBody").innerHTML = `<div class="q-sub">挂载后织女端歌词式图解仅在这一圈亮起短视频图标，播放时不抢听书音频焦点。</div>
    ${STITCH_VIDEOS.map((v) => ri(`<div><strong>${esc(v.title)}</strong><div class="q-sub">${esc(v.id)}</div></div>`,
      btn(`${rd.videoId === v.id ? "btn-primary" : "btn-soft"} btn-xs`, rd.videoId === v.id ? "当前已挂 ✓" : "选择挂载", `data-pick-vid="${esc(v.id)}"`))).join("")}
    <div class="fx-b" style="padding-top:6px">${btnSet([["btn-ghost", "清除本圈短视频", 'data-pick-vid=""'], ["btn-ghost", "关闭", 'id="btnVidPickDone"']])}</div>`;
}

export function renderLightboxContent() {
  const lb = byId("lbBody"), ok = byId("btnLbApprove"), ref = byId("btnLbToggleRef");
  const task = [...STATE.tasks, ...STATE.resolvedToday].find((t) => t.id === STATE.lbTaskId);
  if (!task?.photos) return;
  const ph = task.photos[STATE.lbPhotoIdx] || task.photos[0];
  byId("lbTitle").textContent = `实拍放大 · ${ph.label}（${STATE.lbPhotoIdx + 1} / ${task.photos.length}）`;
  ref.textContent = STATE.lbCompareRef ? "隐藏标准参考图" : "并排对照标准参考图";
  ref.className = `btn ${STATE.lbCompareRef ? "btn-primary" : "btn-soft"} btn-xs`;
  byId("lbChecklist").textContent = "必检：尺寸比例 · 五官对称 · 填充饱满无露棉 · 收口无线头";
  lb.className = `lightbox-grid${STATE.lbCompareRef ? " split" : ""}`;
  lb.innerHTML = `<div class="lightbox-img">${badge("b-brand", `织女实拍 · ${esc(ph.label)}`)}${ph.url ? `<img src="${esc(ph.url)}" alt="${esc(ph.label)}" />` : `<strong class="fs-md">${esc(ph.cap)}</strong>`}</div>
    ${STATE.lbCompareRef ? `<div class="lightbox-img ref">${badge("b-ok", esc(ph.refTitle))}<strong class="fs-md">${esc(ph.refCap)}</strong><span class="fs-xs c-ok">来源：产品图解台 SKU 质检标准基准</span></div>` : ""}`;
  const locked = task.done || (task.id === STATE.selectedId && Boolean(task.rejectChips) && STATE.rejectChips.size > 0);
  ok.disabled = locked;
  ok.textContent = task.done ? "本单已处理" : locked ? `已选 ${STATE.rejectChips.size} 项瑕疵（无法放行）` : task.primaryLabel;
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
  const card = (lbl, bCls, bTxt, desc) =>
    `<div class="status-summary-card"><div class="kv-line"><span class="q-sub">${lbl}</span>${badge(bCls, bTxt)}</div><div class="c-mid" style="font-size:11px">${desc}</div></div>`;
  const curDbMode = getActiveDbMode(), curDbLabel = (DB_MODE_META[curDbMode] || DB_MODE_META.local).label;
  const strip = `<div class="status-summary-grid">
      ${card("本机电脑助手", STATE.wsOnline ? "b-ok" : "b-warn", STATE.wsOnline ? "已连接" : "未连接", STATE.wsOnline ? (frontierOn ? "实时消息推送在线" : "工作站就绪待机") : "可点下方按钮重启或重连")}
      ${card("云端与异常队列", hs === "red" ? "b-err" : dlq > 0 || hs === "yellow" ? "b-warn" : "b-ok", hs === "red" ? "异常" : dlq > 0 ? `待查 ${dlq}` : "正常", `当前连：${esc(curDbLabel)}`)}
      ${card("资金账本对账", reconOk ? "b-ok" : "b-err", reconOk ? "0 差异" : "有差异", reconOk ? "复式账本核对平衡" : "请去财务复盘核查明细")}
    </div><div class="fx g6">
      ${STATE.wsOnline && curDbMode !== "local" && !STATE.wsSnapshot?.config?.hasDeviceRefreshToken ? btn("btn-primary btn-xs", "授权本机 30 天无人值守", 'id="btnGrantWorkstation30d"') : ""}
      ${isLoopbackOriginPage() ? btn("btn-soft btn-xs", "重启本机助手", 'id="btnRestartLocalDaemon"') : ""}
      ${!STATE.wsOnline ? btn("btn-ghost btn-xs", "重新连接助手", 'id="btnModalReconnectWs"') : ""}
      <a class="btn btn-ghost btn-xs" href="https://fxg.jinritemai.com/ffa/morder/logistics/online-post" target="_blank" rel="noopener noreferrer">打开抖店后台 ↗</a>
      ${btn("btn-ghost btn-xs", "查看云端健康与异常记录", "data-jump-health")}
    </div>`;
  if (!sc) {
    el.innerHTML = `${strip}${subBox(`<strong>${busy ? "正在执行全链路体检…" : "尚未生成寄件体检报告"}</strong>
      <div class="q-sub">${busy ? "依次核对云端连接、抖店登录与滑块、地址簿余量及待发订单状态。" : STATE.wsOnline ? "点击右上角「立即全量体检」即可完整检查所有发件环节。" : "请先点「重启本机助手」或「重新连接助手」后再体检。"}</div>
      ${!busy && STATE.selfCheckError ? `<div class="field-error">${esc(STATE.selfCheckError)}</div>` : ""}`)}`;
    return;
  }
  const ST = { pass: ["通过", "b-ok"], healed: ["已自动修复", "b-brand"], warn: ["预警", "b-warn"], fail: ["异常", "b-err"], skipped: ["已跳过", "b-muted"] };
  const LAYERS = { L1: "1. 本地与云端连接状态", L2: "2. 抖店登录态与防风控状态", L3: "3. 抖店地址余量、待发匹配与退单核对", L4: "4. 在线寄件页面与真单填单演练" };
  const grouped = Object.entries(LAYERS).map(([ly, title]) => {
    const list = (sc.items || []).filter((it) => it.layer === ly);
    return list.length ? subBox(`<strong class="fs-xs c-mid">${title}</strong>${list.map((it) => {
      const [sl, scCls] = ST[it.status] || ST.pass;
      return `<div class="row-item sm" style="align-items:flex-start"><div class="f1 min0">
        ${fx6(`<strong>${esc(it.label)}</strong>${badge(scCls, sl)}<span class="q-sub">${Number(it.durationMs || 0)} ms</span>`)}
        <div class="fs-xs" style="margin-top:3px">${esc(it.summary || "")}</div>
        ${it.detail ? `<div class="q-sub break" style="margin-top:2px">${esc(it.detail)}</div>` : ""}
        ${it.hint ? `<div class="c-brand" style="font-size:11px;margin-top:3px">建议：${esc(it.hint)}</div>` : ""}</div></div>`;
    }).join("")}`, ' style="gap:6px"') : "";
  }).join("");
  const dr = sc.dryRunReadback, estF = dr && dr.estimatedFreightFen !== null ? `¥${fenToYuan(dr.estimatedFreightFen)}` : "未读到";
  const drBadge = dr && badge(dr.allGatesGreen && !dr.submitted ? "b-ok" : "b-err", dr.submitted ? "异常：误提交" : dr.allGatesGreen ? "5 锁全绿 · 未提交" : "5 锁未过 · 未提交");
  const drHtml = dr ? subBox(`<div class="kv-line"><strong>真单「填单不提交」回读证据（单号 ${esc(dr.orderId)}）</strong>${drBadge}</div>
    <div class="q-sub">织女 ${esc(dr.weaverNo)} · 命中发件址：${esc(dr.selectedAddressText || "未命中")}</div>
    <div class="q-sub">快递：${esc(dr.selectedCarrierText || "未选中")} · 试算运费：${estF}（上限 ¥${fenToYuan(dr.maxFreightFen)}）· 页面已重置：${dr.resetDone ? "是" : "否"}</div>
    ${dr.blockingReasons?.length ? `<div class="field-error">${esc(dr.blockingReasons.join("；"))}</div>` : ""}`) : "";
  const scBadge = badge(sc.status === "green" ? "b-ok" : sc.status === "yellow" ? "b-warn" : "b-err", sc.status === "green" ? "绿灯可发" : sc.status === "yellow" ? "黄灯提醒（不阻断）" : "红灯异常（建议先处理）");
  el.innerHTML = `${strip}${subBox(`<div class="kv-line"><strong>${sc.mode === "full" ? "全量体检结果" : "开屏快速体检结果"}${sc.fromCache ? "（5 分钟内缓存）" : ""}</strong>${scBadge}</div>
    <div class="q-sub">${esc(sc.summaryText)} · 耗时 ${Number(sc.durationMs || 0)} ms · 体检于 ${esc(formatCstDateTime(sc.checkedAt))}${busy ? " · 正在重新体检…" : ""}</div>`)}${drHtml}${grouped}`;
}

export function renderYarnModalBody() {
  const el = byId("yarnModalBody");
  if (!el) return;
  el.innerHTML = `<div class="yarn-grid-modal">${getYarnLib().map((y) =>
    `<button class="btn ${y.active ? "btn-ghost" : "btn-danger"} btn-sm tap-btn" style="justify-content:space-between;padding:8px 10px" data-toggle-yarn-stock="${esc(y.code)}" type="button">
      <span class="fx min0" style="display:inline-flex"><span class="yarn-swatch" style="background:${y.hex}" aria-hidden="true"></span><span class="trunc">${esc(y.name)}</span></span>
      ${badge(y.active ? "b-ok" : "b-err", y.active ? "有货" : "断色")}</button>`,
  ).join("")}</div>`;
}

export function renderPhonePreviewModalBody() {
  const el = byId("phonePreviewBody"), tb = byId("btnPrevRoleToggle");
  if (tb) tb.textContent = STATE.previewRole === "weaver" ? "切买家视角" : "切织女视角";
  if (el) el.innerHTML = `<div class="phone-frame">${renderPhonePreviewHtml()}</div>`;
}

export function renderWeaverDrawerBody() {
  const titleEl = byId("weaverDrawerTitle"), bodyEl = byId("weaverDrawerBody");
  if (!bodyEl) return;
  const w = (STATE.weavers || []).find((x) => x.userId === STATE.activeDrawerWeaverId);
  if (!w) { bodyEl.innerHTML = `<div class="q-sub">未找到织女信息</div>`; return; }
  if (titleEl) titleEl.textContent = `${w.name || w.weaverNo} · ${w.weaverNo}`;
  const hasPapa = (w.certifiedStyles || []).includes("TZ-PAPA-01"), uid = esc(w.userId);
  const rows = [
    ["所在地区", `<strong>${esc(w.region || "-")}</strong>`], ["接单渠道", `<strong>${w.pool === "live" ? "可接抖店 + 小程序" : "仅小程序"}</strong>`],
    ["寄件方式", `<strong>${w.shippingMode === "self_ship_reimb" ? "村镇自寄补贴" : "快递上门取件"}</strong>`],
    ["抖店地址状态", badge(w.doudianAddrSyncState === "synced" ? "b-ok" : "b-warn", esc(plainAddrSyncLabel(w.doudianAddrSyncState)))],
    ["信用分 / 完工", `<strong>${w.creditScore} 分 · ${w.completedCount} 件（手头 ${w.inHandCount} 件）</strong>`],
  ];
  const addrRow = w.smartAddr ? grpRow(`<span class="q-sub">收寄件地址</span><span class="fs-sm">${esc(w.smartAddr)}</span>`, copyPill(w.smartAddr, "复制地址", "tap-btn"), 'col g4" style="align-items:flex-start') : "";
  const actions = [
    ["btn-soft", "信用 +5", `data-credit-delta="${uid}:${Math.min(130, w.creditScore + 5)}"`],
    ["btn-ghost", "信用 -5", `data-credit-delta="${uid}:${Math.max(0, w.creditScore - 5)}"`],
    ["btn-soft", w.pool === "live" ? "改为仅小程序" : "开通抖店接单", `data-switch-pool="${uid}:${w.pool === "live" ? "mp" : "live"}"`],
    [hasPapa ? "btn-ok" : "btn-ghost", hasPapa ? "已认证趴趴款" : "认证趴趴款", `data-toggle-style="${uid}:TZ-PAPA-01:${hasPapa ? 0 : 1}"`],
    ["btn-primary", "标为地址已同步", `data-resync-addr="${uid}:synced"`], ["btn-ghost", "删址前检查", `data-preflight-del="${uid}:${esc(w.weaverNo)}"`],
  ];
  bodyEl.innerHTML = `<div class="grouped-list tabular">${rows.map(([k, v]) => grpRow(`<span class="q-sub">${k}</span>`, v)).join("")}${addrRow}</div>
    ${STATE.lastDeletePreflight?.weaverNo === w.weaverNo ? `<div class="transparent-box">${STATE.lastDeletePreflight.ok ? "检查通过，可删地址" : "暂不能删地址"}：${esc(STATE.lastDeletePreflight.summary)}</div>` : ""}
    <div class="fx">${btnSet(actions, "btn-xs tap-btn")}</div>`;
}

export function renderSpotlightBody() {
  const el = byId("spotlightBody");
  if (!el) return;
  const q = String(STATE.spotlightQuery || "").trim(), ql = q.toLowerCase(), rows = [], c = STATE.spotlightLookupCard;
  if (c) {
    const cBadge = badge(c.found ? "b-ok" : "b-muted", c.found ? esc(c.packageStatus || "已找到") : "未找到");
    const cProof = c.safeProofText ? `<button class="copy-pill tap-btn" style="align-self:flex-start" data-copy-inline="${esc(c.safeProofText)}" type="button">复制给买家的进度回复</button>` : "";
    const cHold = c.found && isPackageEligibleForManualHold(c)
      ? btn("btn-warn btn-xs tap-btn", "暂挂防自动发件", `data-hold-pkg="${esc(c.packageId)}"`)
      : c.found && c.packageStatus === "manual_hold"
        ? `${btn("btn-primary btn-xs tap-btn", "解除暂挂", `data-release-hold-pkg="${esc(c.packageId)}"`)}${btn("btn-soft btn-xs tap-btn", "改派其他人", `data-reassign-hold-pkg="${esc(c.packageId)}"`)}`
        : "";
    rows.push(`<div class="sub-panel" style="margin:6px"><div class="kv-line"><strong>订单查询：${esc(c.externalOrderId || q)}</strong>${cBadge}</div>
      ${c.found ? `<div class="q-sub">手艺人：${esc(c.weaverRegion || "江浙沪")} · ${esc(c.weaverNo || "待派单")}</div><div class="fx g6">${cProof}${cHold}</div>` : ""}</div>`);
  }
  const sRow = (attr, title, sub, right) => `<button class="spotlight-row" ${attr} type="button"><span>${title}<div class="q-sub">${sub}</div></span>${right}</button>`;
  if (q.length >= 6 && /^[a-z0-9_-]+$/i.test(q)) rows.push(sRow(`data-spot-lookup="${esc(q)}"`, `<strong>按订单号查云端进度：${esc(q)}</strong>`, "回车即可直接查实时钩织与物流状态", badge("b-brand", "查询")));
  for (const t of (STATE.tasks || []).filter((x) => !ql || `${x.title} ${x.sub} ${x.id}`.toLowerCase().includes(ql)).slice(0, 4)) {
    rows.push(sRow(`data-spot-task="${esc(t.id)}"`, `<strong>${esc(t.title)}</strong>`, esc(t.sub || ""), badge("b-warn", "待处理")));
  }
  for (const w of (STATE.weavers || []).filter((x) => !ql || `${x.name} ${x.weaverNo} ${x.region}`.toLowerCase().includes(ql)).slice(0, 4)) {
    rows.push(sRow(`data-spot-weaver="${esc(w.userId)}"`, `<strong>${esc(w.name || w.weaverNo)}</strong> <span class="q-sub">${esc(w.weaverNo)} · ${esc(w.region || "")}</span>`, "", badge("b-muted", "织女")));
  }
  const shortcuts = [
    ["inbox", "", "待处理", "看系统状态和处理异常卡片"], ["product", "", "产品管理", "新建商品、改价格图解与毛线断色"],
    ["settings", "auto", "设置 · 自动规则", "开关自动发件、退单撤回和桌面提醒"], ["settings", "weaver", "设置 · 织女与袋码", "花名册、接单开关和袋码补印"],
    ["settings", "money", "设置 · 财务与打款", "毛线发货表、半月工资与退款"], ["settings", "device", "设置 · 电脑助手", "本机连接状态和 30 天免登录授权"],
    ["csv", "", "手动导入抖店表格", "爆单或离线时的手动兜底导表"],
  ].filter(([, , l, d]) => !ql || `${l} ${d}`.toLowerCase().includes(ql));
  for (const [tab, sec, l, d] of shortcuts.slice(0, 5)) rows.push(sRow(`data-spot-nav="${esc(tab)}:${esc(sec)}"`, `<strong>${esc(l)}</strong>`, esc(d), `<span class="q-sub">前往 ▸</span>`));
  el.innerHTML = rows.length ? rows.join("") : emptyRow("没有找到匹配项，可输入完整抖店订单号按回车查询", "18px");
}

export function renderBagStickerQrModalBody() {
  const titleEl = byId("bagQrTitle"), bodyEl = byId("bagStickerQrBody");
  if (!bodyEl) return;
  const data = STATE.bagStickerModal;
  if (!data) {
    bodyEl.innerHTML = `<div class="q-sub">请先选择一位织女查看未用袋码。</div>`;
    return;
  }
  const items = Array.isArray(data.items) ? data.items : [];
  if (titleEl) titleEl.textContent = `${data.weaverNo || data.weaverId || "织女"} 未用袋码（余 ${Number(data.unusedCount || 0)} 枚）`;
  if (!items.length) {
    bodyEl.innerHTML = `<div class="sub-panel"><div class="q-sub">这位织女当前没有未使用的专属袋码，请先点「生成并下载袋码表」。</div></div>`;
    return;
  }
  const selectedCode = items.some((x) => x.code === data.selectedCode) ? data.selectedCode : items[0].code;
  data.selectedCode = selectedCode;
  const listHtml = items.map((it) => {
    const active = it.code === selectedCode;
    return `<button class="row-item sm tap-btn" data-pick-bag-qr="${esc(it.code)}" type="button" style="width:100%;text-align:left;cursor:pointer;${active ? "border-color:var(--brand);background:var(--brand-soft)" : ""}">
      <span class="mono-code fs-xs"><strong>${esc(it.code)}</strong></span>
      <span class="q-sub fs-xs">${esc(it.batchId || "")}${active ? " · 当前显示" : ""}</span>
    </button>`;
  }).join("");
  bodyEl.innerHTML = `
    <div class="sub-panel col g8" style="align-items:center;padding:14px">
      ${renderQrSvg(selectedCode, 220)}
      <div class="mono-code fs-md"><strong>${esc(selectedCode)}</strong></div>
      <div class="fx g6">${copyPill(selectedCode, "复制当前袋码")}<span class="q-sub fs-xs">织女小程序直接扫此码即可完成封袋</span></div>
    </div>
    <div class="q-sub fs-xs">点击下方任意未用袋码可切换二维码（共显示前 ${items.length} / ${Number(data.unusedCount || items.length)} 枚）：</div>
    <div class="col g4" style="max-height:220px;overflow-y:auto">${listHtml}</div>`;
}
