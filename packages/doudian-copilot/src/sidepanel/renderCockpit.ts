import { formatEndpointShortLabel, formatNextScheduleLabel, isLocalhostEndpointUrl, stripInternalErrorPrefix } from "../core/autonomy.ts";
import { formatCstHm, getCstDateKey } from "../core/extractors.ts";
import {
  DEFAULT_COPILOT_SETTINGS, type AutopilotMode, type AutopilotRunState, type CopilotSettings,
  type DailyProgressRecord, type DoudianAddressTodoItem, type DoudianDispatchGroupItem, type ExceptionInboxItem,
} from "../core/types.ts";

export interface UiState {
  showingSettings: boolean; showAllLogs: boolean; connected: boolean; settings: CopilotSettings;
  daily: DailyProgressRecord; autopilot: AutopilotRunState; dispatchGroups: DoudianDispatchGroupItem[];
  addressTodos: DoudianAddressTodoItem[]; fallbackOrders: unknown[]; fallbackAftersales: unknown[];
  fallbackClosedRefundExternalIds: string[]; fallbackLogistics: unknown[];
  fallbackBills: Array<{ trackingNo: string; totalCostFen: number; billKey?: string; lineCount: number }>;
}

export const ui: UiState = {
  showingSettings: false, showAllLogs: false, connected: false, settings: { ...DEFAULT_COPILOT_SETTINGS },
  daily: { dateKey: getCstDateKey(), ordersSyncedCount: 0, refundsBlockedCount: 0, shippedWaybillCount: 0, shippedWeaverIds: [] },
  autopilot: { running: false, phase: "idle", currentTaskText: "待命中", waveTotalWeavers: 0, waveCompletedWeavers: 0, waveSkippedWeavers: 0, consecutiveFailures: 0, pendingConfirm: null, exceptions: [], recentLogs: [], liveRefundedOrderIds: [] },
  dispatchGroups: [], addressTodos: [], fallbackOrders: [], fallbackAftersales: [], fallbackClosedRefundExternalIds: [], fallbackLogistics: [], fallbackBills: [],
};

export interface SettingsFieldSpec {
  id: string; key: keyof CopilotSettings; section: "auth" | "rules_core" | "rules_adv" | "toggles" | "ai";
  label?: string; type?: "text" | "number" | "url" | "password" | "checkbox"; placeholder?: string; attrs?: string;
  span2?: boolean; format?: (s: CopilotSettings) => string; parse?: (raw: string) => CopilotSettings[keyof CopilotSettings];
}
const parseSecMs = (v: string, defSec: string, minMs: number) => Math.max(minMs, Math.round(Number.parseFloat(v || defSec) * 1000));
const sf = (id: string, key: keyof CopilotSettings, section: SettingsFieldSpec["section"], label?: string, extra?: Partial<SettingsFieldSpec>): SettingsFieldSpec => ({ id, key, section, label, ...extra });

