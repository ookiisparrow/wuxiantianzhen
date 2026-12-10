export const WORKSTATION_HTTP = "http://127.0.0.1:3881";
export const WORKSTATION_WS = "ws://127.0.0.1:3881";
export const JWT_SESSION_KEY = "wxtz_admin_jwt_v2";
export const CLOUD_JWT_SESSION_KEY = "wxtz_admin_cloud_jwt_v2";
export const ENDPOINT_SESSION_KEY = "wxtz_admin_endpoint_v2";
export const DB_MODE_STORAGE_KEY = "wxtz_admin_db_mode_v1";
export const WS_TOKEN_STORAGE_KEY = "wxtz_ws_token";
export const DEFAULT_CLOUD_API_URL = "https://gengduomi-d2gx44r3jda1fb1c4-1440904924.ap-shanghai.app.tcloudbase.com/wxtz-api";
export const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export const FORBIDDEN_TITLE_WORDS = [
  "公益", "慈善", "助残", "儿童玩具", "婴幼儿玩具",
  "国家级", "世界级", "最高级", "第一品牌", "全网第一", "全网最低", "最便宜", "绝对", "极品", "顶级", "万能", "秒杀全网",
];

export const NAV_TABS = [
  { key: "inbox", lbl: "待处理", group: "待处理", desc: "需要人工点按钮处理的事项与自动运行状态", primary: true, hideXs: false },
  { key: "product", lbl: "产品管理", group: "产品管理", desc: "新建商品、改图解圈数、毛线断色与上架", primary: true, hideXs: false },
  { key: "settings", lbl: "设置", group: "设置", desc: "自动规则、织女与袋码、账单报表、本机与表格、更多设置", primary: true, hideXs: false },
  { key: "cs", lbl: "买家客服", group: "待处理", desc: "买家咨询与退单跟进", primary: false, parentGroup: "inbox" },
  { key: "media", lbl: "毛线色库", group: "产品管理", desc: "12 色毛线断色管理", primary: false, parentGroup: "product" },
  { key: "people", lbl: "织女与袋码", group: "设置", desc: "织女开关、信用与袋码补寄", primary: false, parentGroup: "settings", settingsSection: "weaver" },
  { key: "funnel_cfg", lbl: "新人考题", group: "设置", desc: "招募开关与新人试钩考题", primary: false, parentGroup: "settings", settingsSection: "weaver" },
  { key: "finance", lbl: "账单与报表", group: "设置", desc: "收入概览、配线表与发薪表", primary: false, parentGroup: "settings", settingsSection: "money" },
  { key: "analytics", lbl: "经营复盘", group: "设置", desc: "款式表现与操作记录", primary: false, parentGroup: "settings", settingsSection: "money" },
  { key: "csv", lbl: "导入表格", group: "设置", desc: "手动导入订单、物流与运费表格", primary: false, parentGroup: "settings", settingsSection: "device" },
];

export function getParentNavKey(tab) {
  const item = NAV_TABS.find((t) => !t.sep && t.key === tab);
  return item?.parentGroup || tab;
}

export const STITCH_VIDEOS = [
  { id: "vid_magic_ring", title: "环形起针防松脱（12秒）" },
  { id: "vid_inv_color", title: "隐形换色无阶梯（15秒）" },
  { id: "vid_direct_emb", title: "纯毛线直绣字母居中法（24秒）" },
  { id: "vid_inv_dec", title: "6A 隐形减针无露棉（14秒）" },
  { id: "vid_seam_join", title: "头身无痕缝合技巧（20秒）" },
  { id: "vid_eye_lock", title: "安全眼对称定位法（18秒）" },
];

export const YARN_SWATCH_HEX = {
  "YARN-WHITE-01": "#F7F5EE",
  "YARN-PINK-02": "#F4C2C7",
  "YARN-CREAM-03": "#F6DF98",
  "YARN-TAN-04": "#D2B48C",
  "YARN-RED-05": "#C83B32",
  "YARN-YELLOW-06": "#F5D76E",
  "YARN-GREEN-07": "#B9DFC7",
  "YARN-BLUE-08": "#BDD8EC",
  "YARN-PURPLE-09": "#D1C1E5",
  "YARN-GRAY-10": "#C5CBD4",
  "YARN-BROWN-11": "#8E664C",
  "YARN-BLACK-12": "#23262B",
};

export const DEVICE_TYPE_LABELS = {
  win11_helper: "Win11 电脑助手",
  chrome_ext: "Chrome 飞鸽伴侣",
};

export function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function isSafeImageHref(url) {
  return /^(https?:\/\/|\/(?!\/))/.test(String(url ?? "").trim());
}

export function errMsg(err) {
  return err instanceof Error ? err.message : String(err ?? "未知错误");
}

export function fenToYuan(fen, digits = 2) {
  const num = Number(fen || 0) / 100;
  return num.toFixed(digits);
}

export function fenToInputYuan(fen) {
  const num = Number(fen);
  if (!Number.isFinite(num)) return "0";
  return String(Number((num / 100).toFixed(2)));
}

export function yuanToFenInt(raw, label, { minFen = 0, maxFen = 1_000_000_000 } = {}) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) throw new Error(`「${label}」不能为空`);
  const num = Number(trimmed);
  if (!Number.isFinite(num)) throw new Error(`「${label}」必须为有效数字`);
  const fen = Math.round(num * 100);
  if (fen < minFen) throw new Error(`「${label}」不得小于 ¥${fenToInputYuan(minFen)}`);
  if (fen > maxFen) throw new Error(`「${label}」不得超过 ¥${fenToInputYuan(maxFen)}`);
  return fen;
}

export function parseBoundedInt(raw, label, min, max) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) throw new Error(`「${label}」不能为空`);
  const num = Number(trimmed);
  if (!Number.isFinite(num) || !Number.isInteger(num)) throw new Error(`「${label}」必须为整数`);
  if (num < min || num > max) throw new Error(`「${label}」必须在 ${min} 到 ${max} 之间`);
  return num;
}

export function parseHHMMMinutes(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  return h * 60 + m;
}

export function byteLen(str) {
  let n = 0;
  for (const ch of String(str || "").trim()) n += (ch.codePointAt(0) || 0) <= 0x7f ? 1 : 2;
  return n;
}

