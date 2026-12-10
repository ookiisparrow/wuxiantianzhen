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
  { key: "inbox", lbl: "拍板", group: "每日接单与异常处理", desc: "超时审照、改址熔断、漏斗 1-5 步与工资核销", primary: true, hideXs: false },
  { key: "cs", lbl: "客服", group: "每日接单与异常处理", desc: "织女语音工单、微信客服与飞鸽草稿联动", primary: true, hideXs: false },
  { key: "csv", lbl: "导单 CSV", group: "每日接单与异常处理", desc: "助手离线 4 跳兜底（订单/退单/包裹中心/运费账单）", primary: true, hideXs: true },
  { sep: true },
  { key: "media", lbl: "媒体色库", group: "物料色库与产品上新", desc: "质检标准图、针法视频与 12 色毛线库", primary: false },
  { key: "product", lbl: "产品图解", group: "物料色库与产品上新", desc: "多部件图解、单圈短视频、线损校验与无利润专款", primary: true, hideXs: true },
  { sep: true },
  { key: "funnel_cfg", lbl: "筛选招募", group: "招募筛选与人员管理", desc: "暗标题库、大区开关、分位线与等候池开闸", primary: false },
  { key: "people", lbl: "人员", group: "招募筛选与人员管理", desc: "500 地址池、改址重同步、织女治理与审核员", primary: false },
  { sep: true },
  { key: "finance", lbl: "财税毛线", group: "财税发毛线与复盘", desc: "毛线发货、工资退票核销、退货重售与丢件理赔", primary: false },
  { key: "analytics", lbl: "经营复盘", group: "财税发毛线与复盘", desc: "单款毛利返工、余货台账与不可变审计日志", primary: false },
  { sep: true },
  { key: "settings", lbl: "系统配置", group: "系统与合规配置", desc: "设备配对、通道切换、排产熔断、袋码与多主体", primary: false },
];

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
  "YARN-SKY-04": "#BDD8EC",
  "YARN-MINT-05": "#B9DFC7",
  "YARN-RED-06": "#C83B32",
  "YARN-COCOA-07": "#8E664C",
  "YARN-OAT-08": "#D9CCB8",
  "YARN-LAV-09": "#D1C1E5",
  "YARN-NAVY-10": "#2D3D61",
  "YARN-GRAY-11": "#C5CBD4",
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
  return /^(https?:\/\/|\/)/.test(String(url ?? "").trim());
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