export const SETTINGS_FIELDS: readonly SettingsFieldSpec[] = [
  sf("setEndpoint", "endpointUrl", "auth"), sf("setJwt", "adminToken", "auth"),
  sf("setMaxFreightYuan", "maxFreightFen", "rules_core", "单单运费上限（元）", { type: "number", attrs: 'step="0.5" min="1"', format: (s) => (s.maxFreightFen / 100).toFixed(2), parse: (v) => { const y = Number.parseFloat(v || "6"); return Number.isFinite(y) && y > 0 ? Math.round(y * 100) : 600; } }),
  sf("setPrimaryCarrier", "primaryCarrier", "rules_core", "主选快递商"), sf("setFallbackCarrier", "fallbackCarrier", "rules_core", "乡镇兜底快递"),
  sf("setDispatchTime", "dispatchTimeCst", "rules_core", "每日自动发件时间", { placeholder: "15:30", parse: (v) => v.trim() || "15:30" }),
  sf("chkAutoReship", "enableZeroHumanAutoReship", "toggles", "快递爽约自动取消换发（连续 2 次爽约自动拉黑）", { type: "checkbox" }),
  sf("chkAutoStockCap", "enableAutoStockCap", "toggles", "防超卖单向自动削顶库存（只降不升）", { type: "checkbox" }),
  sf("chkInternalFlagSync", "enableInternalFlagSync", "toggles", "自动同步抖店纯内部 4 色旗帜（绝不写面单备注）", { type: "checkbox" }),
  sf("chkAutoGuardFix", "enableAutoGuardFix", "toggles", "巡检发现防呆开关偏移时自动校准（关自动合并、开揽收自动发）", { type: "checkbox" }),
  sf("setReconcileTime", "reconcileTimeCst", "rules_adv", "每日早盘收尾时间", { placeholder: "09:30", parse: (v) => v.trim() || "09:30" }),
  sf("setSyncInterval", "orderSyncIntervalMin", "rules_adv", "单页差值对账间隔（分）", { type: "number", attrs: 'min="3" max="180"', parse: (v) => Math.max(3, Number.parseInt(v || "3", 10)) }),
  sf("setShopId", "doudianShopId", "rules_adv", "抖店店铺号", { parse: (v) => v.trim() || "D1" }),
  sf("setFailLimit", "consecutiveFailLimit", "rules_adv", "连续失败熔断次数", { type: "number", attrs: 'min="1" max="10"', parse: (v) => Number.parseInt(v || "2", 10) }),
  sf("setMinPaceSec", "minPaceDelayMs", "rules_adv", "拟人最小间隔（秒）", { type: "number", attrs: 'min="2" max="30"', format: (s) => String(Math.round(s.minPaceDelayMs / 1000)), parse: (v) => parseSecMs(v, "4", 1500) }),
  sf("setMaxPaceSec", "maxPaceDelayMs", "rules_adv", "拟人最大间隔（秒）", { type: "number", attrs: 'min="3" max="60"', format: (s) => String(Math.round(s.maxPaceDelayMs / 1000)), parse: (v) => parseSecMs(v, "9", 2500) }),
  sf("setL1Url", "l1FastModelUrl", "ai", "L1 快模型接口（选填）", { type: "url", placeholder: "http://127.0.0.1:8000/v1/jev-decide", span2: true }),
  sf("setL1Key", "l1FastModelKey", "ai", "L1 密钥（选填）", { type: "password", placeholder: "可选 Bearer Key" }),
  sf("setL1Conf", "l1MinConfidence", "ai", "L1 最低置信度", { type: "number", attrs: 'step="0.01" min="0.8" max="1"', parse: (v) => Number.parseFloat(v || "0.95") }),
  sf("setL2Url", "l2SlowModelUrl", "ai", "L2 慢系统接口（选填）", { type: "url", placeholder: "https://.../v1/slow-decide", span2: true }),
  sf("setL2Key", "l2SlowModelKey", "ai", "L2 密钥（选填）", { type: "password", placeholder: "可选 Bearer Key", span2: true }),
  sf("setWebhookUrl", "alertWebhookUrl", "ai", "异常手机推送 Webhook（企微 / 飞书）", { type: "url", placeholder: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...", span2: true }),
];

const MODE_DESC: Record<AutopilotMode, string> = {
  assist_fill: "仅填单档：自动跳页填单并过 5 重硬锁（含零退单防发锁），全绿后由你在左侧点下单。",
  confirm_countdown: "确认后发档：自动过 5 重硬锁，全绿时你只需点 1 下「立即发出」，点完自动继续并回传运单。",
  full_auto: "全自动无人档：3 分钟单页自愈 + 双快照 5 重硬锁全绿自动发件并回传运单，异常自动进上方收件箱。",
};
const SAFE_LEVELS = new Set(["info", "ok", "warn", "error"]);
const HTML_ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (v: unknown): string => String(v ?? "").replace(/[&<>"']/g, (ch) => HTML_ESC[ch] ?? ch);
export const byId = <T extends HTMLElement>(id: string): T => { const el = document.getElementById(id); if (!el) throw new Error(`Missing element #${id}`); return el as T; };

export function renderSettingsFields(): void {
  const mk = (f: SettingsFieldSpec) => `<label class="field${f.span2 ? " span-2" : ""}"><span>${esc(f.label)}</span><input id="${esc(f.id)}" data-autosave-field="${esc(f.key)}" type="${esc(f.type ?? "text")}"${f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : ""}${f.attrs ? ` ${f.attrs}` : ""} /></label>`;
  const mkChk = (f: SettingsFieldSpec) => `<label class="check-row"><input id="${esc(f.id)}" data-autosave-field="${esc(f.key)}" type="checkbox" /><span>${esc(f.label)}</span></label>`;
  for (const [id, sec, fn] of [["settingsCoreRulesGrid", "rules_core", mk], ["settingsTogglesGrid", "toggles", mkChk], ["settingsAdvRulesGrid", "rules_adv", mk], ["settingsAiFields", "ai", mk]] as const) {
    byId<HTMLDivElement>(id).innerHTML = SETTINGS_FIELDS.filter((f) => f.section === sec).map(fn).join("");
  }
}

export function fillSettingsForm(): void {
  for (const f of SETTINGS_FIELDS) {
    const el = document.getElementById(f.id) as HTMLInputElement | HTMLTextAreaElement | null;
    if (!el) continue;
    if (f.type === "checkbox") (el as HTMLInputElement).checked = Boolean(ui.settings[f.key]);
    else el.value = f.format ? f.format(ui.settings) : String(ui.settings[f.key] ?? "");
  }
  const quickEp = document.getElementById("quickEndpointInput") as HTMLInputElement | null;
  if (quickEp && document.activeElement !== quickEp) quickEp.value = ui.settings.endpointUrl;
}

const readField = (f: SettingsFieldSpec) => {
  const el = document.getElementById(f.id) as HTMLInputElement | HTMLTextAreaElement | null;
  return el ? (f.type === "checkbox" ? (el as HTMLInputElement).checked : f.parse ? f.parse(el.value) : el.value.trim()) : undefined;
};
export function readSettingsFieldValue(fieldId: string): Partial<CopilotSettings> | null {
  const spec = SETTINGS_FIELDS.find((f) => f.id === fieldId), val = spec ? readField(spec) : undefined;
  return spec && val !== undefined ? ({ [spec.key]: val } as Partial<CopilotSettings>) : null;
}

export function renderExceptionCard(item: ExceptionInboxItem): string {
  const id = esc(item.id), critical = item.severity === "critical";
  const btn = (cls: string, act: string, label: string, extra = "") => `<button class="${cls}" type="button" data-exc-act="${act}" data-exc-id="${id}"${extra}>${label}</button>`;
  const row = (html: string) => `<div class="btn-row">${html}</div>`;
  let actions = "";
  if (item.id === "system:pending_bridge_pair") actions = row(btn("btn-primary btn-sm flex-1", "approve-bridge-pair", "确认切换并配对") + btn("btn-ghost btn-sm flex-1", "reject-bridge-pair", "拒绝请求"));
  else if (item.kind === "auth_expired") actions = row(btn("btn-ok btn-sm flex-1", "auto-connect", "一键重连恢复") + btn("btn-ghost btn-sm flex-1", "resume", "已登录，恢复"));
  else if (item.kind === "captcha") actions = btn("btn-primary btn-block", "resume", "划完验证会自动恢复（点此立刻续跑）");
  else if (item.kind === "refund_blocked") actions = btn("btn-ghost btn-sm btn-block", "dismiss", "已知晓，移出提醒");
  else if (item.kind === "making_refund_alert") actions = row((item.evidenceCopy ? `<button class="btn-primary btn-sm flex-1" type="button" data-copy="${esc(item.evidenceCopy)}" data-copy-label="无敏举证">一键复制无敏举证</button>` : "") + btn("btn-ghost btn-sm flex-1", "dismiss", "已处理，清除"));
  else if (item.kind === "freight_over_limit" && item.weaverId && item.suggestedFreightFen) actions = row(btn("btn-ok btn-sm flex-1", "override-freight", `放行这单 ¥${esc((item.suggestedFreightFen / 100).toFixed(2))} 发出`, ` data-weaver-id="${esc(item.weaverId)}" data-freight-fen="${esc(item.suggestedFreightFen)}"`) + btn("btn-ghost btn-sm flex-1", "dismiss", "先跳过"));
  else if (item.kind === "addr_onboarding" && item.addressTodo) actions = `<div class="stack">${btn("btn-primary btn-block", "fill-addr", "一键去地址库填表并识别省市区")}${row(btn("btn-ok btn-sm flex-1", "mark-synced", "保存后立即标可用（平时自动检测）", ` data-user-id="${esc(item.addressTodo.userId)}"`) + btn("btn-ghost btn-sm", "price", "查价"))}</div>`;
  else if (item.kind === "switch_violation" || item.kind === "oversell_risk") {
    const isOrigin = item.id === "switch:ship_origin";
    actions = row((item.targetPageKind ? btn("btn-primary btn-sm flex-1", "jump", isOrigin ? "去发货地配置" : "去抖店页面处理", ` data-page-kind="${esc(item.targetPageKind)}"${isOrigin ? ` data-sub-tab="发货地配置"` : ""}`) : "") + btn("btn-ok btn-sm flex-1", "reverify-audit", "我已改好，复检"));
  } else if (item.kind === "addr_onboarding") actions = row((item.targetPageKind ? btn("btn-primary btn-sm flex-1", "jump", "去地址库处理", ` data-page-kind="${esc(item.targetPageKind)}"`) : "") + btn("btn-ghost btn-sm flex-1", "dismiss", "已处理"));
  else actions = row((item.weaverId ? btn("btn-primary btn-sm flex-1", "retry-weaver", "重试这位", ` data-weaver-id="${esc(item.weaverId)}"`) : btn("btn-primary btn-sm flex-1", "resume", "恢复自动跑")) + btn("btn-ghost btn-sm flex-1", "dismiss", "先跳过"));
  return `<div class="row-card ${critical ? "is-critical" : "is-warn"}"><div class="row-head"><span class="row-title">${esc(item.title)}</span><span class="pill ${critical ? "pill-danger" : "pill-warn"}">${critical ? "必处理" : "待拍板"}</span></div><div class="row-meta">${esc(stripInternalErrorPrefix(item.detail))}</div>${actions}</div>`;
}

export function renderAll(): void {
  const pill = byId<HTMLSpanElement>("engineStatusPill"), sub = byId<HTMLDivElement>("engineSubLabel"), { autopilot: ap, settings: s, daily } = ui;
  const visibleExceptions = ui.connected ? ap.exceptions : ap.exceptions.filter((e) => e.kind !== "auth_expired" && e.id !== "auth:expired");
  const excCount = visibleExceptions.length, envLabel = formatEndpointShortLabel(s.endpointUrl), isLocal = isLocalhostEndpointUrl(s.endpointUrl);
  const setStatus = (t: string, c: string, st: string) => { pill.textContent = t; pill.className = `pill ${c}`; sub.textContent = st; };
  const setTxt = (id: string, text: string) => { const el = document.getElementById(id); if (el) el.textContent = text; };

  if (!ui.connected) setStatus("未登录", "pill-warn", `未连 · ${envLabel}`);
  else if (ap.phase === "paused_captcha" || ap.phase === "paused_circuit_breaker" || ap.phase === "paused_auth_expired") setStatus(ap.phase === "paused_auth_expired" ? "登录失效" : "已暂停", "pill-danger", ap.phase === "paused_auth_expired" ? "待重新登录恢复" : ap.phase === "paused_circuit_breaker" ? "连续拦截已熔断暂停" : "遇验证已安全暂停");
  else if (ap.running) setStatus(ap.phase === "awaiting_confirm" ? "待确认" : "执行中", "pill-ok", ap.currentTaskText);
  else if (excCount > 0) setStatus(`${excCount} 项待处理`, "pill-warn", `每 ${s.orderSyncIntervalMin} 分钟自动守护`);
  else setStatus(s.autopilotEnabled ? "自动运行中" : "已暂停定时", s.autopilotEnabled ? "pill-ok" : "pill-muted", s.autopilotEnabled ? `每 ${s.orderSyncIntervalMin} 分钟自动守护` : "定时守护已暂停");

  document.getElementById("quickLoginCard")?.classList.toggle("hidden", ui.connected);
  document.getElementById("btnQuickLocalLogin")?.classList.toggle("hidden", !isLocal);
  setTxt("quickBackendBadge", envLabel); setTxt("settingsConnLabel", envLabel);
  setTxt("quickLoginHint", isLocal ? "当前连接本机联调后台，点下方绿钮直接免密连通。" : "总控台点「插件一键配对」可直连；或输一次口令开启 30 天免重登。");
  const connBadge = document.getElementById("settingsConnBadge");
  if (connBadge) { connBadge.textContent = ui.connected ? "已连接" : "未连接"; connBadge.className = `pill ${ui.connected ? "pill-ok" : "pill-warn"}`; }

  byId<HTMLDivElement>("exceptionEmptyBar").classList.toggle("hidden", !ui.connected || excCount > 0);
  byId<HTMLDivElement>("exceptionInboxCard").classList.toggle("hidden", excCount === 0);
  if (excCount > 0) { byId<HTMLHeadingElement>("exceptionInboxTitle").textContent = `需要你处理（${excCount} 件）`; byId<HTMLDivElement>("exceptionList").innerHTML = visibleExceptions.map(renderExceptionCard).join(""); }

  const pc = ap.pendingConfirm;
  byId<HTMLDivElement>("pendingConfirmCard").classList.toggle("hidden", !pc);
  if (pc) {
    const fTxt = pc.estimatedFreightFen !== null ? (pc.packageCount > 1 && pc.maxSinglePackageFreightFen ? `总 ¥${(pc.estimatedFreightFen / 100).toFixed(2)}（单包最高 ¥${(pc.maxSinglePackageFreightFen / 100).toFixed(2)}）` : `¥${(pc.estimatedFreightFen / 100).toFixed(2)}`) : "未出价";
    byId<HTMLDivElement>("pendingConfirmMeta").innerHTML = `<div><strong>${esc(pc.alias)}</strong>（${esc(pc.packageCount)} 包 · 短码 <code>${esc(pc.weaverNo)}</code>）</div><div class="row-meta">快递：${esc(pc.carrierText)} · 预估运费：<strong>${esc(fTxt)}</strong> · 0 退货/退款</div>${pc.riskWarning ? `<div class="alert-banner alert-warn" style="margin-top:6px;">⚠️ ${esc(pc.riskWarning)}</div>` : ""}`;
    byId<HTMLButtonElement>("btnConfirmSubmit").textContent = s.autopilotMode === "assist_fill" ? "已在左侧点完下单，继续下一位 →" : "立即发出并继续下一位 →";
  }

  byId<HTMLInputElement>("chkAutopilotSchedule").checked = s.autopilotEnabled;
  document.querySelectorAll<HTMLButtonElement>("#modeSelector .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === s.autopilotMode));
  byId<HTMLDivElement>("modeDescText").textContent = MODE_DESC[s.autopilotMode];

  const activeGroups = ui.dispatchGroups.filter((g) => (g.unscheduledPackageCount ?? g.packageCount) > 0);
  const remainingPkgs = activeGroups.reduce((sum, g) => sum + (g.unscheduledPackageCount ?? g.packageCount), 0);
  setTxt("metricPending", `${activeGroups.length} 人 / ${remainingPkgs} 包`);
  setTxt("metricOrders", `${daily.ordersSyncedCount} / 拦 ${daily.refundsBlockedCount}`);
  setTxt("metricWaybills", `${daily.shippedWaybillCount} 个`);
  setTxt("metricReconcile", daily.parcelsAt ? `${formatCstHm(daily.parcelsAt)} 已同步 ✓` : `待 ${s.reconcileTimeCst}`);
  setTxt("liveRunLine", ap.running ? ap.currentTaskText : `待命中 · 实时锁定 ${ap.liveRefundedOrderIds.length} 笔退单严禁发件 · ${formatNextScheduleLabel(s.dispatchTimeCst, s.reconcileTimeCst)}`);

  const runBtn = byId<HTMLButtonElement>("btnRunWaveNow");
  runBtn.disabled = ap.running || !ui.connected; runBtn.textContent = ap.running ? "正在执行自动发件…" : "立即跑一轮自动发件";
  byId<HTMLButtonElement>("btnStopWaveNow").classList.toggle("hidden", !ap.running);

  setTxt("logsDrawerSummary", `查看运行日志（${ap.recentLogs.length} 条）`);
  const logsToShow = ui.showAllLogs ? ap.recentLogs : ap.recentLogs.slice(0, 8);
  byId<HTMLDivElement>("autopilotLogList").innerHTML = logsToShow.length
    ? logsToShow.map((l) => `<div class="log-row lvl-${esc(SAFE_LEVELS.has(l.level) ? l.level : "info")}"><span class="log-tag">[${esc(formatCstHm(l.ts))} ${esc(l.layer)}]</span><span>${esc(l.text)}</span></div>`).join("")
    : `<div class="empty">暂无运行记录。</div>`;
  const toggleBtn = document.getElementById("btnToggleAllLogs");
  if (toggleBtn) { toggleBtn.classList.toggle("hidden", ap.recentLogs.length <= 8); toggleBtn.textContent = ui.showAllLogs ? "仅看最近 8 条" : `展开全部 ${ap.recentLogs.length} 条`; }
}
