import { STATE, getYarnLib } from "../f3b3Core.js";
import { html, renderSafeHtml } from "../safeHtml.js";

/** @typedef {import("../safeHtml.d.ts").SafeHtml} SafeHtml */
/** @typedef {import("../safeHtml.d.ts").HtmlInterpolant} HtmlInterpolant */

/** @type {(id: string) => (HTMLElement & import("../adminTypes.d.ts").AdminControlFields) | null} */
export const byId = (id) => document.getElementById(id);

/** @param {string} name @param {string | number} val @returns {SafeHtml} */
const dataAttr = (name, val) => {
  if (!/^data-[a-z0-9-]+$/i.test(name)) throw new TypeError(`Invalid data attribute name: ${name}`);
  return html`${name}="${val}"`;
};

/** @param {string} cls @param {HtmlInterpolant} txt @param {SafeHtml | null} [extra] @returns {SafeHtml} */
export const badge = (cls, txt, extra = null) =>
  html`<span class="badge ${cls}"${extra ? html` ${extra}` : ""}>${txt}</span>`;

/** @param {string} cls @param {HtmlInterpolant} label @param {SafeHtml | null} [attrs] @returns {SafeHtml} */
export const btn = (cls, label, attrs = null) =>
  html`<button class="btn ${cls}"${attrs ? html` ${attrs}` : ""} type="button">${label}</button>`;

/** @param {HtmlInterpolant} k @param {HtmlInterpolant} v @returns {SafeHtml} */
export const kv = (k, v) => html`<div class="kv-line"><span>${k}</span>${v}</div>`;

/** @param {HtmlInterpolant} left @param {HtmlInterpolant} [right] @param {string} [cls] @returns {SafeHtml} */
export const ri = (left, right = "", cls = "sm") =>
  html`<div class="row-item${cls ? ` ${cls}` : ""}">${left}${right}</div>`;

/** @param {HtmlInterpolant} left @param {HtmlInterpolant} [right] @param {string} [cls] @param {string} [style] @returns {SafeHtml} */
export const grpRow = (left, right = "", cls = "", style = "") =>
  html`<div class="grouped-row${cls ? ` ${cls}` : ""}"${style ? html` style="${style}"` : ""}>${left}${right}</div>`;

/** @param {string} id @param {HtmlInterpolant} lbl @param {HtmlInterpolant} ctrl @returns {SafeHtml} */
export const dlgFld = (id, lbl, ctrl) =>
  html`<div class="field"><label for="${id}">${lbl}</label>${ctrl}</div>`;

/** @param {string} id @param {HtmlInterpolant} lbl @param {string | number} val @param {SafeHtml | null} [extra] @returns {SafeHtml} */
export const fldIn = (id, lbl, val, extra = null) =>
  html`<label class="fld"><span class="q-sub">${lbl}</span><input id="${id}" class="grouped-input tabular" value="${val}"${extra ? html` ${extra}` : ""} /></label>`;

/**
 * @typedef {{
 *   srOnlyLabel?: boolean;
 *   wrapCls?: string;
 * }} LabeledInputOpts
 */

/** @param {string} id @param {HtmlInterpolant} label @param {HtmlInterpolant} ctrl @param {LabeledInputOpts} [opts] @returns {SafeHtml} */
export const labeledInput = (id, label, ctrl, { srOnlyLabel = false, wrapCls = "" } = {}) => {
  if (srOnlyLabel) {
    return html`<label for="${id}" class="sr-only">${label}</label>${ctrl}`;
  }
  return html`<div class="inline-fld${wrapCls ? ` ${wrapCls}` : ""}"><label for="${id}" class="inline-fld-lbl">${label}</label>${ctrl}</div>`;
};

/** @param {ReadonlyArray<readonly [string, HtmlInterpolant, string | number] | readonly [string, HtmlInterpolant, string | number, SafeHtml]>} rows @returns {SafeHtml} */
export const fldGrid = (rows) => html`${rows.map(([id, l, v, ex]) => fldIn(id, l, v, ex ?? null))}`;

/** @param {boolean} active @param {SafeHtml} attrs @param {HtmlInterpolant} lbl @returns {SafeHtml} */
export const segBtn = (active, attrs, lbl) =>
  html`<button class="seg-btn seg-pill${active ? " active" : ""}" ${attrs} type="button">${lbl}</button>`;