function defaultProdDraft() {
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
  bootstrapping: true,
  tab: "inbox",
  busy: false,

  // Workstation WebSocket live state
  wsOnline: false,
  wsSnapshot: null,
  selfCheckRunning: false,
  selfCheckReport: null,
  selfCheckError: "",
  autoSelfCheckTriggered: false,
  userCollapsedRight: null,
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
  checkedIds: new Set(),
  collapsedGroups: new Set(),
  rejectChips: new Set(),
  compareRefInline: false,
  kitTrackingNo: "",
  kitTrackError: "",
  pickupChoices: new Map(),

  // CS desk state
  csViewMode: "tickets",
  aftersaleFilter: "all",
  csFilter: "all",
  csSelectedId: "",
  csDraft: "",
  csLookupCard: null,

  // Product studio state
  activeProdKey: "",
  prodAnchor: "sec_basic",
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
  offlineShipTrackNo: "",

  // Settings transient state
  newDeviceType: "win11_helper",
  newDeviceName: "",
  issuedDeviceBanner: null, // { deviceId, pairingCode, label }
  bagBindWeaver: "",
  bagBindQty: 50,
  showLegalEditor: false,
  showQuizEditor: false,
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
  STATE.checkedIds.clear();
  STATE.rejectChips.clear();
  STATE.kitTrackingNo = "";
  STATE.kitTrackError = "";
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

export async function syncCredentialsToWorkstation() {
  if (!STATE.wsOnline || !isAdminAuthed()) return;
  try {
    await callWorkstation("/api/workstation/config", {
      cloudEndpointUrl: STATE.endpointUrl,
      cloudAdminToken: STATE.adminToken,
    });
    STATE.wsSyncWarning = "";
  } catch (err) {
    STATE.wsSyncWarning = errMsg(err);
    console.warn("[admin] syncCredentialsToWorkstation failed:", STATE.wsSyncWarning);
  }
}

let wsConn = null;
let wsReconnectTimer = null;

export function connectWorkstationWs(onUpdate) {
  if (typeof WebSocket === "undefined") return { started: false, reason: "unsupported" };
  if (wsConn && (wsConn.readyState === WebSocket.OPEN || wsConn.readyState === WebSocket.CONNECTING)) {
    return { started: true, reason: wsConn.readyState === WebSocket.OPEN ? "already_open" : "connecting" };
  }
  try {
    const ws = new WebSocket(buildWorkstationWsUrl());
    wsConn = ws;
    ws.addEventListener("open", () => {
      STATE.wsOnline = true;
      addLog("本机电脑助手 WebSocket 已连接在线");
      syncCredentialsToWorkstation();
      onUpdate?.();
    });
    ws.addEventListener("message", (ev) => {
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
      if (wsConn === ws) wsConn = null;
      const wasOnline = STATE.wsOnline;
      STATE.wsOnline = false;
      if (wasOnline) {
        addLog("本机电脑助手连接已断开，自动切入离线兜底态");
        onUpdate?.();
      }
      if (!wsReconnectTimer) {
        wsReconnectTimer = setTimeout(() => {
          wsReconnectTimer = null;
          connectWorkstationWs(onUpdate);
        }, 4000);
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
    STATE.bootstrapping = false;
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
  STATE.bootstrapping = false;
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
    const stateSpec = {
      pending_review: {
        urgency: "高 · 待审退单冻结",
        badgeClass: "b-warn",
        kicker: "待审冻结",
        title: `待审售后 ${extTxt} · ${c.skuSummary || c.packageId}`,
        sub: `包裹当前 ${c.status}（已自动冻结派单与寄件）。${c.aftersaleNote || "可在飞鸽沟通挽留，买家撤回后自动解冻，或直接点确认已退单。"}`,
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
      kicker: "小程序退款",
      title: `退款申请 ${rf._id} · ¥${fenToYuan(rf.amountFen || 0)}`,
      sub: `订单 ${rf.orderId} · 包裹 ${rf.packageId} · 触发原因：${rf.trigger} · ${rf.reason || "买家发起退款申请"}`,
      primaryLabel: "同意退款并执行打款",
      secondaryLabel: "驳回退款申请",
      batchable: false,
      done: false,
      doneText: "",
      raw: rf,
    });
  }

  for (const r of ov.escalatedReviews || []) {
    const skuText = [r.skuCode, r.skuName].filter(Boolean).join(" · ") || r.targetId || r._id;
    tasks.push({
      id: `rev:${r._id}`,
      kind: "review",
      cat: "urgent",
      urgency: "高 · 2h 超时审照",
      badgeClass: "b-err",
      kicker: "2h 超时审照秒审",
      title: `审照单 ${r._id} · ${skuText}`,
      sub: `包裹 ${r.packageId || r.targetId || r._id} · 放行后进入织女封袋/待发流转。`,
      reviewContext: `单人终判机制（requiredVotes = 1）：审照单 ${r._id} 超时升运营秒审${r.duplicateFlag ? " · ⚠️ 疑似重复图" : ""}`,
      photos: collectReviewPhotoObjects(r),
      rejectChips: ["尺寸超差", "五官歪斜", "瘪塌露棉", "收口线头", "脏污杂色", "直绣字母有误"],
      hasRetakeBtn: true,
      primaryLabel: "合格放行（入待发队列）",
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
    tasks.push({
      id: `addr:${w.userId}`,
      kind: "address_sync",
      cat: isDirty ? "urgent" : "funnel",
      urgency: isDirty ? "高 · 改址熔断" : "第 5 步 · 抖店录址",
      badgeClass: isDirty ? "b-err" : "b-warn",
      kicker: isDirty ? "改址重同步" : "地址库同步",
      title: `${w.doudianAddressAlias || w.weaverNo || w.userId}（${w.doudianAddrSyncState}）`,
      sub: isDirty
        ? "织女修改发件地址后已熔断抖店派单。更新抖店地址库后重标 synced 恢复接单。"
        : "新签约抖店池织女待录入抖店 D1 地址库，复制下方智能地址串录入保存后点确认启用。",
      addrLabel: missingSendAddr ? "抖店地址别名（缺家庭发件地址）" : "抖店智能地址串（一键复制粘贴到抖店地址库）",
      addrSmartText: w.smartFillLine || w.doudianAddressAlias || w.weaverNo || w.userId,
      missingSendAddr,
      primaryLabel: "确认抖店已同步 synced",
      secondaryLabel: "冷降级腾位",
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
      urgency: "中 · 停滞换人",
      badgeClass: "b-warn",
      kicker: "包裹改派",
      title: `包裹 ${p._id} · 人工挂起待改派`,
      sub: `共 ${(p.orderIds || []).length || 1} 笔订单 · 一键重放回公共派单池改派给空闲织女。`,
      primaryLabel: "一键改派空闲织女",
      secondaryLabel: "暂缓跳过",
      batchable: true,
      done: false,
      doneText: "",
      raw: p,
    });
  }

  const stageMeta = {
    apply_entry: { step: "第 1 步 · 旧作初筛", kicker: "漏斗 1 · 旧作初筛", primary: "旧作通过 → 下发试钩图解", secondary: "稍后处理" },
    trial_make: { step: "第 2 步 · 试钩审照", kicker: "漏斗 2 · 试钩审照", primary: "试钩通过 → 发平台寄样地址", secondary: "稍后处理" },
    sample_inspect: { step: "第 3 步 · 实物终验", kicker: "漏斗 3 · 实物终验", primary: "实物合格，按所选属性发零押金签约", secondary: "终验不通过" },
    wait_capacity: { step: "等候池 · 放行签约", kicker: "供需等候池", primary: "开闸放行 → 待签约", secondary: "稍后处理" },
    pending_contract: { step: "待签约 · 正式开通", kicker: "正式开通织女", primary: "确认正式开通织女", secondary: "稍后处理" },
  };
  for (const f of ov.funnelCandidates || []) {
    const m = stageMeta[f.stage] || stageMeta.pending_contract;
    const savedPickup = STATE.pickupChoices.get(f.userId) || (f.sampleShippingMode === "self_dropoff" ? "self_dropoff" : "auto_pickup");
    tasks.push({
      id: `funnel:${f.userId}:${f.stage}`,
      kind: "funnel",
      cat: "funnel",
      urgency: m.step,
      badgeClass: "b-brand",
      kicker: m.kicker,
      title: `候选织女 ${f.userId}（阶段 ${f.stage}）`,
      sub: `${f.sampleTrackingNo ? `实物样件单号 ${f.sampleTrackingNo} · ` : ""}池位 ${f.silentPool || "priority"} · 零押金考核流转。`,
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
    const who = [k.weaverNo || k.userId, k.realName && k.realName !== k.weaverNo ? k.realName : ""].filter(Boolean).join(" · ");
    tasks.push({
      id: `kit:${k.userId}`,
      kind: "starter_kit",
      cat: "funnel",
      urgency: "第 4 步 · 寄新手包",
      badgeClass: "b-brand",
      kicker: "寄开工套装",
      title: `已签约新织女 ${who} · 待寄袋码与开工套装`,
      sub: "复制下方收件地址寄出开工套装与专属袋码，填好快递单号后标记寄出，织女端立即同步在途物流。",
      addrLabel: "新手包收件地址（织女家庭发件址）",
      addrSmartText: k.smartAddr || "该织女暂未登记收件地址，请先联系确认",
      inputDefault: "",
      primaryLabel: "录入单号并标记寄出",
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
      urgency: "周期 · 工资核销",
      badgeClass: "b-warn",
      kicker: "14 天工资核销",
      title: `批次 ${bid} · ¥${fenToYuan(b.totalAmountFen || 0)}（${b.payeeCount || 0} 位织女）待核销`,
      sub: "对公网银汇出后打开核销弹窗确认落账，支持勾选单人退票（failedWeaverIds）部分核销。",
      requiresHardConfirm: true,
      batchId: bid,
      primaryLabel: "打开核销与退票剔除弹窗",
      secondaryLabel: "重下打款 CSV",
      batchable: false,
      done: false,
      doneText: "",
      raw: b,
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
  if (!STATE.activeProdKey && STATE.studioAssets.styles.length > 0) {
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
  if (tab === "inbox" || tab === "csv" || tab === "finance") {
    await Promise.all([refreshOverview(), STATE.settings ? Promise.resolve() : loadSettings(), ensureHealth]);
  } else if (tab === "cs") {
    await Promise.all([loadTickets(), ensureOverview]);
  } else if (tab === "product" || tab === "media") {
    await Promise.all([loadCatalogStudio(), ensureOverview]);
  } else if (tab === "people") {
    await Promise.all([loadWeaversAndReviewers(), ensureOverview]);
  } else if (tab === "funnel_cfg") {
    await Promise.all([loadRecruitState(), ensureOverview]);
  } else if (tab === "analytics") {
    await Promise.all([loadAnalytics(), ensureOverview, STATE.settings ? Promise.resolve() : loadSettings()]);
  } else if (tab === "settings") {
    await Promise.all([loadSettings(), loadSystemHealth(), ensureOverview]);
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
