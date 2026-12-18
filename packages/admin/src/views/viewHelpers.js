import { STATE, escHtml as esc, getYarnLib } from "../f3b3Core.js";

/** @type {(id: string) => (HTMLElement & import("../adminTypes.d.ts").AdminControlFields) | null} */
export const byId = (id) => document.getElementById(id);
export const badge = (cls, txt, extra = "") => `<span class="badge ${cls}"${extra}>${txt}</span>`;
export const btn = (cls, label, attrs = "") => `<button class="btn ${cls}" ${attrs} type="button">${label}</button>`;
export const kv = (k, v) => `<div class="kv-line"><span>${k}</span>${v}</div>`;
export const ri = (left, right = "", cls = "sm") => `<div class="row-item${cls ? ` ${cls}` : ""}">${left}${right}</div>`;
export const grpRow = (left, right = "", cls = "") => `<div class="grouped-row${cls ? ` ${cls}` : ""}">${left}${right}</div>`;
export const dlgFld = (id, lbl, ctrl) => `<div class="field"><label for="${id}">${lbl}</label>${ctrl}</div>`;
export const fldIn = (id, lbl, val, extra = "") =>
  `<label class="fld"><span class="q-sub">${lbl}</span><input id="${id}" class="grouped-input tabular" value="${esc(val)}" ${extra} /></label>`;
export const fldGrid = (rows) => rows.map(([id, l, v, ex]) => fldIn(id, l, v, ex)).join("");
export const segBtn = (active, attr, lbl) => `<button class="seg-btn seg-pill${active ? " active" : ""}" ${attr} type="button">${lbl}</button>`;
export const segBar = (items, cur, attr) => items.map(([k, l]) => segBtn(cur === k, `${attr}="${esc(k)}"`, l)).join("");
export const pillBar = (items, cur, attr, cls = "filter-pill tap-btn") =>
  items.map(([k, l]) => `<button class="${cls}${cur === k ? " active" : ""}" ${attr}="${esc(k)}" type="button">${l}</button>`).join("");
export const optList = (items, cur) => items.map(([v, l]) => `<option value="${esc(v)}"${cur === v ? " selected" : ""}>${esc(l)}</option>`).join("");
export const selBox = (id, items, cur, extra = "") => `<select id="${id}" class="grouped-select"${extra}>${optList(items, cur)}</select>`;
export const swBtn = (checked, attrs) =>
  `<button type="button" role="switch" aria-checked="${checked}" ${attrs} class="ios-switch"><span class="ios-switch-knob"></span></button>`;
export const cardBox = (body, cls = "p16 col g12", extra = "") => `<div class="apple-card ${cls}"${extra}>${body}</div>`;
export const foldBox = (sum, body, extra = 'class="apple-card p14"') =>
  `<details ${extra}><summary class="details-sum">${sum}</summary><div class="details-body">${body}</div></details>`;
export const subBox = (body, extra = "") => `<div class="sub-panel"${extra}>${body}</div>`;
export const taskCard = (head, info, actions, body = "") =>
  `<article class="task-card"><div class="task-card-head">${head}</div><div class="task-card-info">${info}</div>${body}<div class="task-card-actions">${actions}</div></article>`;
export const copyPill = (val, lbl, extra = "") => `<button class="copy-pill${extra ? ` ${extra}` : ""}" data-copy-inline="${esc(val)}" type="button">${lbl}</button>`;
export const popBtn = (label, attrs = "", right = "") => `<button class="popover-item" ${attrs} type="button"><span>${label}</span>${right}</button>`;
export const emptyRow = (txt, pad = "20px") => `<div class="tc q-sub" style="padding:${pad}">${txt}</div>`;
export const fx6 = (body) => `<div class="fx g6">${body}</div>`;
export const btnSet = (items, sz = "btn-xs") => items.map(([c, l, a]) => btn(`${c} ${sz}`, l, a)).join("");

export const renderUnauthedCard = () => `<main class="col-center"><div class="secondary-wrap"><div class="card tc" style="align-items:center;padding:36px 20px">
  ${badge("b-warn", "尚未登录运营后台")}
  <h2 class="fs-lg" style="margin:6px 0 0">请点击右上角「登录」输入运营口令鉴权</h2>
  <p class="q-sub" style="margin:4px 0 0">支持直连本地开发服或正式 CloudBase HTTP 网关。</p>
  ${btn("btn-primary btn-sm", "打开运营登录弹窗", 'id="btnOpenAuthInline" style="margin-top:8px"')}
</div></div></main>`;

const ADDR_SYNC_LABELS = { synced: "地址已同步", dirty_addr_changed: "地址待更新", pending_sync: "待登记地址", cold_evicted: "很久没接单", retired: "已退出" };
export const plainAddrSyncLabel = (s) => ADDR_SYNC_LABELS[s] || s || "待核对";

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

export function carrierOptionsWithCurrent(cur) {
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

export function getDispatchGroups() {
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

export function getTaxMetrics() {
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

export function getSettingsDefaults() {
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

export const getSelectedYarns = () => {
  const lib = getYarnLib();
  return Object.entries(STATE.prod.selectedYarns || {}).map(([code, g]) => {
    const f = lib.find((y) => y.code === code);
    return { code, name: f?.name || code, hex: f?.hex || "#CFD7E8", g };
  });
};