/** @param {ReadonlyArray<readonly [string, HtmlInterpolant]>} items @param {string} cur @param {string} attr @returns {SafeHtml} */
export const segBar = (items, cur, attr) =>
  html`${items.map(([k, l]) => segBtn(cur === k, dataAttr(attr, k), l))}`;

/** @param {ReadonlyArray<readonly [string | number, HtmlInterpolant]>} items @param {string | number} cur @param {string} attr @param {string} [cls] @returns {SafeHtml} */
export const pillBar = (items, cur, attr, cls = "filter-pill tap-btn") =>
  html`${items.map(([k, l]) => html`<button class="${cls}${cur === k ? " active" : ""}" ${dataAttr(attr, k)} type="button">${l}</button>`)}`;

/** @param {ReadonlyArray<readonly [string | number, HtmlInterpolant]>} items @param {string | number | undefined} cur @returns {SafeHtml} */
export const optList = (items, cur) =>
  html`${items.map(([v, l]) => html`<option value="${v}"${cur === v ? html` selected` : ""}>${l}</option>`)}`;

/** @param {string} id @param {ReadonlyArray<readonly [string | number, HtmlInterpolant]>} items @param {string | number | undefined} cur @param {SafeHtml | null} [extra] @returns {SafeHtml} */
export const selBox = (id, items, cur, extra = null) =>
  html`<select id="${id}" class="grouped-select"${extra ? html` ${extra}` : ""}>${optList(items, cur)}</select>`;

/** @param {boolean | undefined} checked @param {SafeHtml} attrs @returns {SafeHtml} */
export const swBtn = (checked, attrs) =>
  html`<button type="button" role="switch" aria-checked="${checked ? "true" : "false"}" ${attrs} class="ios-switch"><span class="ios-switch-knob"></span></button>`;

/** @param {HtmlInterpolant} body @param {string} [cls] @param {SafeHtml | null} [extra] @returns {SafeHtml} */
export const cardBox = (body, cls = "p16 col g12", extra = null) =>
  html`<div class="apple-card ${cls}"${extra ? html` ${extra}` : ""}>${body}</div>`;

/** @param {HtmlInterpolant} sum @param {HtmlInterpolant} body @param {SafeHtml} [extra] @returns {SafeHtml} */
export const foldBox = (sum, body, extra = html`class="apple-card p14"`) =>
  html`<details ${extra}><summary class="details-sum">${sum}</summary><div class="details-body">${body}</div></details>`;

/** @param {HtmlInterpolant} body @param {SafeHtml | null} [extra] @returns {SafeHtml} */
export const subBox = (body, extra = null) =>
  html`<div class="sub-panel"${extra ? html` ${extra}` : ""}>${body}</div>`;

/** @param {HtmlInterpolant} head @param {HtmlInterpolant} info @param {HtmlInterpolant} actions @param {HtmlInterpolant} [body] @returns {SafeHtml} */
export const taskCard = (head, info, actions, body = "") =>
  html`<article class="task-card"><div class="task-card-head">${head}</div><div class="task-card-info">${info}</div>${body}<div class="task-card-actions">${actions}</div></article>`;

/** @param {string} val @param {HtmlInterpolant} lbl @param {string} [extra] @returns {SafeHtml} */
export const copyPill = (val, lbl, extra = "") =>
  html`<button class="copy-pill${extra ? ` ${extra}` : ""}" data-copy-inline="${val}" type="button">${lbl}</button>`;

/** @param {HtmlInterpolant} label @param {SafeHtml | null} [attrs] @param {HtmlInterpolant} [right] @returns {SafeHtml} */
export const popBtn = (label, attrs = null, right = "") =>
  html`<button class="popover-item"${attrs ? html` ${attrs}` : ""} type="button"><span>${label}</span>${right}</button>`;

/** @param {HtmlInterpolant} txt @param {string} [pad] @returns {SafeHtml} */
export const emptyRow = (txt, pad = "20px") =>
  html`<div class="tc q-sub" style="padding:${pad}">${txt}</div>`;