export function formatCstDateTime(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return "—";
  const d = new Date(num + 8 * 3600_000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function formatCstHHMM(ms = Date.now()) {
  const d = new Date(Number(ms) + 8 * 3600_000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

export function decodeJwtSubject(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return "";
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const parsed = JSON.parse(decodeURIComponent(escape(atob(padded))));
    return typeof parsed?.sub === "string" ? parsed.sub : "";
  } catch {
    return "";
  }
}

export function looksLikeJwt(s) {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(String(s || "").trim());
}

export function isValidHttpUrl(s) {
  try {
    const u = new URL(String(s || "").trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function localStorageGet(k) {
  try { return localStorage.getItem(k) || ""; } catch { return ""; }
}

export function localStorageSet(k, v) {
  try {
    if (v) localStorage.setItem(k, v);
    else localStorage.removeItem(k);
  } catch {}
}

export function storageGet(k) {
  try { return sessionStorage.getItem(k) || localStorage.getItem(k) || ""; } catch { return ""; }
}

export function storageSet(k, v) {
  try {
    if (v) { sessionStorage.setItem(k, v); localStorage.setItem(k, v); }
    else { sessionStorage.removeItem(k); localStorage.removeItem(k); }
  } catch {}
}

export async function copyTextSafe(text) {
  const str = String(text ?? "");
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = str;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function downloadTextFile(filename, content) {
  const url = URL.createObjectURL(new Blob(["\uFEFF" + content], { type: "text/csv;charset=utf-8;" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function downloadBlobFile(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function encodePairingCode(url, data) {
  const rawJson = JSON.stringify({
    e: url,
    d: data.deviceId,
    r: data.refreshToken,
    ...(data.token ? { t: data.token } : {}),
    ...(typeof data.expiresAt === "number" ? { x: data.expiresAt } : {}),
    ...(typeof data.refreshExpiresAt === "number" ? { rx: data.refreshExpiresAt } : {}),
  });
  const b64 = btoa(unescape(encodeURIComponent(rawJson))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `wxtz-pair:${b64}`;
}

export function pushPairingCodeToExtension(pairingCode, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const requestId = `pair_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      window.removeEventListener("message", onMsg);
      clearTimeout(timer);
      resolve(res);
    };
    const onMsg = (ev) => {
      if (ev.source !== window) return;
      const d = ev.data;
      if (!d || d.type !== "WXTZ_COPILOT_PAIR_RESULT") return;
      if (d.requestId && d.requestId !== requestId) return;
      finish({
        bridged: true,
        ok: Boolean(d.ok),
        pendingConfirmation: Boolean(d.pendingConfirmation),
        error: d.error,
      });
    };
    const timer = setTimeout(() => finish({ bridged: false, ok: false }), timeoutMs);
    window.addEventListener("message", onMsg);
    window.postMessage({ type: "WXTZ_COPILOT_PAIR_PUSH", pairingCode, requestId }, window.location.origin);
  });
}

export function defaultProdDraft() {
  return {
    title: "原创手工钩织毛线小挂件包包挂饰",
    skuCode: "TZ-MOMO-01",
    patternId: "pat_sasa_01",
    shipMode: "presale_5",
    standardMin: 90,
    priceYuan: 58,
    craftFeeYuan: 28,
    yarnPoolYuan: 4.0,
    wasteRateBp: 1000,
    shipShareYuan: 3,
    accessoryYuan: 1.8,
    enableCustom: true,
    customExtraYuan: 10,
    customCraftBonusYuan: 5.0,
    isZeroProfitSku: false,
    isCreatorCollab: false,
    creatorName: "",
    royaltyYuan: 0,
    trafficPct: 0,
    qcOwner: "reviewer_or_admin",
    douyinTemplateId: "3858030749064233873",
    leafCategoryId: "1000005698",
    publishMode: "save_draft",
    selectedYarns: { "YARN-WHITE-01": 20 },
    activePartIdx: 0,
    parts: [
      {
        name: "头部",
        rounds: [
          { r: "R1", text: "奶白线环形起针 6 短针（6X）", sts: 6, note: "拉紧不留洞", videoId: "vid_magic_ring" },
          { r: "R2", text: "每针加针，共 6 组（6V）", sts: 12, note: "手劲均匀", videoId: "" },
        ],
      },
    ],
    curPreviewRound: 0,
  };
}

export const STATE = {
  endpointUrl: storageGet(ENDPOINT_SESSION_KEY),
  adminToken: storageGet(JWT_SESSION_KEY),
  localDevApiUrl: "",
  localDevAdminToken: "",
  cloudApiUrl: DEFAULT_CLOUD_API_URL,
  workstationToken: localStorageGet(WS_TOKEN_STORAGE_KEY),
  authEpoch: 0,
  adminUser: "",
  tab: "inbox",
  busy: false,

  // Workstation WebSocket live state
  wsOnline: false,
  wsSnapshot: null,
  wsRiskIncidents: [],
  wsRiskIncidentsLoading: false,
  selfCheckRunning: false,
  selfCheckReport: null,
  selfCheckError: "",
  autoSelfCheckTriggered: false,
  showWeaverRows: false,
  mode: "confirm", // assist | confirm | full

  // Cloud hydrated datasets
  overview: null,
  settings: null,
  health: null,
  deadLetters: [],
  studioAssets: { patterns: [], styles: [], products: [], yarns: [] },
  weavers: [],
  d1SlotsUsed: 0,
  d2SlotsUsed: 0,
  reviewers: [],
  recruitState: {
    passPercentile: 30,
    regionGates: [
      { key: "jzh", name: "江浙沪核心区（浙 / 苏 / 沪）", open: true },
      { key: "south_central", name: "次圈省市（皖 / 鲁 / 闽 / 粤）", open: false },
      { key: "national", name: "全国其余省份（候补静默排队）", open: false },
    ],
    quizBank: [],
    waitingByRegion: { jzh: [], south_central: [], national: [] },
  },
  analytics: { styleMetrics: [], excessStock: { weaverExcessQty: 0, returnStationQty: 0, totalQty: 0 }, auditLogs: [] },
  tickets: [],

  // Inbox state
  tasks: [],
  resolvedToday: [],
  selectedId: "",
  inboxFilter: "all",
  manualMenuOpen: false,
  lastUndo: null,
  rejectChips: new Set(),
  kitTrackingById: {},
  kitTrackErrorById: {},
  pickupChoices: new Map(),

  // Spotlight search & drawers
  spotlightQuery: "",
  spotlightLookupCard: null,
  activeDrawerWeaverId: "",
  settingsSection: "auto", // auto | weaver | money | device | more
  prodNameError: "",
  prodDraftSavedAt: 0,
  prodDraftRestored: false,

  // CS desk state
  csViewMode: "tickets",
  aftersaleFilter: "all",
  csFilter: "all",
  csSelectedId: "",
  csDraft: "",
  csLookupCard: null,

  // Product studio state
  activeProdKey: "",
  previewRole: "weaver",
  prod: defaultProdDraft(),
  vidPickTarget: null,

  // People & Reviewer state
  peopleSearch: "",
  peoplePoolFilter: "all",
  peoplePage: 1,
  peoplePageSize: 25,
  editingReviewerId: null,
  lastDeletePreflight: null,

  // Finance & Yarn state
  yarnWeekKey: "2026W48",
  activeSettleBatchId: "",
  settleFailedMap: new Map(),

  // CSV 4-hop state
  csvOrderRows: [],
  csvRefundRows: undefined,
  csvClosedRefundExternalIds: [],
  csvZeroRefund: false,
  csvAutoDispatchNow: false,
  csvOrderFileName: "",
  csvRefundFileName: "",
  csvStep12Summary: "",
  csvLogRows: [],
  csvLogFileName: "",
  csvStep3Summary: "",
  csvBills: [],
  csvBillFileName: "",
  csvStep4Summary: "",

  // Safe stock modal state
  safeStock: {
    horizonDays: 5,
    sasaWeightPct: 70,
    plan: null,
    pushedSummary: "",
  },

  // Offline ship modal state
  offlineShipWeaverId: "",

  // Settings transient state
  newDeviceType: "win11_helper",
  newDeviceName: "",
  issuedDeviceBanner: null, // { deviceId, pairingCode, label }
  bagBindWeaver: "",
  bagBindQty: 50,
  showLegalEditor: false,
  showAllLowBagQueue: false,

  // Lightbox state
  lbTaskId: "",
  lbPhotoIdx: 0,
  lbCompareRef: false,

  // Live action log
  logs: [],
};

export function addLog(txt) {
  STATE.logs.unshift({ t: formatCstHHMM(Date.now()), txt });
  if (STATE.logs.length > 20) STATE.logs.length = 20;
}

export function isAdminAuthed() {
  return isValidHttpUrl(STATE.endpointUrl) && looksLikeJwt(STATE.adminToken);
}

export function syncAdminUserFromToken() {
  STATE.adminUser = isAdminAuthed() ? (decodeJwtSubject(STATE.adminToken) || "admin") : "";
}

export function resetSensitiveAdminState() {
  lastSyncedCredentialKey = "";
  pendingVisibilitySync = false;
  STATE.adminToken = "";
  STATE.adminUser = "";
  STATE.overview = null;
  STATE.settings = null;
  STATE.health = null;
  STATE.deadLetters = [];
  STATE.studioAssets = { patterns: [], styles: [], products: [], yarns: [] };
  STATE.weavers = [];
  STATE.d1SlotsUsed = 0;
  STATE.d2SlotsUsed = 0;
  STATE.reviewers = [];
  STATE.recruitState = {
    passPercentile: 30,
    regionGates: [
      { key: "jzh", name: "江浙沪核心区（浙 / 苏 / 沪）", open: true },
      { key: "south_central", name: "次圈省市（皖 / 鲁 / 闽 / 粤）", open: false },
      { key: "national", name: "全国其余省份（候补静默排队）", open: false },
    ],
    quizBank: [],
    waitingByRegion: { jzh: [], south_central: [], national: [] },
  };
  STATE.analytics = { styleMetrics: [], excessStock: { weaverExcessQty: 0, returnStationQty: 0, totalQty: 0 }, auditLogs: [] };
  STATE.tickets = [];
  STATE.tasks = [];
  STATE.resolvedToday = [];
  STATE.selectedId = "";
  STATE.rejectChips.clear();
  STATE.kitTrackingById = {};
  STATE.kitTrackErrorById = {};
  STATE.pickupChoices.clear();
  STATE.csSelectedId = "";
  STATE.csDraft = "";
  STATE.csLookupCard = null;
  STATE.activeSettleBatchId = "";
  STATE.settleFailedMap.clear();
  STATE.csvOrderRows = [];
  STATE.csvRefundRows = undefined;
  STATE.csvClosedRefundExternalIds = [];
  STATE.csvOrderFileName = "";
  STATE.csvRefundFileName = "";
  STATE.csvStep12Summary = "";
  STATE.csvLogRows = [];
  STATE.csvLogFileName = "";
  STATE.csvStep3Summary = "";
  STATE.csvBills = [];
  STATE.csvBillFileName = "";
  STATE.csvStep4Summary = "";
  STATE.safeStock.plan = null;
  STATE.safeStock.pushedSummary = "";
  STATE.issuedDeviceBanner = null;
  STATE.lastDeletePreflight = null;
  STATE.wsRiskIncidents = [];
  STATE.wsRiskIncidentsLoading = false;
  STATE.logs = [];
}

const AUTH_FAILURE_CODES = new Set(["UNAUTHORIZED", "AUTH_EXPIRED", "TOKEN_EXPIRED"]);
const AUTH_FAILURE_MSG_RE =
  /未登录|登录已过期|登录状态已失效|令牌无效|JWT|已吊销|缺少.*登录凭证|管理凭证已失效|凭证无效|凭证签名|凭证格式|凭证头部|凭证长度|请重新登录/i;

export function isAuthFailureResponse(json) {
  const code = String(json?.code || "");
  if (AUTH_FAILURE_CODES.has(code)) return true;
  if (code === "FORBIDDEN") return AUTH_FAILURE_MSG_RE.test(String(json?.message || ""));
  return false;
}

export function workstationHeaders(extra = {}) {
  const tok = String(STATE.workstationToken || "").trim();
  return {
    ...(tok ? { "X-Workstation-Token": tok } : {}),
    ...extra,
  };
}

export function buildWorkstationWsUrl() {
  const tok = String(STATE.workstationToken || "").trim();
  return tok ? `${WORKSTATION_WS}?token=${encodeURIComponent(tok)}` : WORKSTATION_WS;
}

async function parseJsonResponse(res) {
  const raw = await res.text();
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`[HTTP_${res.status}] 后台返回非 JSON 响应：${raw.slice(0, 140)}`);
  }
}

export async function callAdmin(action, payload = {}, opts = {}) {
  const url = String(STATE.endpointUrl || "").trim();
  if (!url) throw new Error("请先在登录弹窗填写后台 HTTP 地址");
  const token = opts.skipAuth ? "" : String(STATE.adminToken || "").trim();
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const signal =
    opts.signal ??
    (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ action, ...(opts.skipAuth ? {} : { adminToken: token }), payload }),
    ...(signal ? { signal } : {}),
  });
  const json = await parseJsonResponse(res);
  if (!json.ok) {
    if (token && isAuthFailureResponse(json)) {
      STATE.authEpoch++;
      resetSensitiveAdminState();
      storageSet(JWT_SESSION_KEY, "");
      syncAdminUserFromToken();
    }
    throw new Error(`[${json.code || "ERROR"}] ${json.message || "后台请求失败"}`);
  }
  return json.data;
}

export function formatWorkstationError(err) {
  const raw = errMsg(err);
  if (/Failed to fetch|NetworkError|Load failed|ECONNREFUSED|fetch failed/i.test(raw)) {
    return "本机电脑助手未启动（请在终端运行 npm run workstation）";
  }
  return raw;
}

export function isLoopbackOriginPage() {
  return typeof location !== "undefined" && location.protocol === "http:" && /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(location.hostname);
}

export function getActiveDbMode() {
  if (!isLoopbackOriginPage()) return "cloud";
  const ep = String(STATE.endpointUrl || "").trim();
  if (!ep) return "local";
  const localRef = STATE.localDevApiUrl || (typeof location !== "undefined" ? `${location.origin}/wxtz-api` : "http://127.0.0.1:3880/wxtz-api");
  return isEquivalentLoopbackApi(ep, localRef) ? "local" : "cloud";
}

export async function refreshLoopbackWorkstationToken(force = false) {
  const localBearer = String(STATE.localDevAdminToken || STATE.adminToken || "").trim();
  if (!isLoopbackOriginPage() || !localBearer) return "";
  if (!force && STATE.workstationToken) return STATE.workstationToken;
  try {
    const wsTokRes = await fetch("/__dev/workstation-token", {
      headers: { Authorization: `Bearer ${localBearer}` },
    });
    if (wsTokRes.ok) {
      const tokInfo = await wsTokRes.json();
      if (typeof tokInfo?.token === "string" && tokInfo.token.trim()) {
        STATE.workstationToken = tokInfo.token.trim();
        localStorageSet(WS_TOKEN_STORAGE_KEY, STATE.workstationToken);
        return STATE.workstationToken;
      }
    }
  } catch {}
  return "";
}

export async function callWorkstation(route, body, reqOpts = {}) {
  const headers = workstationHeaders(body !== undefined ? { "Content-Type": "application/json" } : {});
  const timeoutMs = reqOpts.timeoutMs ?? 15_000;
  const signal =
    reqOpts.signal ??
    (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined);
  const opts = body !== undefined
    ? { method: "POST", headers, body: JSON.stringify(body), ...(signal ? { signal } : {}) }
    : { method: "GET", headers, ...(signal ? { signal } : {}) };
  let res;
  try {
    res = await fetch(`${WORKSTATION_HTTP}${route}`, opts);
  } catch (err) {
    throw new Error(formatWorkstationError(err));
  }
  if ((res.status === 401 || res.status === 403) && !reqOpts._retried && isLoopbackOriginPage() && isAdminAuthed()) {
    STATE.workstationToken = "";
    localStorageSet(WS_TOKEN_STORAGE_KEY, "");
    const refreshed = await refreshLoopbackWorkstationToken(true);
    if (refreshed) return callWorkstation(route, body, { ...reqOpts, _retried: true });
  }
  const json = await parseJsonResponse(res);
  if (!json.ok) throw new Error(json.message || "本机工作站调用失败");
  return json.data;
}

let lastSyncedCredentialKey = "";
let pendingVisibilitySync = false;
let visibilityListenerBound = false;

function ensureVisibilitySyncListener() {
  if (visibilityListenerBound || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  visibilityListenerBound = true;
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && pendingVisibilitySync && STATE.wsOnline && isAdminAuthed()) {
      pendingVisibilitySync = false;
      void syncCredentialsToWorkstation();
    }
  });
}

export async function syncCredentialsToWorkstation(force = false) {
  if (!STATE.wsOnline || !isAdminAuthed()) return false;
  const isForce = force === true || Boolean(force?.force);
  const credKey = `${STATE.endpointUrl}|${STATE.adminToken}`;
  if (!isForce && credKey === lastSyncedCredentialKey) return false;
  pendingVisibilitySync = false;
  try {
    await callWorkstation("/api/workstation/config", {
      cloudEndpointUrl: STATE.endpointUrl,
      cloudAdminToken: STATE.adminToken,
    });
    lastSyncedCredentialKey = credKey;
    STATE.wsSyncWarning = "";
    return true;
  } catch (err) {
    STATE.wsSyncWarning = errMsg(err);
    console.warn("[admin] syncCredentialsToWorkstation failed:", STATE.wsSyncWarning);
    return false;
  }
}

const WS_BACKOFF_STEPS_MS = [4000, 8000, 15000];
let wsConn = null;
let wsReconnectTimer = null;
let wsReconnectStep = 0;

export function connectWorkstationWs(onUpdate, opts = {}) {
  if (typeof WebSocket === "undefined") return { started: false, reason: "unsupported" };
  if (opts?.forceReconnect) {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    wsReconnectStep = 0;
    if (wsConn) {
      const prev = wsConn;
      wsConn = null;
      STATE.wsOnline = false;
      try { prev.close(); } catch {}
    }
  } else if (wsConn && (wsConn.readyState === WebSocket.OPEN || wsConn.readyState === WebSocket.CONNECTING)) {
    return { started: true, reason: wsConn.readyState === WebSocket.OPEN ? "already_open" : "connecting" };
  }
  try {
    const ws = new WebSocket(buildWorkstationWsUrl());
    wsConn = ws;
    ws.addEventListener("open", () => {
      if (wsConn !== ws) return;
      wsReconnectStep = 0;
      STATE.wsOnline = true;
      addLog("本机电脑助手 WebSocket 已连接在线");
      if (typeof document !== "undefined" && document.hidden === true) {
        pendingVisibilitySync = true;
        ensureVisibilitySyncListener();
      } else {
        pendingVisibilitySync = false;
        void syncCredentialsToWorkstation();
      }
      onUpdate?.();
    });
    ws.addEventListener("message", (ev) => {
      if (wsConn !== ws) return;
      try {
        const msg = JSON.parse(String(ev.data || "{}"));
        if (msg.type === "workstation_state" && msg.data) {
          STATE.wsSnapshot = msg.data;
          if (msg.data.lastSelfCheck) STATE.selfCheckReport = msg.data.lastSelfCheck;
          const m = msg.data.config?.autopilotMode;
          if (m === "assist_fill") STATE.mode = "assist";
          else if (m === "full_auto") STATE.mode = "full";
          else if (m === "confirm_once") STATE.mode = "confirm";
          onUpdate?.();
        }
      } catch {}
    });
    ws.addEventListener("close", () => {
      if (wsConn !== ws) return;
      wsConn = null;
      const wasOnline = STATE.wsOnline;
      STATE.wsOnline = false;
      if (wasOnline) {
        addLog("本机电脑助手连接已断开，自动切入离线兜底态");
        onUpdate?.();
      }
      if (!wsReconnectTimer) {
        const baseMs = WS_BACKOFF_STEPS_MS[Math.min(wsReconnectStep, WS_BACKOFF_STEPS_MS.length - 1)];
        wsReconnectStep = Math.min(wsReconnectStep + 1, WS_BACKOFF_STEPS_MS.length - 1);
        const jitterMs = baseMs + Math.floor(Math.random() * Math.round(baseMs * 0.25));
        wsReconnectTimer = setTimeout(() => {
          wsReconnectTimer = null;
          connectWorkstationWs(onUpdate);
        }, jitterMs);
      }
    });
    ws.addEventListener("error", () => {
      try { ws.close(); } catch {}
    });
    return { started: true, reason: "connecting" };
  } catch (err) {
    STATE.wsOnline = false;
    return { started: false, reason: location.protocol === "https:" ? "mixed_content" : "error", error: errMsg(err) };
  }
}

function isEquivalentLoopbackApi(configuredUrl, sameOriginApi) {
  if (!configuredUrl || configuredUrl === sameOriginApi) return true;
  try {
    const a = new URL(configuredUrl);
    const b = new URL(sameOriginApi);
    const isLoopHost = (h) => h === "127.0.0.1" || h === "localhost" || h === "[::1]";
    return a.protocol === b.protocol && a.port === b.port && a.pathname === b.pathname && isLoopHost(a.hostname) && isLoopHost(b.hostname);
  } catch {
    return false;
  }
}

export async function bootstrapEndpoint() {
  syncAdminUserFromToken();
  if (location.hostname.endsWith(".tcloudbaseapp.com")) {
    if (!STATE.endpointUrl) {
      const hostPrefix = location.hostname.replace(/\.tcloudbaseapp\.com$/, "");
      STATE.endpointUrl = `https://${hostPrefix}.ap-shanghai.app.tcloudbase.com/wxtz-api`;
      storageSet(ENDPOINT_SESSION_KEY, STATE.endpointUrl);
    }
    syncAdminUserFromToken();
    return;
  }
  const sameOriginApi = `${location.origin}/wxtz-api`;
  if (location.protocol === "http:") {
    try {
      const res = await fetch("/__dev/bootstrap");
      if (res.ok) {
        const info = await res.json();
        if (info?.mode === "local-dev" && info.apiUrl) {
          STATE.localDevApiUrl = info.apiUrl;
          if (info.adminToken) STATE.localDevAdminToken = info.adminToken;
          if (typeof info.cloudApiUrl === "string" && isValidHttpUrl(info.cloudApiUrl)) {
            STATE.cloudApiUrl = info.cloudApiUrl;
          }
        }
      }
    } catch {}
  }

  const savedMode = localStorageGet(DB_MODE_STORAGE_KEY);
  const currentIsLoopback = !STATE.endpointUrl || isEquivalentLoopbackApi(STATE.endpointUrl, STATE.localDevApiUrl || sameOriginApi);
  if (savedMode === "cloud" && (!STATE.endpointUrl || !isAdminAuthed() || currentIsLoopback)) {
    const targetCloud = STATE.cloudApiUrl || DEFAULT_CLOUD_API_URL;
    STATE.endpointUrl = targetCloud;
    storageSet(ENDPOINT_SESSION_KEY, targetCloud);
    const cachedCloudJwt = storageGet(CLOUD_JWT_SESSION_KEY);
    STATE.adminToken = cachedCloudJwt || (currentIsLoopback ? "" : STATE.adminToken);
    storageSet(JWT_SESSION_KEY, STATE.adminToken);
    syncAdminUserFromToken();
  } else if (STATE.localDevApiUrl && STATE.localDevAdminToken && currentIsLoopback) {
    STATE.endpointUrl = STATE.localDevApiUrl;
    STATE.adminToken = STATE.localDevAdminToken;
    storageSet(ENDPOINT_SESSION_KEY, STATE.localDevApiUrl);
    storageSet(JWT_SESSION_KEY, STATE.localDevAdminToken);
    syncAdminUserFromToken();
  }

  if (isLoopbackOriginPage() && (STATE.localDevAdminToken || isAdminAuthed())) {
    await refreshLoopbackWorkstationToken(true);
  }
}

function collectReviewPhotoObjects(r) {
  const seen = new Set();
  const raw = [
    ...(Array.isArray(r?.photoUrls) ? r.photoUrls : r?.photoUrls && typeof r.photoUrls === "object" ? Object.values(r.photoUrls) : []),
    r?.photoSlots?.frontOnScaleCard,
    r?.photoSlots?.sidePlumpness,
    ...(Array.isArray(r?.photoFileIds) ? r.photoFileIds : []),
  ];
  const urls = raw.map((u) => String(u ?? "").trim()).filter((s) => s && !seen.has(s) && seen.add(s));
  const labels = ["正面照", "侧面照", "细节图 3", "细节图 4"];
  if (urls.length === 0) {
    return [
      { label: "正面照", url: "", cap: "该审照单未附带外链图，可核对包裹信息后直接拍板", refTitle: "SKU 正面标准参考图", refCap: "基准：五官对称、比例饱满、收口齐平" },
    ];
  }
  return urls.slice(0, 4).map((u, idx) => ({
    label: labels[idx] || `照片 ${idx + 1}`,
    url: isSafeImageHref(u) ? u : "",
    cap: isSafeImageHref(u) ? `${labels[idx] || "成品实拍"}（点击放大查细节）` : `文件ID：${u.slice(0, 36)}`,
    refTitle: `${labels[idx] || "SKU"} 标准参考图`,
    refCap: idx === 0 ? "基准：五官对称度、直绣清晰度、整体比例" : "基准：侧面饱满度、收口平整无露棉",
  }));
}

export function buildInboxTasksFromOverview(ov) {
  if (!ov) return [];
  const tasks = [];

  for (const c of ov.aftersaleCases || []) {
    const extTxt = (c.externalOrderIds || []).slice(0, 2).join(" / ") || c.packageId;
    const contactLine = [
      c.trackingNo ? `单号 ${c.trackingNo}` : "",
      c.courierName ? `快递员 ${c.courierName}` : "",
      c.courierPhone || "",
      c.stationPhone ? `网点 ${c.stationPhone}` : "",
    ].filter(Boolean).join(" · ");
    const pkgStatusLabel = {
      pending_dispatch: "待排单",
      offered: "待织女接单",
      making: "制作中",
      photo_review: "待审核照片",
      ready_to_ship: "待发货",
      shipped: "已发货",
      signed: "已签收",
      manual_hold: "待人工改派",
    }[c.status] || c.status;
    const stateSpec = {
      pending_review: {
        urgency: "高 · 待审退单冻结",
        badgeClass: "b-warn",
        kicker: "待审冻结",
        title: `待审售后 ${extTxt} · ${c.skuSummary || "订单包裹"}`,
        sub: `当前${pkgStatusLabel}（已自动冻结派单与寄件）。${c.aftersaleNote || "可在飞鸽沟通挽留，买家撤回后自动解冻，或直接点确认已退单。"}`,
        addrLabel: "无敏飞鸽挽留/进度举证话术",
        addrSmartText: c.safeProofText || `订单 ${extTxt} 正在手工制作中`,
        primaryLabel: "确认已退单（按阶段止损）",
        secondaryLabel: "买家已撤回 / 解除冻结",
        hasStationReturnBtn: false,
      },
      cancel_pickup_pending: {
        urgency: "高 · 待撤在线寄件",
        badgeClass: "b-err",
        kicker: "待撤快递",
        title: `撤回预约寄件 ${extTxt} · ${c.skuSummary || c.packageId}`,
        sub: `助手会自动前往抖店「已寄件」取消寄件；如已手动取消或确认未揽收，可直接点确认转余货。${c.aftersaleNote ? `备注：${c.aftersaleNote}` : ""}`,
        addrLabel: "在线寄件单号与网点信息",
        addrSmartText: contactLine || c.packageId,
        primaryLabel: "确认已取消寄件（转余货）",
        secondaryLabel: "已被揽收 → 升格在途拦截",
        hasStationReturnBtn: false,
      },
      in_transit_intercept: {
        urgency: "高 · 在途拦截止损",
        badgeClass: "b-err",
        kicker: "在途拦截",
        title: `在途快递拦截 ${extTxt} · ${c.skuSummary || c.packageId}`,
        sub: `7 天自动结算已立即冻结。请联系快递网点拦截原路退回织女家或改退平台站点，避免人财两空。${c.aftersaleNote ? `备注：${c.aftersaleNote}` : ""}`,
        addrLabel: "在途运单号与快递联系方式",
        addrSmartText: contactLine || c.packageId,
        primaryLabel: "拦截退回织女余货（100%保留）",
        secondaryLabel: "拦截失败 → 转签收退货",
        hasStationReturnBtn: true,
      },
      signed_return_pending: {
        urgency: "中 · 签收7天退货",
        badgeClass: "b-warn",
        kicker: "签收退货",
        title: `签收退货跟进 ${extTxt} · ${c.skuSummary || c.packageId}`,
        sub: `7 天自动结算已冻结。请等待买家寄回平台退货站点，验收到站后一键发 50% 预付工价并入库重售。${c.aftersaleNote ? `备注：${c.aftersaleNote}` : ""}`,
        addrLabel: "退回物流单号 / 原运单信息",
        addrSmartText: [c.aftersaleReturnTrackingNo ? `退回单号 ${c.aftersaleReturnTrackingNo}` : "", contactLine].filter(Boolean).join(" · ") || c.packageId,
        primaryLabel: "退货已到站（先付 50% 工价）",
        secondaryLabel: "稍后处理",
        hasStationReturnBtn: false,
      },
    }[c.aftersaleState];
    if (!stateSpec) continue;
    tasks.push({
      id: `as:${c.packageId}`,
      kind: "aftersale",
      cat: "urgent",
      ...stateSpec,
      batchable: false,
      done: false,
      doneText: "",
      raw: c,
    });
  }

  for (const rf of ov.pendingRefunds || []) {
    tasks.push({
      id: `mprf:${rf._id}`,
      kind: "mp_refund",
      cat: "urgent",
      urgency: "高 · 小程序退款",
      badgeClass: "b-err",
      kicker: "退款申请",
      title: `买家申请退款 · ¥${fenToYuan(rf.amountFen || 0)}`,
      sub: `${rf.reason || "买家发起退款申请"}`,
      primaryLabel: "同意退款",
      secondaryLabel: "驳回退款",
      batchable: false,
      done: false,
      doneText: "",
      raw: rf,
    });
  }

  for (const r of ov.escalatedReviews || []) {
    const isTrial = String(r._id || "").includes("trial") || String(r.scene || "").includes("trial") || String(r.targetId || "").startsWith("funnel_");
    const weaverName = r.weaverName || r.weaverNo || "";
    const skuText = [r.skuName || r.skuCode].filter(Boolean).join(" · ") || (isTrial ? "新人试钩照片" : "成品照片");
    const photos = collectReviewPhotoObjects(r);
    tasks.push({
      id: `rev:${r._id}`,
      kind: "review",
      cat: "urgent",
      urgency: "高 · 超时审照",
      badgeClass: "b-err",
      kicker: "看照片",
      title: weaverName ? `${weaverName} · ${skuText}` : `${skuText} · 待审核`,
      sub: `正面 + 侧面 ${photos.length || 2} 张实拍${r.duplicateFlag ? " · 疑似重复照" : ""}`,
      reviewContext: `单人终判${r.duplicateFlag ? " · 疑似重复图" : ""}`,
      photos,
      rejectChips: ["太松", "偏小", "歪了", "有线头", "脏了"],
      hasRetakeBtn: true,
      primaryLabel: "通过",
      secondaryLabel: "退回重钩",
      batchable: false,
      done: false,
      doneText: "",
      raw: r,
    });
  }

  for (const w of ov.doudianAddressTodos || []) {
    if (w.doudianAddrSyncState === "cold_evicted") continue;
    const isDirty = w.doudianAddrSyncState === "dirty_addr_changed";
    const missingSendAddr = !w.address;
    const who = w.realName || w.doudianAddressAlias || w.weaverNo || "织女";
    tasks.push({
      id: `addr:${w.userId}`,
      kind: "address_sync",
      cat: isDirty ? "urgent" : "funnel",
      urgency: isDirty ? "高 · 改址" : "待录地址",
      badgeClass: isDirty ? "b-err" : "b-warn",
      kicker: "改地址",
      title: isDirty ? `${who}换了收货地址，抖店里还没改` : `${who}还没录进抖店地址库`,
      sub: w.smartFillLine || "在抖店地址库保存后点确认，系统会自动接着发",
      addrLabel: missingSendAddr ? "地址备注" : "智能地址",
      addrSmartText: w.smartFillLine || w.doudianAddressAlias || w.weaverNo || w.userId,
      missingSendAddr,
      primaryLabel: "确认已填好",
      secondaryLabel: "暂不启用",
      batchable: false,
      done: false,
      doneText: "",
      raw: w,
    });
  }

  for (const p of ov.manualHoldPackages || []) {
    tasks.push({
      id: `hold:${p._id}`,
      kind: "manual_hold",
      cat: "urgent",
      urgency: "中 · 换人制作",
      badgeClass: "b-warn",
      kicker: "换人做",
      title: `包裹需要改派给其他织女（${(p.orderIds || []).length || 1} 笔订单）`,
      sub: "点击后重新放回排单池，自动分给空闲织女",
      primaryLabel: "改派其他人",
      secondaryLabel: "稍后处理",
      batchable: true,
      done: false,
      doneText: "",
      raw: p,
    });
  }

  const stageMeta = {
    apply_entry: { step: "旧作初筛", kicker: "新人审核", primary: "通过，发试钩图解", secondary: "稍后处理" },
    trial_make: { step: "试钩审照", kicker: "新人审核", primary: "通过，发寄样地址", secondary: "稍后处理" },
    sample_inspect: { step: "实物验收", kicker: "新人验收", primary: "实物合格，发签约", secondary: "不通过" },
    wait_capacity: { step: "等候放行", kicker: "新人排队", primary: "放行签约", secondary: "稍后处理" },
    pending_contract: { step: "待开通", kicker: "新人开通", primary: "确认开通", secondary: "稍后处理" },
  };
  for (const f of ov.funnelCandidates || []) {
    const m = stageMeta[f.stage] || stageMeta.pending_contract;
    const savedPickup = STATE.pickupChoices.get(f.userId) || (f.sampleShippingMode === "self_dropoff" ? "self_dropoff" : "auto_pickup");
    const who = f.realName || f.nickname || f.weaverNo || "新织女";
    tasks.push({
      id: `funnel:${f.userId}:${f.stage}`,
      kind: "funnel",
      cat: "funnel",
      urgency: m.step,
      badgeClass: "b-brand",
      kicker: m.kicker,
      title: `新人 ${who} · ${m.step}`,
      sub: f.sampleTrackingNo ? `寄样快递单号 ${f.sampleTrackingNo}` : "点击确认后自动进入下一步",
      ...(f.stage === "sample_inspect" ? { pickupChoice: savedPickup } : {}),
      primaryLabel: m.primary,
      secondaryLabel: m.secondary,
      batchable: false,
      done: false,
      doneText: "",
      raw: f,
    });
  }

  for (const k of ov.pendingStarterKits || []) {
    const who = [k.realName, k.weaverNo].filter(Boolean).join(" · ") || "新织女";
    tasks.push({
      id: `kit:${k.userId}`,
      kind: "starter_kit",
      cat: "funnel",
      urgency: "寄开工包",
      badgeClass: "b-brand",
      kicker: "寄新手包",
      title: `${who} · 待寄袋码与新手包`,
      sub: k.smartAddr || "复制地址寄出后，填入快递单号点确认",
      addrLabel: "收件地址",
      addrSmartText: k.smartAddr || "",
      inputDefault: "",
      primaryLabel: "确认已寄出",
      secondaryLabel: "稍后处理",
      batchable: false,
      done: false,
      doneText: "",
      raw: k,
    });
  }

  for (const b of ov.openSettlementBatches || []) {
    const bid = b._id || b.batchId || "";
    tasks.push({
      id: `payout:${bid}`,
      kind: "payout",
      cat: "finance",
      urgency: "发工资",
      badgeClass: "b-warn",
      kicker: "发工资",
      title: `工资已算好，${b.payeeCount || 0} 人共 ¥${fenToYuan(b.totalAmountFen || 0)}`,
      sub: "网银汇款完成后点确认入账，有退票可单人勾选剔除",
      requiresHardConfirm: true,
      batchId: bid,
      primaryLabel: "核销并入账",
      secondaryLabel: "下载打款表",
      batchable: false,
      done: false,
      doneText: "",
      raw: b,
    });
  }

  for (const tk of ov.openTickets || []) {
    const content = String(tk.content || tk.title || "");
    const isOrderOrAftersaleAlert = tk.type === "after_sale" || tk.type === "order_issue" || /包裹异常|退单预警|超时/.test(content);
    if (!isOrderOrAftersaleAlert) continue;
    tasks.push({
      id: `tkt:${tk._id}`,
      kind: "ticket_alert",
      cat: "urgent",
      urgency: tk.type === "after_sale" ? "高 · 售后预警" : "中 · 快递异常",
      badgeClass: tk.type === "after_sale" ? "b-err" : "b-warn",
      kicker: tk.type === "after_sale" ? "售后跟进" : "快递异常预警",
      title: content.slice(0, 68) || `异常工单 ${tk._id}`,
      sub: content.length > 68 ? content : "来自抖店包裹/售后自动巡检预警，联系处理后可直接标记办结。",
      primaryLabel: "标记已处理",
      secondaryLabel: "去客服页查看详情",
      batchable: false,
      done: false,
      doneText: "",
      raw: tk,
    });
  }

  for (const pkg of ov.inTransitPackages || []) {
    const pid = pkg.packageId || pkg._id || "";
    if (!pid) continue;
    const ext = pkg.externalOrderIds?.[0] || pkg.externalOrderId || pkg.orderId || pkg.packageId || "";
    tasks.push({
      id: `sign:${pid}`,
      kind: "manual_sign",
      cat: "finance",
      urgency: "跟进 · 在途签收",
      badgeClass: "b-muted",
      kicker: "在途包裹签收",
      title: `在途包裹 ${pkg.trackingNo || ext || pid}`,
      sub: `订单 ${ext || pid} · 如物流已实际签收但抖店未回传，可直接点确认签收解冻织女工价。`,
      primaryLabel: "确认已签收（解冻工价）",
      secondaryLabel: "稍后再看",
      batchable: false,
      done: false,
      doneText: "",
      raw: pkg,
    });
  }

  return tasks;
}

export async function refreshOverview() {
  if (!isAdminAuthed()) return null;
  const epoch = STATE.authEpoch;
  const ov = await callAdmin("admin.overview", {});
  if (epoch !== STATE.authEpoch || !isAdminAuthed()) return null;
  STATE.overview = ov;
  STATE.d1SlotsUsed = ov.d1SlotsUsed ?? STATE.d1SlotsUsed;
  STATE.d2SlotsUsed = ov.d2SlotsUsed ?? STATE.d2SlotsUsed;
  STATE.tasks = buildInboxTasksFromOverview(ov);
  if (!STATE.tasks.some((t) => t.id === STATE.selectedId) && !STATE.resolvedToday.some((t) => t.id === STATE.selectedId)) {
    STATE.selectedId = STATE.tasks[0]?.id || "";
  }
  return ov;
}

export async function loadSettings() {
  if (!isAdminAuthed()) return null;
  const epoch = STATE.authEpoch;
  const snap = await callAdmin("admin.getSettingsSnapshot", {});
  if (epoch !== STATE.authEpoch || !isAdminAuthed()) return null;
  STATE.settings = snap;
  if (!STATE.bagBindWeaver && snap?.bagStickers?.weavers?.[0]) {
    STATE.bagBindWeaver = snap.bagStickers.weavers[0].weaverId;
  }
  return snap;
}

export async function loadCatalogStudio() {
  if (!isAdminAuthed()) return null;
  const epoch = STATE.authEpoch;
  const assets = await callAdmin("admin.listCatalogStudioAssets", {});
  if (epoch !== STATE.authEpoch || !isAdminAuthed()) return null;
  STATE.studioAssets = assets || { patterns: [], styles: [], products: [], yarns: [] };
  if (!STATE.activeProdKey && !STATE.prodDraftRestored && STATE.studioAssets.styles.length > 0) {
    loadStyleIntoStudio(STATE.studioAssets.styles[0]._id);
  }
  return assets;
}

export function loadStyleIntoStudio(skuCode) {
  const st = (STATE.studioAssets.styles || []).find((s) => s._id === skuCode);
  if (!st) return;
  const prod = (STATE.studioAssets.products || []).find((p) => p.skuCode === skuCode);
  const pat = (STATE.studioAssets.patterns || []).find((p) => p._id === st.patternId || p.skuCode === skuCode);
  const selectedYarns = {};
  for (const item of st.yarnBom || []) selectedYarns[item.yarnCode] = item.netWeightG;
  if (Object.keys(selectedYarns).length === 0 && STATE.studioAssets.yarns[0]) {
    selectedYarns[STATE.studioAssets.yarns[0]._id] = 20;
  }
  const parts = Array.isArray(pat?.parts) && pat.parts.length > 0
    ? pat.parts.map((pt) => ({
        name: pt.partName || pt.name || "主体",
        rounds: (pt.steps || pt.rounds || []).map((rd, idx) => ({
          r: rd.round || rd.r || `R${rd.rowNo ?? idx + 1}`,
          text: rd.text || rd.instruction || "",
          sts: Number(rd.stitchCount ?? rd.sts ?? 6),
          note: rd.note || rd.tip || "",
          videoId: rd.videoId || "",
        })),
      }))
    : defaultProdDraft().parts;
  const customSku = Array.isArray(prod?.skus)
    ? prod.skus.find((s) => s?.customizable || /-CUST$/i.test(String(s?.skuCode || "")))
    : null;
  const customExtraFen =
    customSku && Number.isFinite(Number(customSku.priceFen)) && Number.isFinite(Number(prod?.priceFen))
      ? Math.max(0, Number(customSku.priceFen) - Number(prod.priceFen))
      : 1000;
  STATE.activeProdKey = skuCode;
  STATE.prodDraftRestored = false;
  STATE.prod = {
    title: prod?.title || st.name || skuCode,
    skuCode: st._id,
    patternId: st.patternId || pat?._id || "pat_sasa_01",
    shipMode: prod?.saleType === "ready_stock" ? "spot_48" : "presale_5",
    standardMin: Number(st.standardMin ?? 90),
    priceYuan: prod ? Number((Number(prod.priceFen) / 100).toFixed(2)) : 58,
    craftFeeYuan: Number((Number(st.craftFeeFen ?? 2800) / 100).toFixed(2)),
    yarnPoolYuan: Number((Number(st.yarnPoolAccrualFen ?? 400) / 100).toFixed(2)),
    wasteRateBp: Number(st.wasteRateBp ?? 1000),
    shipShareYuan: Number((Number(st.weaverShipShareFen ?? 300) / 100).toFixed(2)),
    accessoryYuan: Number((Number(st.extraAccessoryCostFen ?? 0) / 100).toFixed(2)),
    enableCustom: Boolean(prod?.customizable ?? true),
    customExtraYuan: Number((customExtraFen / 100).toFixed(2)),
    customCraftBonusYuan: Number((Number(st.customCraftBonusFen ?? 500) / 100).toFixed(2)),
    isZeroProfitSku: Boolean(st.isZeroProfitSku),
    isCreatorCollab: st.ownerType === "creator",
    creatorName: st.creatorUserId || "",
    royaltyYuan: Number((Number(st.royaltyFen ?? 0) / 100).toFixed(2)),
    trafficPct: Math.round(Number(st.trafficCommissionBp ?? 0) / 100),
    qcOwner: st.qcOwner || "reviewer_or_admin",
    douyinTemplateId: STATE.prod?.douyinTemplateId || "3858030749064233873",
    leafCategoryId: STATE.prod?.leafCategoryId || "1000005698",
    publishMode: "save_draft",
    selectedYarns,
    activePartIdx: 0,
    parts,
    curPreviewRound: 0,
  };
}

export async function loadWeaversAndReviewers() {
  if (!isAdminAuthed()) return;
  const epoch = STATE.authEpoch;
  const [wRes, revRes] = await Promise.all([
    callAdmin("admin.listWeavers", {}),
    callAdmin("admin.listReviewers", {}),
  ]);
  if (epoch !== STATE.authEpoch || !isAdminAuthed()) return;
  STATE.weavers = wRes?.weavers || [];
  STATE.d1SlotsUsed = wRes?.d1SlotsUsed ?? STATE.d1SlotsUsed;
  STATE.d2SlotsUsed = wRes?.d2SlotsUsed ?? STATE.d2SlotsUsed;
  STATE.reviewers = Array.isArray(revRes) ? revRes : [];
}

export async function loadRecruitState() {
  if (!isAdminAuthed()) return;
  const epoch = STATE.authEpoch;
  const res = await callAdmin("admin.getRecruitAdminState", {});
  if (epoch !== STATE.authEpoch || !isAdminAuthed()) return;
  if (res) STATE.recruitState = res;
}

export async function loadAnalytics() {
  if (!isAdminAuthed()) return;
  const epoch = STATE.authEpoch;
  const res = await callAdmin("admin.getAnalyticsSummary", {});
  if (epoch !== STATE.authEpoch || !isAdminAuthed()) return;
  if (res) STATE.analytics = res;
}

export async function loadTickets() {
  if (!isAdminAuthed()) return;
  const epoch = STATE.authEpoch;
  const res = await callAdmin("admin.listTickets", {});
  if (epoch !== STATE.authEpoch || !isAdminAuthed()) return;
  STATE.tickets = Array.isArray(res) ? res : [];
  if (!STATE.tickets.some((t) => t._id === STATE.csSelectedId)) {
    STATE.csSelectedId = STATE.tickets[0]?._id || "";
  }
}

export async function loadWorkstationRiskIncidents(limit = 15) {
  if (!STATE.wsOnline) {
    STATE.wsRiskIncidents = [];
    STATE.wsRiskIncidentsLoading = false;
    return [];
  }
  const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 15)));
  STATE.wsRiskIncidentsLoading = true;
  try {
    const data = await callWorkstation(`/api/workstation/risk-incidents?limit=${safeLimit}`);
    if (!STATE.wsOnline) {
      STATE.wsRiskIncidents = [];
      return [];
    }
    const incidents = Array.isArray(data?.incidents) ? data.incidents : [];
    STATE.wsRiskIncidents = incidents;
    return incidents;
  } catch {
    return STATE.wsRiskIncidents;
  } finally {
    STATE.wsRiskIncidentsLoading = false;
  }
}

export async function runWorkstationSelfCheckApi({ mode = "light", force = false } = {}) {
  if (!STATE.wsOnline) throw new Error("本机电脑助手未连接，请先启动 npm run workstation");
  STATE.selfCheckRunning = true;
  STATE.selfCheckError = "";
  try {
    const report = await callWorkstation("/api/workstation/self-check", {
      mode,
      force,
      ...(STATE.endpointUrl ? { cloudEndpointUrl: STATE.endpointUrl } : {}),
      ...(STATE.adminToken ? { cloudAdminToken: STATE.adminToken } : {}),
    });
    if (report) STATE.selfCheckReport = report;
    return report;
  } catch (err) {
    STATE.selfCheckError = errMsg(err);
    throw err;
  } finally {
    STATE.selfCheckRunning = false;
  }
}

export async function loadSystemHealth() {
  if (!isAdminAuthed()) return;
  const epoch = STATE.authEpoch;
  const errors = [];
  const [healthRes, dlqRes] = await Promise.all([
    callAdmin("admin.systemHealthCheck", {}).catch((err) => {
      errors.push(errMsg(err));
      return null;
    }),
    callAdmin("admin.listDeadLetters", { limit: 30 }).catch((err) => {
      errors.push(errMsg(err));
      return null;
    }),
  ]);
  if (epoch !== STATE.authEpoch || !isAdminAuthed()) return;
  STATE.healthError = errors.length > 0 ? errors.join("；") : "";
  if (healthRes) STATE.health = healthRes;
  if (Array.isArray(dlqRes?.items)) STATE.deadLetters = dlqRes.items;
  else if (Array.isArray(dlqRes)) STATE.deadLetters = dlqRes;
}

export async function loadTabData(tab) {
  if (!isAdminAuthed()) return;
  const ensureOverview = STATE.overview ? Promise.resolve() : refreshOverview();
  const ensureHealth = STATE.health ? Promise.resolve() : loadSystemHealth();
  if (tab === "inbox") {
    await Promise.all([refreshOverview(), STATE.settings ? Promise.resolve() : loadSettings(), ensureHealth, STATE.tickets.length ? Promise.resolve() : loadTickets().catch(() => {})]);
  } else if (tab === "cs") {
    await Promise.all([loadTickets(), ensureOverview]);
  } else if (tab === "product" || tab === "media") {
    await Promise.all([loadCatalogStudio(), ensureOverview]);
  } else if (tab === "people") {
    STATE.settingsSection = "weaver";
    await Promise.all([loadWeaversAndReviewers(), STATE.settings ? Promise.resolve() : loadSettings(), ensureOverview]);
  } else if (tab === "funnel_cfg") {
    STATE.settingsSection = "weaver";
    await Promise.all([loadRecruitState(), loadWeaversAndReviewers(), ensureOverview]);
  } else if (tab === "finance" || tab === "analytics") {
    STATE.settingsSection = "money";
    await Promise.all([refreshOverview(), loadAnalytics(), STATE.settings ? Promise.resolve() : loadSettings()]);
  } else if (tab === "csv") {
    STATE.settingsSection = "device";
    await Promise.all([refreshOverview(), STATE.settings ? Promise.resolve() : loadSettings(), ensureHealth]);
  } else if (tab === "settings") {
    const sec = STATE.settingsSection || "auto";
    const extra =
      sec === "weaver"
        ? [loadWeaversAndReviewers(), loadRecruitState()]
        : sec === "money"
          ? [loadAnalytics()]
          : sec === "device" && STATE.wsOnline
            ? [loadWorkstationRiskIncidents()]
            : [];
    await Promise.all([loadSettings(), loadSystemHealth(), ensureOverview, ...extra]);
  }
}

export function getYarnLib() {
  const yarns = STATE.studioAssets.yarns || [];
  return yarns.map((y) => ({
    code: y._id,
    supCode: y.supplierSkuCode || y._id,
    name: y.name || y._id,
    hex: YARN_SWATCH_HEX[y._id] || "#CFD7E8",
    costYuan: Number((Number(y.unitCostFen || 400) / 100).toFixed(2)),
    unitWeightG: Number(y.unitWeightG || 50),
    active: y.status === "active",
    raw: y,
  }));
}

export function calcProductEconomics() {
  const p = STATE.prod;
  const lib = getYarnLib();
  const wasteRateBp = Math.max(0, Math.min(10000, Math.round(Number(p.wasteRateBp ?? 1000))));
  let rawYarnFen = 0;
  let yarnWithWasteFen = 0;
  const outOfStockYarns = [];
  for (const [code, g] of Object.entries(p.selectedYarns || {})) {
    const y = lib.find((x) => x.code === code);
    if (y && !y.active) outOfStockYarns.push(y.name || code);
    const netWeightG = Math.max(0, Math.round(Number(g || 0)));
    if (netWeightG <= 0) continue;
    const unitW = Math.max(1, Math.round(Number(y?.unitWeightG || 50)));
    const unitCostFen = Math.max(
      0,
      Number.isFinite(Number(y?.raw?.unitCostFen))
        ? Math.round(Number(y.raw.unitCostFen))
        : Math.round((y?.costYuan ?? 4) * 100),
    );
    rawYarnFen += Math.floor((netWeightG * unitCostFen + unitW - 1) / unitW);
    const consumedG = Math.floor((netWeightG * (10000 + wasteRateBp) + 9999) / 10000);
    yarnWithWasteFen += Math.floor((consumedG * unitCostFen + unitW - 1) / unitW);
  }
  const wasteRate = wasteRateBp / 10000;
  const accessoryFen = Math.max(0, Math.round(Number(p.accessoryYuan || 0) * 100));
  const totalMaterialFen = yarnWithWasteFen + accessoryFen;
  const rawYarnCost = rawYarnFen / 100;
  const materialCostWithWaste = totalMaterialFen / 100;
  const yarnPoolDeficit = Math.round(Number(p.yarnPoolYuan || 0) * 100) < totalMaterialFen;
  const effectivePrice = Number(p.priceYuan || 0);
  const platformFee = effectivePrice * 0.05;
  const creatorCost = p.isCreatorCollab ? Number(p.royaltyYuan || 0) + effectivePrice * (Number(p.trafficPct || 0) / 100) : 0;
  const totalCost =
    Number(p.craftFeeYuan || 0) +
    Math.max(Number(p.yarnPoolYuan || 0), materialCostWithWaste) +
    Number(p.shipShareYuan || 0) +
    platformFee +
    creatorCost;
  const netProfit = effectivePrice - totalCost;
  const marginPct = effectivePrice > 0 ? (netProfit / effectivePrice) * 100 : 0;
  return {
    rawYarnCost,
    wasteRate,
    yarnWithWasteFen,
    accessoryFen,
    totalMaterialFen,
    materialCostWithWaste,
    yarnPoolDeficit,
    outOfStockYarns,
    platformFee,
    creatorCost,
    totalCost,
    netProfit,
    marginPct,
  };
}