/** @param {HtmlInterpolant} body @returns {SafeHtml} */
export const fx6 = (body) => html`<div class="fx g6">${body}</div>`;

/** @param {ReadonlyArray<readonly [string, HtmlInterpolant, SafeHtml]>} items @param {string} [sz] @returns {SafeHtml} */
export const btnSet = (items, sz = "btn-xs") => html`${items.map(([c, l, a]) => btn(`${c} ${sz}`, l, a))}`;

/** @returns {SafeHtml} */
export const renderUnauthedCard = () => html`<main class="col-center"><div class="secondary-wrap"><div class="card tc" style="align-items:center;padding:36px 20px">
  ${badge("b-warn", "尚未登录运营后台")}
  <h2 class="fs-lg" style="margin:6px 0 0">请点击右上角「登录」输入运营口令鉴权</h2>
  <p class="q-sub" style="margin:4px 0 0">支持直连本地开发服或正式 CloudBase HTTP 网关。</p>
  ${btn("btn-primary btn-sm", "打开运营登录弹窗", html`id="btnOpenAuthInline" style="margin-top:8px"`)}
</div></div></main>`;

/** @type {Record<string, string>} */
const ADDR_SYNC_LABELS = { synced: "地址已同步", dirty_addr_changed: "地址待更新", pending_sync: "待登记地址", cold_evicted: "很久没接单", retired: "已退出" };
/** @param {string | undefined} s @returns {string} */
export const plainAddrSyncLabel = (s) => (s ? ADDR_SYNC_LABELS[s] : undefined) || s || "待核对";

export function getActivePart() {
  const parts = STATE.prod.parts || [];
  return parts[STATE.prod.activePartIdx] || parts[0] || { name: "主体", rounds: [] };
}

const URGENT_DOUDIAN_TAG_RE = /催发货|明日达|优先发货|超时未发货|客服承诺早发货/;
/** @type {ReadonlyArray<readonly [string, string]>} */
const CARRIER_OPTIONS = [
  ["韵达快递", "韵达快递"], ["中通快递", "中通快递"], ["极兔速递", "极兔速递"], ["申通快递", "申通快递"],
  ["圆通速递", "圆通速递"], ["京东物流", "京东物流"], ["顺丰速运", "顺丰速运"], ["邮政快递包裹", "邮政快递包裹"],
];
const VALID_HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const HOLD_ELIGIBLE_PKG_STATUSES = new Set([
  "confirming", "waiting_dispatch", "offered", "making", "photo_review", "awaiting_seal", "ready_to_ship",
]);
const HOLD_BLOCKED_SHIP_STATUSES = new Set(["pickup_scheduled", "in_transit", "signed"]);

/** @param {import("../adminTypes.d.ts").AdminDispatchPackage | import("../adminTypes.d.ts").LookupOrderCard | null | undefined} pkg @returns {boolean} */
export function isPackageEligibleForManualHold(pkg) {
  if (!pkg || typeof pkg !== "object") return false;
  const pkgId = String(("_id" in pkg ? pkg._id : "") || pkg.packageId || "").trim();
  if (!pkgId) return false;
  const st = String(("status" in pkg ? pkg.status : "") || pkg.packageStatus || "").trim();
  if (!st || !HOLD_ELIGIBLE_PKG_STATUSES.has(st)) return false;
  const shipSt = String(pkg.shipmentStatus || "").trim();
  if (HOLD_BLOCKED_SHIP_STATUSES.has(shipSt)) return false;
  return true;
}

/** @param {import("../adminTypes.d.ts").WorkstationConfig | Record<string, unknown>} [wsCfg] */
export function getWsScheduleDefaults(wsCfg = STATE.wsSnapshot?.config || {}) {
  /** @param {unknown} v @param {string} fb @returns {string} */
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

/** @param {string | undefined} cur @returns {ReadonlyArray<readonly [string, string]>} */
export function carrierOptionsWithCurrent(cur) {
  const c = String(cur || "").trim();
  return c && !CARRIER_OPTIONS.some(([v]) => v === c) ? [[c, c], ...CARRIER_OPTIONS] : CARRIER_OPTIONS;
}

/** @param {import("../adminTypes.d.ts").WorkstationExceptionCard | null | undefined} ex @returns {SafeHtml} */
export function renderWorkstationExceptionActionsSafe(ex) {
  const eid = ex?.id || "";
  const wid = ex?.weaverId || "";
  const freightFen = Number(ex?.suggestedFreightFen || 0);
  const hasFreightOverride = Boolean(ex?.weaverId) && Number.isFinite(freightFen) && freightFen > 0;
  const extOrderId = ex?.externalOrderId || (Array.isArray(ex?.orderIds) ? ex.orderIds[0] : "") || "";
  const dismiss = (lbl = "知道了") => btn("btn-ghost btn-sm tap-btn", lbl, html`data-resolve-ws-exc="${eid}"`);
  switch (ex?.kind) {
    case "dispatch_ready": {
      const isAssist = STATE.wsSnapshot?.config?.autopilotMode === "assist_fill" || (!STATE.wsOnline && STATE.mode === "assist");
      return isAssist
        ? fx6(html`${btn("btn-primary btn-sm tap-btn", "只填单预填", html`data-wave="dispatch_all"`)}${dismiss("知道了")}`)
        : fx6(html`${btn("btn-primary btn-sm tap-btn", "确认发出", html`data-confirm-ready-wave="1" data-wave="dispatch_all" data-ws-exc-id="${eid}"`)}${dismiss("先不发")}`);
    }
    case "awaiting_confirm":
      return fx6(html`${btn("btn-primary btn-sm tap-btn", "确认发出", html`data-ws-confirm-weaver="${wid}" data-ws-exc-id="${eid}"`)}${dismiss("先不发")}`);
    case "freight_over_limit":
      return hasFreightOverride
        ? fx6(html`${btn("btn-primary btn-sm tap-btn", `按 ¥${(freightFen / 100).toFixed(2)} 放行发出`, html`data-ws-freight-weaver="${wid}" data-ws-freight-fen="${freightFen}" data-ws-exc-id="${eid}"`)}${dismiss("跳过")}`)
        : fx6(html`${btn("btn-soft btn-sm tap-btn", "调整运费上限", html`data-settings-sec="auto"`)}${dismiss("知道了")}`);
    case "dispatch_wal_stuck":
      return btn("btn-danger btn-sm tap-btn", "我已在抖店核实未发出，解除锁定", html`data-ws-wal-resolve="${wid}" data-ws-exc-id="${eid}"`);
    case "auth_expired":
      return fx6(html`${btn("btn-primary btn-sm tap-btn", "检测并恢复登录", html`data-ws-action="resume-risk-pause"`)}${dismiss("知道了")}`);
    case "captcha":
      return fx6(html`${btn("btn-primary btn-sm tap-btn", "我已完成验证，检测并恢复", html`data-ws-action="resume-risk-pause"`)}${dismiss("知道了")}`);
    case "making_refund_alert":
      return fx6(html`${btn("btn-danger btn-sm tap-btn", "去售后看板拦截", html`data-open-aftersales`)}${extOrderId ? btn("btn-soft btn-sm tap-btn", "透视订单进度", html`data-ws-lookup-order="${extOrderId}"`) : ""}${dismiss("知道了")}`);
    case "dispatch_blocked": {
      if (wid) {
        return fx6(html`${btn("btn-primary btn-sm tap-btn", "重试该织女发件", html`data-ws-retry-weaver="${wid}" data-ws-exc-id="${eid}"`)}${btn("btn-soft btn-sm tap-btn", "查看织女地址", html`data-open-weaver-drawer="${wid}"`)}${dismiss("知道了")}`);
      }
      const txt = `${String(ex?.detail || "")} ${String(ex?.title || "")}`;
      if (ex?.sourcePhase === "reconciling" || /对账|运单/.test(txt)) {
        return fx6(html`${btn("btn-primary btn-sm tap-btn", "现在对账", html`data-wave="reconcile"`)}${dismiss("知道了")}`);
      }
      if (ex?.sourcePhase === "sync_orders" || /热文件夹|配对|售后表/.test(txt)) {
        return fx6(html`${btn("btn-primary btn-sm tap-btn", "扫描热文件夹", html`data-ws-action="scan-hotfolder"`)}${dismiss("知道了")}`);
      }
      return fx6(html`${btn("btn-primary btn-sm tap-btn", "去织女地址核对", html`data-settings-sec="weaver"`)}${dismiss("知道了")}`);
    }
    case "daily_slot_exhausted": {
      const isReconcileSlot = ex?.sourcePhase === "reconciling" || String(ex?.detail || "").includes("（reconcile）");
      return fx6(html`${btn("btn-primary btn-sm tap-btn", isReconcileSlot ? "手动执行对账" : "手动补跑发件", isReconcileSlot ? html`data-wave="reconcile"` : html`data-wave="dispatch_all"`)}${dismiss("知道了")}`);
    }
    case "stock_mismatch":
      return fx6(html`${btn("btn-primary btn-sm tap-btn", "打开安全库存同步", html`data-open-safestock`)}${btn("btn-soft btn-sm tap-btn", "下载库存 .xlsx", html`data-ws-download-xlsx="stock"`)}${dismiss("知道了")}`);
    case "listing_fallback":
      return fx6(html`${btn("btn-primary btn-sm tap-btn", "下载建品 .xlsx", html`data-ws-download-xlsx="product" data-ws-sku="${ex?.skuCode || ""}"`)}${btn("btn-soft btn-sm tap-btn", "去产品管理", html`data-tab="product"`)}${dismiss("知道了")}`);
    case "tax_redline":
      return fx6(html`${btn("btn-danger btn-sm tap-btn", "核查免税刹车线", html`data-settings-sec="more"`)}${btn("btn-soft btn-sm tap-btn", "查看账单报表", html`data-settings-sec="money"`)}${dismiss("知道了")}`);
    case "system_error":
    default: {
      const txt = `${String(ex?.detail || "")} ${String(ex?.title || "")}`;
      const wsQueue = /** @type {{ breakerState?: string; counts?: { dead_letter?: number } } | undefined} */ (STATE.wsSnapshot?.queue);
      const hasQueueBlock = Number(wsQueue?.counts?.dead_letter ?? 0) > 0
        || Boolean(wsQueue?.breakerState && wsQueue.breakerState !== "closed");
      const matchesQueueTxt = /死信|队列/.test(txt);
      const needsQueueResume = matchesQueueTxt || hasQueueBlock;
      const allExcs = Array.isArray(STATE.wsSnapshot?.exceptions) ? STATE.wsSnapshot.exceptions : [];
      const fallbackCards = allExcs.filter((e) => e && (e.kind === "system_error" || e.kind === "browser_disconnected" || e.kind === "restart_storm"));
      const queueTextCard = fallbackCards.find((e) => /死信|队列/.test(`${String(e.detail || "")} ${String(e.title || "")}`));
      const primaryQueueCard = queueTextCard || fallbackCards[0];
      const isPrimaryQueueBtn = !primaryQueueCard || !eid || primaryQueueCard.id === eid;
      const resumeExcId = matchesQueueTxt ? eid : (queueTextCard?.id || "");
      const resumeAttrs = html`${isPrimaryQueueBtn ? html`id="btnWsResumeQueue" ` : ""}data-ws-action="resume-queue"${resumeExcId ? html` data-ws-exc-id="${resumeExcId}"` : ""}`;
      return fx6(html`${needsQueueResume ? btn("btn-primary btn-sm tap-btn", "恢复队列 / 重试失败任务", resumeAttrs) : ""}${btn(`${needsQueueResume ? "btn-soft" : "btn-primary"} btn-sm tap-btn`, "运行系统自检", html`data-ws-run-selfcheck="full"`)}${btn("btn-soft btn-sm tap-btn", "手动导表兜底", html`data-tab="csv"`)}${dismiss("知道了")}`);
    }
  }
}

/** @param {import("../adminTypes.d.ts").WorkstationExceptionCard | null | undefined} ex @returns {string} */
export function renderWorkstationExceptionActions(ex) {
  return renderSafeHtml(renderWorkstationExceptionActionsSafe(ex));
}

export function getDispatchGroups() {
  const urgentCutoffMs = Date.now() + 12 * 3600_000;
  return (STATE.overview?.doudianDispatchGroups || [])
    .filter((g) => (g.unscheduledPackageCount ?? g.packageCount ?? 0) > 0)
    .map((g) => {
      const orderNos = String(g.unscheduledCommaOrderIds ?? g.commaOrderIds ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const pkgs = Number(g.unscheduledPackageCount ?? g.packageCount ?? orderNos.length ?? 0);
      const isUrgent = Boolean(g.preferJdUrgentRelay)
        || (typeof g.earliestDeadlineAt === "number" && Number.isFinite(g.earliestDeadlineAt) && g.earliestDeadlineAt > 0 && g.earliestDeadlineAt <= urgentCutoffMs)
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
  const tp = STATE.overview?.taxPolicy || STATE.settings?.entity;
  return {
    salesYuan: salesFen / 100, warnYuan: Number(tp?.monthlyRevenueTaxAlertFen ?? 8_000_000) / 100,
    brakeYuan: Number(tp?.taxBrakeFen ?? 9_500_000) / 100, limitYuan: Number(tp?.solePropMonthlyCeilingFen ?? 10_000_000) / 100,
  };
}

/**
 * @template {Record<string, unknown>} T
 * @param {T} base
 * @param {Record<string, unknown> | null | undefined} src
 * @returns {T}
 */
function mergeDef(base, src) {
  if (!src) return { ...base };
  return /** @type {T} */ (Object.fromEntries(
    Object.entries(base).map(([k, defVal]) => {
      const v = src[k];
      return [k, v !== undefined && v !== "" ? v : defVal];
    }),
  ));
}

export function getSettingsDefaults() {
  const s = STATE.settings, e = s?.entity;
  return {
    doudian: mergeDef({ driver: "ego_cdp", shipPolicy: "dual", presaleCoolMin: 120, spotCoolMin: 30 }, s?.doudian),
    dispatch: mergeDef({
      dispatchStart: "08:00", dispatchEnd: "21:00", reviewSlaHours: 2, miniappHorizonDays: 3, douyinHorizonDays: 5,
      cancelFreeHours: 12, stallPingHours: 24, stallReclaimHours: 6, stockClearDays: 7,
    }, s?.dispatch),
    yarn: mergeDef({ skeinRedeemUnitFen: 510, minShipSkeins: 3, shippingFeeInProvFen: 250, shippingFeeCrossProvFen: 400 }, s?.yarn),
    settlementPolicy: { douyinReturnAdvanceBp: s?.settlementPolicy?.douyinReturnAdvanceBp ?? 5000 },
    entity: {
      ...mergeDef({
        activeMchId: "MCH_DEFAULT", oldMchId: "", newMchId: "", selfShipReimbFen: 500,
        monthlyRevenueTaxAlertFen: 8_000_000, taxBrakeFen: 9_500_000, solePropMonthlyCeilingFen: 10_000_000,
        currentMonthSalesFen: STATE.overview?.currentMonthSalesFen ?? 0,
        d1SlotsUsed: STATE.d1SlotsUsed ?? 0, d2SlotsUsed: STATE.d2SlotsUsed ?? 0, doudianSlotLimit: 500,
      }, e),
      legalEntityId: e?.legalEntityId === "ltd" ? "ltd" : "sole_prop",
      allowOpenidRebind: Boolean(e?.allowOpenidRebind || e?.allowUnionidRebind),
    },
    warehouse: { returnAddr: s?.warehouse?.returnAddr || "" },
    legal: mergeDef({
      contractVersion: "v2026.12", contractTitle: "《织女订单承揽合作协议》",
      contractSummary: "含个体户升有限公司自动承继条款与零押金声明，主键全部使用内部 usr_/ord_/pkg_ ID", contractBody: "",
    }, s?.legal),
    alertWebhook: s?.alertWebhook || null,
    devices: Array.isArray(s?.devices) ? s.devices : [],
    bagStickers: s?.bagStickers || { bagStockTotal: 0, lowStockThreshold: 10, weavers: [], lowStockQueue: [] },
  };
}

export const getSelectedYarns = () => {
  const lib = getYarnLib();
  return Object.entries(STATE.prod.selectedYarns || {}).map(([code, g]) => {
    const f = lib.find((y) => y.code === code);
    return { code, name: f?.name || code, hex: f?.hex || "#CFD7E8", g };
  });
};
