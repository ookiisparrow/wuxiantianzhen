import { escHtml, setDictEntry } from "./safeHtml.js";
import { toCstDate } from "./sharedDoudianRules.js";
export { escHtml };
export const APP_VERSION = "1.0.9";
export const APP_BUILD_DATE = "2026-12-15";
export const DEFAULT_LOCAL_DEV_PORT = 3880;
export const DEFAULT_WORKSTATION_PORT = 3881;
/** @param {Location | { hostname?: string; search?: string } | null} [loc] */
export function resolveLoopbackWorkstationPort(loc = typeof location !== "undefined" ? location : null) {
  try {
    if (!loc || !/^(127\.0\.0\.1|localhost)$/i.test(String(loc.hostname || ""))) return DEFAULT_WORKSTATION_PORT;
    const raw = new URLSearchParams(String(loc.search || "")).get("wsPort") || "";
    const p = /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : DEFAULT_WORKSTATION_PORT;
  } catch (err) { console.warn("[admin] resolveLoopbackWorkstationPort failed:", errMsg(err)); return DEFAULT_WORKSTATION_PORT; }
}
/** @param {Location | { hostname?: string; search?: string } | null} [loc] */
export function hasCustomLoopbackWorkstationPort(loc = typeof location !== "undefined" ? location : null) {
  return resolveLoopbackWorkstationPort(loc) !== DEFAULT_WORKSTATION_PORT;
}
const _WS_PORT = resolveLoopbackWorkstationPort();
export const WORKSTATION_HTTP = `http://127.0.0.1:${_WS_PORT}`;
export const WORKSTATION_WS = `ws://127.0.0.1:${_WS_PORT}`;
export const JWT_SESSION_KEY = "wxtz_admin_jwt_v2";
export const CLOUD_JWT_SESSION_KEY = "wxtz_admin_cloud_jwt_v2";
export const STAGING_JWT_SESSION_KEY = "wxtz_admin_staging_jwt_v2";
export const PROD_JWT_SESSION_KEY = "wxtz_admin_prod_jwt_v2";
export const ENDPOINT_SESSION_KEY = "wxtz_admin_endpoint_v2";
export const DB_MODE_STORAGE_KEY = "wxtz_admin_db_mode_v1";
export const WS_TOKEN_STORAGE_KEY = "wxtz_ws_token";
export const DEFAULT_PROD_ENV_ID = "cloud1-d8g0zdtwsc86f0ed8";
export const DEFAULT_PROD_API_URL = `https://${DEFAULT_PROD_ENV_ID}-1557746601.ap-shanghai.app.tcloudbase.com/wxtz-api`;
export const DEFAULT_STAGING_ENV_ID = "wxtz-staging-disabled";
export const DEFAULT_STAGING_API_URL = `https://${DEFAULT_STAGING_ENV_ID}.ap-shanghai.app.tcloudbase.com/wxtz-api`;
export const DEFAULT_CLOUD_API_URL = DEFAULT_PROD_API_URL;
export const DB_MODE_META = {
  local: { shortLabel: "本机测试", label: "本机测试库（演练环境）", badgeCls: "b-warn" },
  staging: { shortLabel: "线上测试", label: "线上测试库（云端预发）", badgeCls: "b-brand" },
  prod: { shortLabel: "线上正式", label: "线上正式库（生产环境）", badgeCls: "b-ok" },
};
export const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const FORBIDDEN_TITLE_WORDS = "公益|慈善|助残|宝宝|婴儿|婴童|幼童|儿童|少儿|玩具|安抚偶|儿童玩具|婴幼儿玩具|国家级|世界级|最高级|第一品牌|全网第一|全网最低|最便宜|绝对|极品|顶级|万能|秒杀全网".split("|");
export const NAV_TABS = [
  ["inbox", "待处理", true], ["product", "产品管理", true], ["settings", "设置", true],
  ["cs", "买家客服", 0, "inbox"], ["media", "毛线色库", 0, "product"],
  ["people", "织女与袋码", 0, "settings"], ["funnel_cfg", "新人考题", 0, "settings"],
  ["finance", "账单与报表", 0, "settings"], ["analytics", "经营复盘", 0, "settings"], ["csv", "导入表格", 0, "settings"],
].map(([key, lbl, primary, parentGroup]) => ({ key, lbl, ...(primary ? { primary: true } : {}), ...(parentGroup ? { parentGroup } : {}) }));
export const getParentNavKey = (/** @type {string} */ tab) => NAV_TABS.find((t) => t.key === tab)?.parentGroup || tab;
export const STITCH_VIDEOS = [
  ["vid_magic_ring", "环形起针防松脱（12秒）"], ["vid_inv_color", "隐形换色无阶梯（15秒）"],
  ["vid_direct_emb", "纯毛线直绣字母居中法（24秒）"], ["vid_inv_dec", "6A 隐形减针无露棉（14秒）"],
  ["vid_seam_join", "头身无痕缝合技巧（20秒）"], ["vid_eye_lock", "安全眼对称定位法（18秒）"],
].map(([id, title]) => ({ id, title }));
/** @type {Record<string, string>} */
export const YARN_SWATCH_HEX = {
  "YARN-WHITE-01": "#F7F5EE", "YARN-PINK-02": "#F4C2C7", "YARN-CREAM-03": "#F6DF98", "YARN-TAN-04": "#D2B48C",
  "YARN-RED-05": "#C83B32", "YARN-YELLOW-06": "#F5D76E", "YARN-GREEN-07": "#B9DFC7", "YARN-BLUE-08": "#BDD8EC",
  "YARN-PURPLE-09": "#D1C1E5", "YARN-GRAY-10": "#C5CBD4", "YARN-BROWN-11": "#8E664C", "YARN-BLACK-12": "#23262B",
};
export const DEVICE_TYPE_LABELS = { win11_helper: "Win11 电脑助手", chrome_ext: "Chrome 伴侣（已退役）" };
export const isSafeImageHref = (/** @type {unknown} */ u) => /^(https?:\/\/|\/(?!\/))/.test(String(u ?? "").trim());
export const errMsg = (/** @type {unknown} */ e) => (e instanceof Error ? e.message : String(e ?? "未知错误"));
export const fenToYuan = (/** @type {unknown} */ fen, digits = 2) => (Number(fen || 0) / 100).toFixed(digits);
export const fenToInputYuan = (/** @type {unknown} */ fen) => (Number.isFinite(Number(fen)) ? String(Number((Number(fen) / 100).toFixed(2))) : "0");

function parseFiniteNum(/** @type {unknown} */ raw, /** @type {string} */ label, mustInt = false) {
  const s = String(raw ?? "").trim(), num = Number(s);
  if (!s) throw new Error(`「${label}」不能为空`);
  if (!Number.isFinite(num) || (mustInt && !Number.isInteger(num))) throw new Error(`「${label}」必须为${mustInt ? "整数" : "有效数字"}`);
  return num;
}
export function yuanToFenInt(/** @type {unknown} */ raw, /** @type {string} */ label, { minFen = 0, maxFen = 1_000_000_000 } = {}) {
  const fen = Math.round(parseFiniteNum(raw, label) * 100);
  if (fen < minFen) throw new Error(`「${label}」不得小于 ¥${fenToInputYuan(minFen)}`);
  if (fen > maxFen) throw new Error(`「${label}」不得超过 ¥${fenToInputYuan(maxFen)}`);
  return fen;
}
export function parseBoundedInt(/** @type {unknown} */ raw, /** @type {string} */ label, /** @type {number} */ min, /** @type {number} */ max) {
  const num = parseFiniteNum(raw, label, true);
  if (num < min || num > max) throw new Error(`「${label}」必须在 ${min} 到 ${max} 之间`);
  return num;
}
export const parseHHMMMinutes = (/** @type {string} */ hhmm) => { const [h, m] = String(hhmm).split(":").map(Number); return (h ?? 0) * 60 + (m ?? 0); };
export const byteLen = (/** @type {unknown} */ str) => [...String(str || "").trim()].reduce((n, ch) => n + ((ch.codePointAt(0) || 0) <= 0x7f ? 1 : 2), 0);
const pad2 = (/** @type {number} */ n) => String(n).padStart(2, "0");
export function formatCstDateTime(/** @type {unknown} */ ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return "—";
  const d = toCstDate(num);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}
export const formatCstHHMM = (ms = Date.now()) => { const d = toCstDate(Number(ms)); return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`; };

export function decodeJwtSubject(/** @type {string | null | undefined} */ token) {
  try {
    const p = String(token || "").split(".");
    if (p.length !== 3) return "";
    const b64 = (p[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const parsed = JSON.parse(decodeURIComponent(escape(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)))));
    return typeof parsed?.sub === "string" ? parsed.sub : "";
  } catch (err) { console.warn("[admin] decodeJwtSubject failed:", errMsg(err)); return ""; }
}
export const looksLikeJwt = (/** @type {unknown} */ s) => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(String(s || "").trim());
export const isValidHttpUrl = (/** @type {unknown} */ s) => {
  const clean = String(s || "").trim();
  if (!clean || (typeof URL.canParse === "function" && !URL.canParse(clean))) return false;
  try { return /^https?:$/.test(new URL(clean).protocol); } catch (err) { console.warn("[admin] isValidHttpUrl failed:", errMsg(err)); return false; }
};
export const localStorageGet = (/** @type {string} */ k) => { try { return typeof localStorage !== "undefined" ? localStorage.getItem(k) || "" : ""; } catch (err) { console.warn("[admin] localStorageGet failed:", errMsg(err)); return ""; } };
export const localStorageSet = (/** @type {string} */ k, /** @type {string} */ v) => { try { if (typeof localStorage === "undefined") return; if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch (err) { console.warn("[admin] localStorageSet failed:", errMsg(err)); } };
export const storageGet = (/** @type {string} */ k) => { try { return (typeof sessionStorage !== "undefined" ? sessionStorage.getItem(k) : "") || (typeof localStorage !== "undefined" ? localStorage.getItem(k) : "") || ""; } catch (err) { console.warn("[admin] storageGet failed:", errMsg(err)); return ""; } };
export const storageSet = (/** @type {string} */ k, /** @type {string} */ v) => { try { for (const st of [typeof sessionStorage !== "undefined" ? sessionStorage : null, typeof localStorage !== "undefined" ? localStorage : null]) if (st) { if (v) st.setItem(k, v); else st.removeItem(k); } } catch (err) { console.warn("[admin] storageSet failed:", errMsg(err)); } };

export async function copyTextSafe(/** @type {unknown} */ text) {
  const str = String(text ?? "");
  try { if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) { await navigator.clipboard.writeText(str); return true; } } catch (err) { console.warn("[admin] clipboard writeText failed:", errMsg(err)); }
  try {
    const ta = Object.assign(document.createElement("textarea"), { value: str });
    Object.assign(ta.style, { position: "fixed", opacity: "0" });
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand("copy"); ta.remove();
    return ok;
  } catch (err) { console.warn("[admin] clipboard fallback copy failed:", errMsg(err)); return false; }
}

export function downloadBlobFile(/** @type {string} */ filename, /** @type {Blob} */ blob) {
  const url = URL.createObjectURL(blob), a = Object.assign(document.createElement("a"), { href: url, download: filename });
  a.click(); setTimeout(() => URL.revokeObjectURL(url), 2000);
}
export const downloadTextFile = (/** @type {string} */ filename, /** @type {string} */ content) =>
  downloadBlobFile(filename, new Blob(["\uFEFF" + content], { type: "text/csv;charset=utf-8;" }));

/** @type {ReadonlyArray<[number, number, number, number, ReadonlyArray<number>] | null>} */
const QR_EC_M_TABLE = [
  null,
  [16, 10, 1, 16, []],
  [28, 16, 1, 28, [6, 18]],
  [44, 26, 1, 44, [6, 22]],
  [64, 18, 2, 32, [6, 26]],
  [86, 24, 2, 43, [6, 30]],
  [108, 16, 4, 27, [6, 34]],
];
const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  setDictEntry(QR_GF_EXP, i, x);
  setDictEntry(QR_GF_EXP, i + 255, x);
  setDictEntry(QR_GF_LOG, x, i);
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
/** @param {number} a @param {number} b */
const qrGfMul = (a, b) => (a && b ? (QR_GF_EXP[(QR_GF_LOG[a] ?? 0) + (QR_GF_LOG[b] ?? 0)] ?? 0) : 0);
/** @param {number[]} data @param {number} ecLen */
function qrRsCompute(data, ecLen) {
  let gen = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = Array.from({ length: gen.length + 1 }, () => 0);
    for (let j = 0; j < gen.length; j++) {
      const gj = gen[j] ?? 0;
      setDictEntry(next, j, (next[j] ?? 0) ^ gj);
      setDictEntry(next, j + 1, (next[j + 1] ?? 0) ^ qrGfMul(gj, QR_GF_EXP[i] ?? 0));
    }
    gen = next;
  }
  const rem = new Uint8Array(ecLen);
  for (const b of data) {
    const f = b ^ (rem[0] ?? 0);
    for (let i = 0; i < ecLen - 1; i++) setDictEntry(rem, i, rem[i + 1] ?? 0);
    setDictEntry(rem, ecLen - 1, 0);
    if (f) for (let i = 0; i < ecLen; i++) setDictEntry(rem, i, (rem[i] ?? 0) ^ qrGfMul(gen[i + 1] ?? 0, f));
  }
  return rem;
}
/**
 * Pure-JS ISO/IEC 18004 Byte-mode EC-M QR SVG renderer (Versions 1-6, up to 106 UTF-8 bytes).
 * @param {string} text
 * @param {number} [sizePx]
 */
export function renderQrSvg(text, sizePx = 220) {
  const clean = String(text ?? "").trim();
  if (!clean) return `<div class="q-sub">暂无二维码内容</div>`;
  const bytes = new TextEncoder().encode(clean);
  let ver = 1;
  while (ver <= 6 && bytes.length + 2 > /** @type {[number, number, number, number, ReadonlyArray<number>]} */ (QR_EC_M_TABLE[ver])[0]) ver++;
  if (ver > 6) return `<div class="q-sub">二维码内容过长（上限 106 字节）</div>`;
  const [totalData, ecPerBlock, blocks, blockData, align] = /** @type {[number, number, number, number, ReadonlyArray<number>]} */ (QR_EC_M_TABLE[ver]);
  /** @type {number[]} */
  const bits = [];
  /** @param {number} v @param {number} len */
  const pushBits = (v, len) => { for (let i = len - 1; i >= 0; i--) bits.push((v >>> i) & 1); };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  for (let i = 0; i < 4 && bits.length < totalData * 8; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  /** @type {number[]} */
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | (bits[i + j] ?? 0);
    codewords.push(byte);
  }
  for (let pad = 0; codewords.length < totalData; pad++) codewords.push(pad % 2 === 0 ? 0xec : 0x11);
  /** @type {number[][]} */
  const dataBlocks = [];
  /** @type {Uint8Array[]} */
  const ecBlocks = [];
  for (let b = 0; b < blocks; b++) {
    const chunk = codewords.slice(b * blockData, (b + 1) * blockData);
    dataBlocks.push(chunk);
    ecBlocks.push(qrRsCompute(chunk, ecPerBlock));
  }
  /** @type {number[]} */
  const finalBytes = [];
  for (let i = 0; i < blockData; i++) for (let b = 0; b < blocks; b++) finalBytes.push(dataBlocks[b]?.[i] ?? 0);
  for (let i = 0; i < ecPerBlock; i++) for (let b = 0; b < blocks; b++) finalBytes.push(ecBlocks[b]?.[i] ?? 0);
  const n = ver * 4 + 17;
  const mat = Array.from({ length: n }, () => new Int8Array(n));
  const func = Array.from({ length: n }, () => new Uint8Array(n));
  /** @param {number} r @param {number} c @param {boolean} dark */
  const setFunc = (r, c, dark) => {
    const mr = mat[r], fr = func[r];
    if (r >= 0 && r < n && c >= 0 && c < n && mr && fr) {
      setDictEntry(mr, c, dark ? 1 : -1);
      setDictEntry(fr, c, 1);
    }
  };
  for (const [fr, fc] of /** @type {ReadonlyArray<readonly [number, number]>} */ ([[0, 0], [0, n - 7], [n - 7, 0]])) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inBox && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(fr + dr, fc + dc, dark);
      }
    }
  }
  for (let i = 8; i < n - 8; i++) { setFunc(6, i, i % 2 === 0); setFunc(i, 6, i % 2 === 0); }
  for (const ar of align) {
    for (const ac of align) {
      if (func[ar]?.[ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) setFunc(ar + dr, ac + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
      }
    }
  }
  setFunc(n - 8, 8, true);
  const f8 = func[8];
  for (let i = 0; i <= 8; i++) { const fi = func[i]; if (f8 && !f8[i]) setDictEntry(f8, i, 1); if (fi && !fi[8]) setDictEntry(fi, 8, 1); }
  for (let i = n - 8; i < n; i++) { const fi = func[i]; if (f8 && !f8[i]) setDictEntry(f8, i, 1); if (fi && !fi[8]) setDictEntry(fi, 8, 1); }
  let bitIdx = 0;
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    const upward = (((n - 1 - col) >> 1) & 1) === 0;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      const fr = func[r], mr = mat[r];
      for (const c of [col, col - 1]) {
        if (!fr || !mr || fr[c]) continue;
        const bit = bitIdx < finalBytes.length * 8 ? ((finalBytes[bitIdx >> 3] ?? 0) >>> (7 - (bitIdx & 7))) & 1 : 0;
        bitIdx++;
        setDictEntry(mr, c, (bit ^ (((r + c) % 2) === 0 ? 1 : 0)) ? 1 : -1);
      }
    }
  }
  const fmt = 0x5412;
  /** @param {number} i */
  const fBit = (i) => ((fmt >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) setFunc(8, i, fBit(14 - i));
  setFunc(8, 7, fBit(8));
  setFunc(8, 8, fBit(7));
  setFunc(7, 8, fBit(6));
  for (let i = 0; i <= 5; i++) setFunc(5 - i, 8, fBit(5 - i));
  for (let i = 0; i < 7; i++) setFunc(n - 1 - i, 8, fBit(14 - i));
  for (let i = 0; i < 8; i++) setFunc(8, n - 8 + i, fBit(7 - i));
  const quiet = 4, dim = n + quiet * 2;
  /** @type {string[]} */
  const segs = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (mat[r]?.[c] === 1) segs.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
    }
  }
  const px = Math.max(96, Math.min(480, Math.round(Number(sizePx) || 220)));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges" role="img" aria-label="袋码二维码 ${escHtml(clean)}" style="display:block;border-radius:8px;background:#fff"><rect width="${dim}" height="${dim}" fill="#fff"/><path fill="#111" d="${segs.join("")}"/></svg>`;
}

export function encodePairingCode(/** @type {string} */ url, /** @type {{ deviceId: string; refreshToken: string; token?: string; expiresAt?: number; refreshExpiresAt?: number }} */ d) {
  const raw = JSON.stringify({
    e: url, d: d.deviceId, r: d.refreshToken, ...(d.token ? { t: d.token } : {}),
    ...(typeof d.expiresAt === "number" ? { x: d.expiresAt } : {}),
    ...(typeof d.refreshExpiresAt === "number" ? { rx: d.refreshExpiresAt } : {}),
  });
  return `wxtz-pair:${btoa(unescape(encodeURIComponent(raw))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")}`;
}

export function defaultProdDraft() {
  return {
    title: "原创手工钩织毛线小挂件包包挂饰", skuCode: "TZ-MOMO-01", patternId: "pat_sasa_01",
    shipMode: "presale_5", standardMin: 90, priceYuan: 58, craftFeeYuan: 28, yarnPoolYuan: 4.0,
    wasteRateBp: 1000, shipShareYuan: 3, accessoryYuan: 1.8, enableCustom: true, customExtraYuan: 10,
    customCraftBonusYuan: 5.0, isZeroProfitSku: false, autoSyncDoudianStock: true, isCreatorCollab: false, creatorName: "",
    royaltyYuan: 0, trafficPct: 0, qcOwner: "reviewer_or_admin", douyinTemplateId: "3858030749064233873",
    leafCategoryId: "1000005698", publishMode: "save_draft", selectedYarns: { "YARN-WHITE-01": 20 },
    activePartIdx: 0, curPreviewRound: 0,
    parts: [{ name: "头部", rounds: [
      { r: "R1", text: "奶白线环形起针 6 短针（6X）", sts: 6, note: "拉紧不留洞", videoId: "vid_magic_ring" },
      { r: "R2", text: "每针加针，共 6 组（6V）", sts: 12, note: "手劲均匀", videoId: "" },
    ] }],
  };
}

function initialAuthedState() {
  return {
    adminToken: "", adminUser: "", serverEnvStage: /** @type {import("./adminTypes.d.ts").AdminEnvStage} */ (""), overview: null, settings: null, health: null, deadLetters: [],
    studioAssets: { patterns: [], styles: [], products: [], yarns: [] },
    weavers: [], d1SlotsUsed: 0, d2SlotsUsed: 0, reviewers: [],
    recruitState: {
      passPercentile: 30, quizBank: [], waitingByRegion: { jzh: [], south_central: [], national: [] },
      regionGates: [
        { key: "jzh", name: "江浙沪核心区（浙 / 苏 / 沪）", open: true },
        { key: "south_central", name: "次圈省市（皖 / 鲁 / 闽 / 粤）", open: false },
        { key: "national", name: "全国其余省份（候补静默排队）", open: false },
      ],
    },
    analytics: { styleMetrics: [], excessStock: { weaverExcessQty: 0, returnStationQty: 0, totalQty: 0 }, auditLogs: [], computedAt: 0, windowDays: 0 },
    tickets: [], tasks: [], resolvedToday: [], selectedId: "",
    kitTrackingById: {}, kitTrackErrorById: {}, csSelectedId: "", csDraft: "", csLookupQuery: "", csLookupCard: null,
    activeSettleBatchId: "", csvOrderRows: [], csvRefundRows: undefined, csvClosedRefundExternalIds: [], csvClosedRefundEntries: [],
    csvOrderFileName: "", csvRefundFileName: "", csvStep12Summary: "", csvLogRows: [], csvLogFileName: "",
    csvStep3Summary: "", csvBills: [], csvBillFileName: "", csvStep4Summary: "",
    issuedDeviceBanner: null, lastDeletePreflight: null, bagStickerModal: null, wsRiskIncidents: [], wsRiskIncidentsLoading: false, logs: [],
  };
}
/** @type {import("./adminTypes.d.ts").AdminState} */
export const STATE = {
  ...initialAuthedState(),
  endpointUrl: storageGet(ENDPOINT_SESSION_KEY), adminToken: storageGet(JWT_SESSION_KEY),
  localDevApiUrl: "", localDevAdminToken: "", localDevIsolated: false, stagingApiUrl: DEFAULT_STAGING_API_URL, prodApiUrl: DEFAULT_PROD_API_URL, cloudApiUrl: DEFAULT_PROD_API_URL,
  workstationToken: localStorageGet(WS_TOKEN_STORAGE_KEY), authEpoch: 0, tab: "inbox", busy: false,
  wsOnline: false, wsSnapshot: null, selfCheckRunning: false, selfCheckReport: null, selfCheckError: "",
  autoSelfCheckTriggered: false, showWeaverRows: false, mode: "confirm", inboxFilter: "all",
  manualMenuOpen: false, lastUndo: null, rejectChips: new Set(), pickupChoices: new Map(), settleFailedMap: new Map(),
  spotlightQuery: "", spotlightLookupCard: null, activeDrawerWeaverId: "", settingsSection: "auto",
  prodNameError: "", prodDraftSavedAt: 0, prodDraftRestored: false, csViewMode: "tickets", aftersaleFilter: "all", csFilter: "all",
  activeProdKey: "", previewRole: "weaver", prod: defaultProdDraft(), vidPickTarget: null,
  peopleSearch: "", peoplePoolFilter: "all", peoplePage: 1, peoplePageSize: 25, editingReviewerId: null,
  yarnWeekKey: "2026W48", csvZeroRefund: false, csvAutoDispatchNow: false,
  safeStock: { horizonDays: 5, sasaWeightPct: 70, plan: null, pushedSummary: "" },
  offlineShipWeaverId: "", newDeviceType: "win11_helper", newDeviceName: "",
  bagBindWeaver: "", bagBindQty: 50, showLegalEditor: false, showAllLowBagQueue: false, showWeaverRecruitFold: false,
  lbTaskId: "", lbPhotoIdx: 0, lbCompareRef: false, wsSyncWarning: "", healthError: "",
  envPopoverOpen: false, envSwitching: false, envSwitchStepText: "", envRecoveredBannerText: "",
  authIssue30dDevice: true, authInlineError: "", pendingProdSwitchAfterLogin: false,
};

export function addLog(/** @type {string} */ txt) { STATE.logs.unshift({ t: formatCstHHMM(Date.now()), txt }); if (STATE.logs.length > 20) STATE.logs.length = 20; }
export const isAdminAuthed = () => isValidHttpUrl(STATE.endpointUrl) && looksLikeJwt(STATE.adminToken);
export function syncAdminUserFromToken() { STATE.adminUser = isAdminAuthed() ? (decodeJwtSubject(STATE.adminToken) || "admin") : ""; }

export function resetSensitiveAdminState() {
  lastSyncedCredentialKey = ""; pendingVisibilitySync = false;
  const next = initialAuthedState();
  STATE.adminToken = next.adminToken; STATE.adminUser = next.adminUser; STATE.serverEnvStage = next.serverEnvStage;
  STATE.overview = next.overview; STATE.settings = next.settings; STATE.health = next.health; STATE.deadLetters = next.deadLetters;
  STATE.studioAssets = next.studioAssets; STATE.weavers = next.weavers; STATE.d1SlotsUsed = next.d1SlotsUsed;
  STATE.d2SlotsUsed = next.d2SlotsUsed; STATE.reviewers = next.reviewers; STATE.recruitState = next.recruitState;
  STATE.analytics = next.analytics; STATE.tickets = next.tickets; STATE.tasks = next.tasks; STATE.resolvedToday = next.resolvedToday;
  STATE.selectedId = next.selectedId; STATE.kitTrackingById = next.kitTrackingById; STATE.kitTrackErrorById = next.kitTrackErrorById;
  STATE.csSelectedId = next.csSelectedId; STATE.csDraft = next.csDraft; STATE.csLookupQuery = next.csLookupQuery;
  STATE.csLookupCard = next.csLookupCard; STATE.activeSettleBatchId = next.activeSettleBatchId; STATE.csvOrderRows = next.csvOrderRows;
  STATE.csvRefundRows = next.csvRefundRows; STATE.csvClosedRefundExternalIds = next.csvClosedRefundExternalIds;
  STATE.csvClosedRefundEntries = next.csvClosedRefundEntries; STATE.csvOrderFileName = next.csvOrderFileName;
  STATE.csvRefundFileName = next.csvRefundFileName; STATE.csvStep12Summary = next.csvStep12Summary;
  STATE.csvLogRows = next.csvLogRows; STATE.csvLogFileName = next.csvLogFileName; STATE.csvStep3Summary = next.csvStep3Summary;
  STATE.csvBills = next.csvBills; STATE.csvBillFileName = next.csvBillFileName; STATE.csvStep4Summary = next.csvStep4Summary;
  STATE.issuedDeviceBanner = next.issuedDeviceBanner; STATE.lastDeletePreflight = next.lastDeletePreflight;
  STATE.bagStickerModal = next.bagStickerModal; STATE.wsRiskIncidents = next.wsRiskIncidents;
  STATE.wsRiskIncidentsLoading = next.wsRiskIncidentsLoading; STATE.logs = next.logs;
  STATE.rejectChips.clear(); STATE.pickupChoices.clear(); STATE.settleFailedMap.clear();
  STATE.safeStock.plan = null; STATE.safeStock.pushedSummary = "";
}
const AUTH_FAILURE_CODES = new Set(["UNAUTHORIZED", "AUTH_EXPIRED", "TOKEN_EXPIRED"]);
const AUTH_FAILURE_MSG_RE = /未登录|登录已过期|登录状态已失效|令牌无效|JWT|已吊销|缺少.*登录凭证|管理凭证已失效|凭证无效|凭证签名|凭证格式|凭证头部|凭证长度|请重新登录/i;
export const isAuthFailureResponse = (/** @type {{ code?: unknown; message?: unknown } | null | undefined} */ json) => {
  const code = String(json?.code || "");
  return AUTH_FAILURE_CODES.has(code) || (code === "FORBIDDEN" && AUTH_FAILURE_MSG_RE.test(String(json?.message || "")));
};
export const workstationHeaders = (/** @type {Record<string, string>} */ extra = {}) => {
  const tok = String(STATE.workstationToken || "").trim();
  return { ...(tok ? { "X-Workstation-Token": tok } : {}), ...extra };
};
export const buildWorkstationWsUrl = () => {
  const tok = String(STATE.workstationToken || "").trim();
  return tok ? `${WORKSTATION_WS}?token=${encodeURIComponent(tok)}` : WORKSTATION_WS;
};
const timeoutSignal = (/** @type {number} */ ms, /** @type {AbortSignal | undefined} */ explicit) =>
  explicit ?? (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ms) : undefined);

async function parseJsonResponse(/** @type {Response} */ res) {
  const raw = await res.text();
  try { return raw ? JSON.parse(raw) : {}; }
  catch { throw new Error(`[HTTP_${res.status}] 后台返回非 JSON 响应：${raw.slice(0, 140)}`); }
}

/** @type {import("./adminTypes.d.ts").CallAdminFn} */
export const callAdmin = /** @type {import("./adminTypes.d.ts").CallAdminFn} */ (async function callAdmin(/** @type {string} */ action, /** @type {Record<string, unknown>} */ payload = {}, /** @type {import("./adminTypes.d.ts").CallAdminOptions} */ opts = {}) {
  const url = String(STATE.endpointUrl || "").trim();
  if (!url) throw new Error("请先在登录弹窗填写后台 HTTP 地址");
  const token = opts.skipAuth ? "" : String(STATE.adminToken || "").trim();
  const signal = timeoutSignal(opts.timeoutMs ?? 25_000, opts.signal);
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ action, ...(opts.skipAuth ? {} : { adminToken: token }), payload }),
    ...(signal ? { signal } : {}),
  });
  const json = await parseJsonResponse(res);
  if (!json.ok) {
    if (token && isAuthFailureResponse(json)) {
      STATE.authEpoch++; resetSensitiveAdminState(); storageSet(JWT_SESSION_KEY, ""); syncAdminUserFromToken();
    }
    throw new Error(`[${json.code || "ERROR"}] ${json.message || "后台请求失败"}`);
  }
  return json.data;
});
export const formatWorkstationError = (/** @type {unknown} */ err) => {
  const raw = errMsg(err);
  return /Failed to fetch|NetworkError|Load failed|ECONNREFUSED|fetch failed/i.test(raw) ? "本机电脑助手未启动（请在终端运行 npm run workstation）" : raw;
};
/** @param {Location | { protocol?: string; hostname?: string } | null} [loc] */
export const isLoopbackOriginPage = (loc = typeof location !== "undefined" ? location : null) =>
  Boolean(loc && loc.protocol === "http:" && /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(String(loc.hostname || "")));

/** @param {Location | { protocol?: string; hostname?: string; port?: string; origin?: string; href?: string } | null} loc */
function resolveLoopbackPagePort(loc) {
  if (!loc) return null;
  const rawExplicit = String(loc.port || "").trim();
  if (/^\d+$/.test(rawExplicit)) return Number(rawExplicit);
  const rawUrl = String(loc.origin || loc.href || "").trim();
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port && /^\d+$/.test(parsed.port)) return Number(parsed.port);
    return parsed.protocol === "http:" ? 80 : null;
  } catch (err) {
    console.warn("[admin] resolveLoopbackPagePort failed:", errMsg(err));
    return null;
  }
}

/** @param {Location | { protocol?: string; hostname?: string; port?: string; origin?: string; href?: string; search?: string } | null} [loc] */
export function isIsolatedLocalDevPage(loc = typeof location !== "undefined" ? location : null) {
  if (STATE.localDevIsolated) return true;
  if (!isLoopbackOriginPage(loc)) return false;
  if (hasCustomLoopbackWorkstationPort(loc)) return true;
  const pagePort = resolveLoopbackPagePort(loc);
  return pagePort !== null && pagePort !== DEFAULT_LOCAL_DEV_PORT;
}

function isEquivalentLoopbackApi(/** @type {string} */ configuredUrl, /** @type {string} */ sameOriginApi) {
  if (!configuredUrl || configuredUrl === sameOriginApi) return true;
  if (!isValidHttpUrl(configuredUrl) || !isValidHttpUrl(sameOriginApi)) return false;
  try {
    const a = new URL(configuredUrl), b = new URL(sameOriginApi);
    const loop = (/** @type {string} */ h) => h === "127.0.0.1" || h === "localhost" || h === "[::1]";
    return a.protocol === b.protocol && a.port === b.port && a.pathname === b.pathname && loop(a.hostname) && loop(b.hostname);
  } catch (err) { console.warn("[admin] isEquivalentLoopbackApi failed:", errMsg(err)); return false; }
}

export function normalizeComparableEndpoint(/** @type {unknown} */ rawUrl) {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "";
  try {
    const u = new URL(clean);
    return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch { return clean.toLowerCase().replace(/\/+$/, ""); }
}

export function hasDistinctStagingEndpoint() {
  const st = String(STATE.stagingApiUrl || "").trim();
  if (!isValidHttpUrl(st) || st.includes(DEFAULT_STAGING_ENV_ID)) return false;
  const pr = String(STATE.prodApiUrl || DEFAULT_PROD_API_URL).trim();
  return normalizeComparableEndpoint(st) !== normalizeComparableEndpoint(pr);
}

function isLoopbackApiUrl(/** @type {unknown} */ rawUrl) {
  const clean = String(rawUrl || "").trim();
  if (!clean || (typeof URL.canParse === "function" && !URL.canParse(clean))) return false;
  try {
    const h = new URL(clean).hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
  } catch (err) { console.warn("[admin] isLoopbackApiUrl failed:", errMsg(err)); return false; }
}

export function getStoredStageJwt(/** @type {string} */ mode) {
  if (mode === "staging") return storageGet(STAGING_JWT_SESSION_KEY) || storageGet(CLOUD_JWT_SESSION_KEY);
  if (mode === "prod") return storageGet(PROD_JWT_SESSION_KEY);
  return STATE.localDevAdminToken || "";
}

export function getActiveDbMode() {
  const srv = STATE.serverEnvStage === "staging" || STATE.serverEnvStage === "prod" ? STATE.serverEnvStage : "";
  if (!isLoopbackOriginPage()) {
    if (srv) return srv;
    const host = typeof location !== "undefined" ? String(location.hostname || "").toLowerCase() : "";
    const epLower = String(STATE.endpointUrl || "").toLowerCase();
    return host.includes(DEFAULT_STAGING_ENV_ID) || epLower.includes(DEFAULT_STAGING_ENV_ID) ? "staging" : "prod";
  }
  const ep = String(STATE.endpointUrl || "").trim();
  if (!ep) return "local";
  const localRef = STATE.localDevApiUrl || (typeof location !== "undefined" ? `${location.origin}/wxtz-api` : "http://127.0.0.1:3880/wxtz-api");
  if (isEquivalentLoopbackApi(ep, localRef) || isLoopbackApiUrl(ep)) return "local";
  const normEp = normalizeComparableEndpoint(ep);
  const normProd = normalizeComparableEndpoint(STATE.prodApiUrl);
  if ((normProd && normEp === normProd) || srv === "prod") return "prod";
  const normStaging = normalizeComparableEndpoint(STATE.stagingApiUrl || DEFAULT_STAGING_API_URL);
  if ((normStaging && normEp === normStaging) || normEp.includes(DEFAULT_STAGING_ENV_ID) || srv === "staging") return "staging";
  return "prod";
}

export function formatEndpointShort(/** @type {unknown} */ rawUrl) {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "未配置";
  try {
    const u = new URL(clean);
    const h = u.hostname.toLowerCase();
    if (h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1") {
      return u.port ? `:${u.port}` : h;
    }
    const cloudMatch = h.match(/^([a-z0-9-]+?)(?:-\d+)?\.ap-[a-z0-9-]+\.app\.tcloudbase\.com$/);
    if (cloudMatch?.[1]) return cloudMatch[1];
    return u.host.length > 28 ? `${u.host.slice(0, 26)}…` : u.host;
  } catch {
    return clean.length > 28 ? `${clean.slice(0, 26)}…` : clean;
  }
}

export function inferEndpointStage(/** @type {unknown} */ rawUrl) {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "";
  if (isLoopbackApiUrl(clean)) return "local";
  const norm = normalizeComparableEndpoint(clean);
  const normProd = normalizeComparableEndpoint(STATE.prodApiUrl);
  if (normProd && norm === normProd) return "prod";
  const normStaging = normalizeComparableEndpoint(STATE.stagingApiUrl || DEFAULT_STAGING_API_URL);
  if (norm.includes(DEFAULT_STAGING_ENV_ID) || (normStaging && norm === normStaging && normStaging !== normProd)) return "staging";
  return isValidHttpUrl(clean) ? "prod" : "";
}

export function isWorkstationProdLockedAgainstLocal() {
  const snap = STATE.wsSnapshot;
  if (!snap || snap.cloudEnvStage !== "prod") return false;
  const locked = snap.prodSwitchStatus?.prodEndpointLocked ?? (snap.config?.prodEndpointLocked !== false);
  return Boolean(locked && getActiveDbMode() !== "prod");
}

export function computeDualEnvState() {
  const webMode = getActiveDbMode();
  const wsOnline = Boolean(STATE.wsOnline);
  const snap = STATE.wsSnapshot;
  const wsEndpointUrl = String(snap?.config?.cloudEndpointUrl || "").trim();
  const wsEndpointShort = wsEndpointUrl ? formatEndpointShort(wsEndpointUrl) : "";
  const rawStage = snap?.cloudEnvStage;
  const wsStage = (rawStage === "prod" || rawStage === "staging" || rawStage === "local")
    ? rawStage
    : inferEndpointStage(wsEndpointUrl);
  const prodLocked = Boolean(snap?.prodSwitchStatus?.prodEndpointLocked ?? (snap?.config?.prodEndpointLocked !== false));
  const hasProdRefresh = Boolean(snap?.prodSwitchStatus?.hasProdDeviceRefreshToken || snap?.config?.hasDeviceRefreshToken);
  const hbCheck = STATE.health?.checks?.workstationHeartbeat;
  const heartbeatStale = hbCheck?.status === "red";
  const heartbeatAgeMin = Math.round(Number(hbCheck?.metrics?.ageMin || 0));
  const localRef = STATE.localDevApiUrl
    || (typeof location !== "undefined" && isLoopbackOriginPage() ? `${location.origin}/wxtz-api` : "")
    || (isLoopbackApiUrl(STATE.endpointUrl) ? STATE.endpointUrl : "http://127.0.0.1:3880/wxtz-api");
  const hasWsInfo = wsOnline && Boolean(snap);
  let kind = "local_drill";
  if (hasWsInfo && wsStage !== "prod" && (
    webMode === "prod"
    || (webMode === "local" && Boolean(wsEndpointUrl) && !isEquivalentLoopbackApi(wsEndpointUrl, localRef))
  )) {
    kind = "split_ws_on_local";
  } else if (webMode === "local" && hasWsInfo && wsStage === "prod") {
    kind = "split_web_local_ws_prod";
  } else if (webMode === "prod" && !wsOnline && heartbeatStale) {
    kind = "prod_heartbeat_stale";
  } else if (webMode === "prod") {
    kind = "prod_synced";
  } else if (webMode === "staging") {
    kind = "staging_drill";
  } else {
    kind = "local_drill";
  }
  return {
    kind, webMode, wsOnline, wsStage, wsEndpointUrl, wsEndpointShort,
    prodLocked, hasProdRefresh, heartbeatStale, heartbeatAgeMin,
  };
}

export async function refreshLoopbackWorkstationToken(force = false) {
  const bearer = String(STATE.localDevAdminToken || STATE.adminToken || "").trim();
  if (!isLoopbackOriginPage() || !bearer) return "";
  const customWsPort = hasCustomLoopbackWorkstationPort();
  const isolatedLocalDev = isIsolatedLocalDevPage();
  const existing = String(STATE.workstationToken || localStorageGet(WS_TOKEN_STORAGE_KEY) || "").trim();
  if ((customWsPort || isolatedLocalDev) && existing) {
    STATE.workstationToken = existing;
    return existing;
  }
  if (!force && existing) {
    STATE.workstationToken = existing;
    return existing;
  }
  try {
    const tokenUrl = customWsPort
      ? `/__dev/workstation-token?wsPort=${resolveLoopbackWorkstationPort()}`
      : "/__dev/workstation-token";
    const res = await fetch(tokenUrl, { headers: { Authorization: `Bearer ${bearer}` } });
    const info = res.ok ? await res.json() : null;
    if (typeof info?.token === "string" && info.token.trim()) {
      STATE.workstationToken = info.token.trim(); localStorageSet(WS_TOKEN_STORAGE_KEY, STATE.workstationToken);
      return STATE.workstationToken;
    }
  } catch (err) { console.warn("[admin] refreshLoopbackWorkstationToken failed:", errMsg(err)); }
  return "";
}

const canAutoRefreshWsToken = () =>
  isLoopbackOriginPage()
  && isAdminAuthed()
  && (!(hasCustomLoopbackWorkstationPort() || isIsolatedLocalDevPage()) || !STATE.workstationToken);

/** @param {number | undefined} [weaverCount] */
export function computeDispatchWaveTimeoutMs(weaverCount = 1) {
  const n = Math.max(1, Math.floor(Number(weaverCount) || 1));
  return Math.max(120_000, Math.min(2_400_000, 60_000 + n * 35_000));
}

export async function callWorkstation(/** @type {string} */ route, /** @type {unknown} */ body = undefined, /** @type {{ timeoutMs?: number; signal?: AbortSignal; _retried?: boolean }} */ reqOpts = {}) {
  const headers = workstationHeaders(body !== undefined ? { "Content-Type": "application/json" } : {});
  const signal = timeoutSignal(reqOpts.timeoutMs ?? 15_000, reqOpts.signal);
  const opts = { method: body !== undefined ? "POST" : "GET", headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), ...(signal ? { signal } : {}) };
  let res;
  try { res = await fetch(`${WORKSTATION_HTTP}${route}`, opts); }
  catch (err) { throw new Error(formatWorkstationError(err)); }
  let json;
  try { json = await parseJsonResponse(res); }
  catch (parseErr) {
    if ((res.status === 401 || res.status === 403) && !reqOpts._retried && canAutoRefreshWsToken()) {
      STATE.workstationToken = ""; localStorageSet(WS_TOKEN_STORAGE_KEY, "");
      if (await refreshLoopbackWorkstationToken(true)) return callWorkstation(route, body, { ...reqOpts, _retried: true });
    }
    throw parseErr;
  }
  const errCode = typeof json?.code === "string" ? json.code : "";
  const isWsAuthErr = (res.status === 401 || res.status === 403)
    && errCode !== "PROD_AUTH_REQUIRED"
    && errCode !== "PROD_ENDPOINT_LOCKED"
    && (!errCode || errCode === "UNAUTHORIZED" || errCode === "FORBIDDEN");
  if (isWsAuthErr && !reqOpts._retried && canAutoRefreshWsToken()) {
    STATE.workstationToken = ""; localStorageSet(WS_TOKEN_STORAGE_KEY, "");
    if (await refreshLoopbackWorkstationToken(true)) return callWorkstation(route, body, { ...reqOpts, _retried: true });
  }
  if (!json.ok) {
    /** @type {Error & { code?: string, status?: number }} */
    const err = new Error(json.message || "本机工作站调用失败");
    if (errCode) err.code = errCode;
    err.status = res.status;
    throw err;
  }
  return json.data;
}
let lastSyncedCredentialKey = "", pendingVisibilitySync = false, visibilityListenerBound = false;
function ensureVisibilitySyncListener() {
  if (visibilityListenerBound || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  visibilityListenerBound = true;
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && pendingVisibilitySync && STATE.wsOnline && isAdminAuthed()) { pendingVisibilitySync = false; void syncCredentialsToWorkstation(); }
  });
}

/** @param {boolean | { force?: boolean; deviceId?: string; deviceRefreshToken?: string }} [force] */
export async function syncCredentialsToWorkstation(force = false) {
  if (!STATE.wsOnline || !isAdminAuthed()) return false;
  if (isWorkstationProdLockedAgainstLocal()) return false;
  const opts = typeof force === "object" && force ? force : {};
  const credKey = `${STATE.endpointUrl}|${STATE.adminToken}|${opts.deviceId || ""}`;
  const isForced = force === true || Boolean(opts.force);
  if (!isForced && credKey === lastSyncedCredentialKey) return false;
  pendingVisibilitySync = false;
  try {
    await callWorkstation("/api/workstation/config", {
      cloudEndpointUrl: STATE.endpointUrl,
      cloudAdminToken: STATE.adminToken,
      ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
      ...(opts.deviceRefreshToken ? { deviceRefreshToken: opts.deviceRefreshToken } : {}),
    });
    lastSyncedCredentialKey = credKey; STATE.wsSyncWarning = "";
    return true;
  } catch (err) {
    STATE.wsSyncWarning = errMsg(err); console.warn("[admin] syncCredentialsToWorkstation failed:", STATE.wsSyncWarning);
    return false;
  }
}
const WS_BACKOFF_MS = [4000, 8000, 15000];
/** @type {Record<string, import("./adminTypes.d.ts").AutopilotUiMode>} */
const MODE_FROM_WS = { assist_fill: "assist", full_auto: "full", confirm_once: "confirm" };
let wsConn = /** @type {WebSocket | null} */ (null), wsReconnectTimer = /** @type {ReturnType<typeof setTimeout> | null} */ (null), wsReconnectStep = 0;

export function connectWorkstationWs(/** @type {(() => void) | undefined} */ onUpdate, /** @type {{ forceReconnect?: boolean }} */ opts = {}) {
  if (typeof WebSocket === "undefined") return { started: false, reason: "unsupported" };
  if (opts?.forceReconnect) {
    if (wsReconnectTimer !== null) clearTimeout(wsReconnectTimer); wsReconnectTimer = null; wsReconnectStep = 0;
    lastSyncedCredentialKey = "";
    if (wsConn) { const prev = wsConn; wsConn = null; STATE.wsOnline = false; try { prev.close(); } catch (err) { console.warn("[admin] ws close failed:", errMsg(err)); } }
  } else if (wsConn && (wsConn.readyState === WebSocket.OPEN || wsConn.readyState === WebSocket.CONNECTING)) {
    return { started: true, reason: wsConn.readyState === WebSocket.OPEN ? "already_open" : "connecting" };
  }
  try {
    const ws = (wsConn = new WebSocket(buildWorkstationWsUrl()));
    ws.addEventListener("open", () => {
      if (wsConn !== ws) return;
      wsReconnectStep = 0; STATE.wsOnline = true; addLog("本机电脑助手 WebSocket 已连接在线");
      if (typeof document !== "undefined" && document.hidden === true) { pendingVisibilitySync = true; ensureVisibilitySyncListener(); }
      else { pendingVisibilitySync = false; void syncCredentialsToWorkstation(); }
      onUpdate?.();
    });
    ws.addEventListener("message", (ev) => {
      if (wsConn !== ws) return;
      try {
        const msg = JSON.parse(String(ev.data || "{}"));
        if (msg.type !== "workstation_state" || !msg.data) return;
        STATE.wsSnapshot = msg.data;
        if (msg.data.lastSelfCheck) STATE.selfCheckReport = msg.data.lastSelfCheck;
        const modeKey = typeof msg.data.config?.autopilotMode === "string" ? msg.data.config.autopilotMode : "";
        if (modeKey && MODE_FROM_WS[modeKey]) STATE.mode = MODE_FROM_WS[modeKey];
        onUpdate?.();
      } catch (err) { console.warn("[admin] ws message parse failed:", errMsg(err)); }
    });
    ws.addEventListener("close", () => {
      if (wsConn !== ws) return;
      wsConn = null;
      lastSyncedCredentialKey = "";
      const was = STATE.wsOnline; STATE.wsOnline = false;
      if (was) { addLog("本机电脑助手连接已断开，自动切入离线兜底态"); onUpdate?.(); }
      if (!wsReconnectTimer) {
        const base = WS_BACKOFF_MS[Math.min(wsReconnectStep, 2)] ?? 3000; wsReconnectStep = Math.min(wsReconnectStep + 1, 2);
        wsReconnectTimer = setTimeout(() => { wsReconnectTimer = null; connectWorkstationWs(onUpdate); }, base + Math.floor(Math.random() * Math.round(base * 0.25)));
      }
    });
    let errClosing = false;
    ws.addEventListener("error", () => { if (errClosing) return; errClosing = true; try { ws.close(); } catch (err) { console.warn("[admin] ws error close failed:", errMsg(err)); } });
    return { started: true, reason: "connecting" };
  } catch (err) { STATE.wsOnline = false; return { started: false, reason: location.protocol === "https:" ? "mixed_content" : "error", error: errMsg(err) }; }
}

export async function bootstrapEndpoint() {
  syncAdminUserFromToken();
  if (location.hostname.endsWith(".tcloudbaseapp.com")) {
    if (!STATE.endpointUrl) {
      STATE.endpointUrl = `https://${location.hostname.replace(/\.tcloudbaseapp\.com$/, "")}.ap-shanghai.app.tcloudbase.com/wxtz-api`;
      storageSet(ENDPOINT_SESSION_KEY, STATE.endpointUrl);
    }
    return syncAdminUserFromToken();
  }
  STATE.localDevIsolated = false;
  if (location.protocol === "http:") {
    try {
      const res = await fetch("/__dev/bootstrap"), info = res.ok ? await res.json() : null;
      if (info?.mode === "local-dev" && info.apiUrl) {
        STATE.localDevApiUrl = info.apiUrl;
        STATE.localDevIsolated = Boolean(
          info.isolated === true
          || info.mockPorts === true
          || (typeof info.runId === "string" && info.runId.trim() !== "" && info.runId.trim() !== "local"),
        );
        if (info.adminToken) STATE.localDevAdminToken = info.adminToken;
        if (typeof info.prodApiUrl === "string" && isValidHttpUrl(info.prodApiUrl)) {
          STATE.prodApiUrl = info.prodApiUrl;
        }
        const nextStaging = typeof info.stagingApiUrl === "string" && isValidHttpUrl(info.stagingApiUrl)
          ? info.stagingApiUrl
          : (typeof info.cloudApiUrl === "string" && isValidHttpUrl(info.cloudApiUrl) ? info.cloudApiUrl : "");
        const prodRef = STATE.prodApiUrl || DEFAULT_PROD_API_URL;
        if (nextStaging && normalizeComparableEndpoint(nextStaging) !== normalizeComparableEndpoint(prodRef)) {
          STATE.stagingApiUrl = nextStaging; STATE.cloudApiUrl = nextStaging;
        } else {
          STATE.stagingApiUrl = DEFAULT_STAGING_API_URL; STATE.cloudApiUrl = prodRef;
        }
      }
    } catch (err) { console.warn("[admin] dev bootstrap failed:", errMsg(err)); }
  }
  const isLoop = !STATE.endpointUrl || isEquivalentLoopbackApi(STATE.endpointUrl, STATE.localDevApiUrl || `${location.origin}/wxtz-api`);
  const applyCreds = (/** @type {string} */ url, /** @type {string} */ tok) => {
    STATE.endpointUrl = url; STATE.adminToken = tok;
    storageSet(ENDPOINT_SESSION_KEY, url); storageSet(JWT_SESSION_KEY, tok); syncAdminUserFromToken();
  };
  let savedMode = localStorageGet(DB_MODE_STORAGE_KEY);
  if (savedMode === "cloud") {
    savedMode = "staging";
    localStorageSet(DB_MODE_STORAGE_KEY, "staging");
  }
  if (savedMode === "staging" && (!STATE.endpointUrl || !isAdminAuthed() || isLoop)) {
    applyCreds(STATE.stagingApiUrl || DEFAULT_STAGING_API_URL, getStoredStageJwt("staging") || (isLoop ? "" : STATE.adminToken));
  } else if (savedMode === "prod" && STATE.prodApiUrl && (!STATE.endpointUrl || !isAdminAuthed() || isLoop)) {
    applyCreds(STATE.prodApiUrl, getStoredStageJwt("prod") || (isLoop ? "" : STATE.adminToken));
  } else if (STATE.localDevApiUrl && STATE.localDevAdminToken && (isLoop || (savedMode === "prod" && !STATE.prodApiUrl))) {
    applyCreds(STATE.localDevApiUrl, STATE.localDevAdminToken);
  }
  if (isLoopbackOriginPage() && (STATE.localDevAdminToken || isAdminAuthed())) {
    const customWsPort = hasCustomLoopbackWorkstationPort();
    const isolatedLocalDev = isIsolatedLocalDevPage();
    if (customWsPort || !isolatedLocalDev) {
      await refreshLoopbackWorkstationToken(!customWsPort && !isolatedLocalDev);
    }
  }
}

/** @typedef {import("./adminTypes.d.ts").AdminInboxTaskRaw & { photoUrls?: unknown; photoSlots?: { frontOnScaleCard?: unknown; sidePlumpness?: unknown } | null; photoFileIds?: unknown[]; aftersaleNote?: string; safeProofText?: string; courierName?: string; courierPhone?: string; stationPhone?: string; aftersaleReturnTrackingNo?: string; sampleTrackingNo?: string; sampleShippingMode?: string; smartAddr?: string; scene?: string; targetId?: string; skuName?: string; skuCode?: string; duplicateFlag?: boolean }} InboxRawExt */
function collectReviewPhotoObjects(/** @type {InboxRawExt} */ r) {
  const seen = new Set(), labels = ["正面照", "侧面照", "细节图 3", "细节图 4"];
  const raw = [
    ...(Array.isArray(r?.photoUrls) ? r.photoUrls : r?.photoUrls && typeof r.photoUrls === "object" ? Object.values(r.photoUrls) : []),
    r?.photoSlots?.frontOnScaleCard, r?.photoSlots?.sidePlumpness, ...(Array.isArray(r?.photoFileIds) ? r.photoFileIds : []),
  ];
  const urls = raw.map((u) => String(u ?? "").trim()).filter((s) => s && !seen.has(s) && seen.add(s));
  if (!urls.length) return [{ label: "正面照", url: "", cap: "该审照单未附带外链图，可核对包裹信息后直接拍板", refTitle: "SKU 正面标准参考图", refCap: "基准：五官对称、比例饱满、收口齐平" }];
  return urls.slice(0, 4).map((u, idx) => ({
    label: labels[idx] || `照片 ${idx + 1}`, url: isSafeImageHref(u) ? u : "",
    cap: isSafeImageHref(u) ? `${labels[idx] || "成品实拍"}（点击放大查细节）` : `文件ID：${u.slice(0, 36)}`,
    refTitle: `${labels[idx] || "SKU"} 标准参考图`,
    refCap: idx === 0 ? "基准：五官对称度、直绣清晰度、整体比例" : "基准：侧面饱满度、收口平整无露棉",
  }));
}
/** @type {Record<string, string>} */
const PKG_LBL = { pending_dispatch: "待排单", offered: "待织女接单", making: "制作中", photo_review: "待审核照片", ready_to_ship: "待发货", shipped: "已发货", signed: "已签收", manual_hold: "待人工改派" };
/** @type {Record<string, [string, string, string]>} */
const FUNNEL_META = {
  apply_entry: ["旧作初筛", "通过，发试钩图解", "稍后处理"], trial_make: ["试钩审照", "通过，发寄样地址", "稍后处理"],
  sample_inspect: ["实物验收", "实物合格，发签约", "不通过"], wait_capacity: ["等候放行", "放行签约", "稍后处理"],
  pending_contract: ["待开通", "确认开通", "稍后处理"],
};
/** @type {Record<string, [string, string, string, (c: InboxRawExt, ext: string, note: string) => string, (c: InboxRawExt, ext: string, ct: string) => Partial<import("./adminTypes.d.ts").AdminInboxTask>]>} */
const AS_COPY = {
  pending_review: [
    "待审售后", "确认已退单（按阶段止损）", "买家已撤回 / 解除冻结",
    (c, _ext) => `当前${(c.status && PKG_LBL[c.status]) || c.status}（已自动冻结派单与寄件）。${c.aftersaleNote || "可在飞鸽沟通挽留，买家撤回后自动解冻，或直接点确认已退单。"}`,
    (c, ext) => ({ addrSmartText: c.safeProofText || `订单 ${ext} 正在手工制作中` }),
  ],
  cancel_pickup_pending: [
    "撤回预约寄件", "确认已取消寄件（转余货）", "已被揽收 → 升格在途拦截",
    (_c, _e, note) => `助手会自动前往抖店「已寄件」取消寄件；如已手动取消或确认未揽收，可直接点确认转余货。${note}`,
    (c, _e, ct) => ({ addrSmartText: ct || c.packageId }),
  ],
  in_transit_intercept: [
    "在途快递拦截", "拦截退回织女余货（100%保留）", "拦截失败 → 转签收退货",
    (_c, _e, note) => `7 天自动结算已立即冻结。请联系快递网点拦截原路退回织女家或改退平台站点，避免人财两空。${note}`,
    (c, _e, ct) => ({ addrSmartText: ct || c.packageId, hasStationReturnBtn: true }),
  ],
  signed_return_pending: [
    "签收退货跟进", "退货已到站（先付 50% 工价）", "稍后处理",
    (_c, _e, note) => `7 天自动结算已冻结。请等待买家寄回平台退货站点，验收到站后一键发 50% 预付工价并入库重售。${note}`,
    (c, _e, ct) => ({ addrSmartText: [c.aftersaleReturnTrackingNo && `退回单号 ${c.aftersaleReturnTrackingNo}`, ct].filter(Boolean).join(" · ") || c.packageId }),
  ],
};

export function buildInboxTasksFromOverview(/** @type {import("./adminTypes.d.ts").AdminOverview | null | undefined} */ ov) {
  if (!ov) return [];
  /** @type {import("./adminTypes.d.ts").AdminInboxTask[]} */
  const tasks = [];
  const mk = (/** @type {string} */ id, /** @type {string} */ kind, /** @type {string} */ title, /** @type {string} */ sub, /** @type {string} */ primaryLabel, /** @type {string} */ secondaryLabel, /** @type {import("./adminTypes.d.ts").AdminInboxTaskRaw} */ raw, /** @type {Partial<import("./adminTypes.d.ts").AdminInboxTask>} */ extra = {}) =>
    tasks.push({ id, kind, title, sub, primaryLabel, secondaryLabel, raw, done: false, doneText: "", ...extra });
  for (const c of /** @type {InboxRawExt[]} */ (ov.aftersaleCases || [])) {
    const sp = c.aftersaleState ? AS_COPY[c.aftersaleState] : undefined;
    if (!sp) continue;
    const ext = (c.externalOrderIds || []).slice(0, 2).join(" / ") || c.packageId || "", note = c.aftersaleNote ? `备注：${c.aftersaleNote}` : "";
    const sku = c.aftersaleState === "pending_review" ? (c.skuSummary || "订单包裹") : (c.skuSummary || c.packageId || "");
    const ct = [c.trackingNo && `单号 ${c.trackingNo}`, c.courierName && `快递员 ${c.courierName}`, c.courierPhone, c.stationPhone && `网点 ${c.stationPhone}`].filter(Boolean).join(" · ");
    mk(`as:${c.packageId}`, "aftersale", `${sp[0]} ${ext} · ${sku}`, sp[3](c, ext, note), sp[1], sp[2], c, sp[4](c, ext, ct));
  }
  for (const rf of ov.pendingRefunds || []) {
    mk(`mprf:${rf._id}`, "mp_refund", `买家申请退款 · ¥${fenToYuan(rf.amountFen || 0)}`, rf.reason || "买家发起退款申请", "同意退款", "驳回退款", rf);
  }
  for (const r of /** @type {InboxRawExt[]} */ (ov.escalatedReviews || [])) {
    const isTrial = /trial/.test(`${r._id || ""}${r.scene || ""}`) || String(r.targetId || "").startsWith("funnel_");
    const who = r.weaverName || r.weaverNo || "", photos = collectReviewPhotoObjects(r);
    const sku = [r.skuName || r.skuCode].filter(Boolean).join(" · ") || (isTrial ? "新人试钩照片" : "成品照片");
    mk(`rev:${r._id}`, "review", who ? `${who} · ${sku}` : `${sku} · 待审核`,
      `正面 + 侧面 ${photos.length || 2} 张实拍${r.duplicateFlag ? " · 疑似重复照" : ""}`, "通过", "退回重钩", r,
      { photos, rejectChips: ["太松", "偏小", "歪了", "有线头", "脏了"], hasRetakeBtn: true });
  }
  for (const w of ov.doudianAddressTodos || []) {
    if (w.doudianAddrSyncState === "cold_evicted") continue;
    const who = w.doudianAddressAlias || w.weaverNo || "织女";
    const title = w.doudianAddrSyncState === "dirty_addr_changed" ? `${who}换了收货地址，抖店里还没改` : `${who}还没录进抖店地址库`;
    mk(`addr:${w.userId}`, "address_sync", title, w.smartFillLine || "在抖店地址库保存后点确认，系统会自动接着发", "确认已填好", "暂不启用", w,
      { addrSmartText: w.smartFillLine || w.doudianAddressAlias || w.weaverNo || w.userId, missingSendAddr: !w.address });
  }
  for (const p of ov.manualHoldPackages || []) {
    mk(`hold:${p._id}`, "manual_hold", `包裹需要改派给其他织女（${(p.orderIds || []).length || 1} 笔订单）`, "点击后重新放回排单池，自动分给空闲织女", "改派其他人", "稍后处理", p);
  }
  for (const f of /** @type {InboxRawExt[]} */ (ov.funnelCandidates || [])) {
    const [step, pLbl, sLbl] = (f.stage && FUNNEL_META[f.stage]) || /** @type {[string, string, string]} */ (FUNNEL_META.pending_contract);
    const pickupChoice = (f.userId ? STATE.pickupChoices.get(f.userId) : "") || (f.sampleShippingMode === "self_dropoff" ? "self_dropoff" : "auto_pickup");
    mk(`funnel:${f.userId}:${f.stage}`, "funnel", `新人 ${f.realName || f.nickname || f.weaverNo || "新织女"} · ${step}`,
      f.sampleTrackingNo ? `寄样快递单号 ${f.sampleTrackingNo}` : "点击确认后自动进入下一步", pLbl, sLbl, f, f.stage === "sample_inspect" ? { pickupChoice } : {});
  }
  for (const k of /** @type {InboxRawExt[]} */ (ov.pendingStarterKits || [])) {
    mk(`kit:${k.userId}`, "starter_kit", `${[k.realName, k.weaverNo].filter(Boolean).join(" · ") || "新织女"} · 待寄袋码与新手包`,
      k.smartAddr || "复制地址寄出后，填入快递单号点确认", "确认已寄出", "稍后处理", k, { addrSmartText: k.smartAddr || "" });
  }
  for (const b of ov.openSettlementBatches || []) {
    const bid = b._id || "";
    mk(`payout:${bid}`, "payout", `工资已算好，${b.payeeCount || 0} 人共 ¥${fenToYuan(b.totalAmountFen || 0)}`,
      "网银汇款完成后点确认入账，有退票可单人勾选剔除", "核销并入账", "下载打款表", b, { batchId: bid });
  }
  for (const tk of ov.openTickets || []) {
    const content = String(tk.content || "");
    if (tk.type === "after_sale" || tk.type === "order_issue" || /包裹异常|退单预警|超时/.test(content)) {
      mk(`tkt:${tk._id}`, "ticket_alert", content.slice(0, 68) || `异常工单 ${tk._id}`,
        content.length > 68 ? content : "来自抖店包裹/售后自动巡检预警，联系处理后可直接标记办结。", "标记已处理", "去客服页查看详情", tk);
    }
  }
  for (const pkg of ov.inTransitPackages || []) {
    const pid = pkg.packageId || "", ext = pkg.orderId || pid;
    if (pid) mk(`sign:${pid}`, "manual_sign", `在途包裹 ${pkg.trackingNo || ext}`,
      `订单 ${ext} · 如物流已实际签收但抖店未回传，可直接点确认签收解冻织女工价。`, "确认已签收（解冻工价）", "稍后再看", pkg);
  }
  return tasks;
}

/**
 * @template T
 * @template [F=undefined]
 * @param {() => Promise<T>} fetchFn
 * @param {(res: T) => void} applyFn
 * @param {F} [fallback]
 */
async function authedLoad(fetchFn, applyFn, fallback = /** @type {F} */ (undefined)) {
  if (!isAdminAuthed()) return fallback;
  const epoch = STATE.authEpoch, res = await fetchFn();
  if (epoch !== STATE.authEpoch || !isAdminAuthed()) return fallback;
  applyFn(res);
  return res;
}
export const refreshOverview = () => authedLoad(() => callAdmin("admin.overview", {}), (ov) => {
  STATE.overview = ov;
  if (ov?.envStage === "local" || ov?.envStage === "staging" || ov?.envStage === "prod") STATE.serverEnvStage = ov.envStage;
  if (typeof ov?.d1SlotsUsed === "number") STATE.d1SlotsUsed = ov.d1SlotsUsed;
  if (typeof ov?.d2SlotsUsed === "number") STATE.d2SlotsUsed = ov.d2SlotsUsed;
  STATE.tasks = buildInboxTasksFromOverview(ov);
  if (!STATE.tasks.some((t) => t.id === STATE.selectedId) && !STATE.resolvedToday.some((t) => t.id === STATE.selectedId)) STATE.selectedId = STATE.tasks[0]?.id || "";
}, null);
export const loadSettings = () => authedLoad(() => callAdmin("admin.getSettingsSnapshot", {}), (snap) => {
  STATE.settings = snap;
  if (!STATE.bagBindWeaver && snap?.bagStickers?.weavers?.[0]) STATE.bagBindWeaver = snap.bagStickers.weavers[0].weaverId;
}, null);
export const loadCatalogStudio = () => authedLoad(() => callAdmin("admin.listCatalogStudioAssets", {}), (assets) => {
  STATE.studioAssets = {
    patterns: Array.isArray(assets?.patterns) ? assets.patterns : [],
    styles: Array.isArray(assets?.styles) ? assets.styles : [],
    products: Array.isArray(assets?.products) ? assets.products : [],
    yarns: Array.isArray(assets?.yarns) ? assets.yarns : [],
  };
  const firstStyle = STATE.studioAssets.styles[0];
  if (!STATE.activeProdKey && !STATE.prodDraftRestored && firstStyle) loadStyleIntoStudio(firstStyle._id);
}, null);
/** @param {ReadonlyArray<{ _id?: string; status?: string }> | null | undefined} styles @param {unknown} rawSasaPct */
export function computeSafeStockShareAllocation(styles, rawSasaPct) {
  const parsed = rawSasaPct === "" || rawSasaPct === null || rawSasaPct === undefined ? NaN : Number(rawSasaPct);
  const sasaPct = Number.isFinite(parsed) ? Math.min(100, Math.max(0, Math.round(parsed))) : 70;
  const restPct = Math.max(0, 100 - sasaPct);
  const activeStyles = [...new Set(
    (Array.isArray(styles) ? styles : [])
      .filter((s) => !s?.status || s.status === "active")
      .map((s) => String(s?._id || "").trim())
      .filter(Boolean),
  )];
  const otherStyles = activeStyles.filter((c) => c !== "TZ-SASA-01");
  /** @type {Record<string, number>} */
  const shareWeights = { "TZ-SASA-01": sasaPct };
  const eachPct = otherStyles.length > 0 && restPct > 0 ? Number((restPct / otherStyles.length).toFixed(4)) : 0;
  for (const code of otherStyles) setDictEntry(shareWeights, code, eachPct);
  const fmtPct = (/** @type {number} */ n) => String(Number(n.toFixed(2)));
  const label = activeStyles.length === 0
    ? `主款 TZ-SASA-01 工时占比（%，其余在售款平分剩余 ${fmtPct(restPct)}%）`
    : otherStyles.length === 0
      ? "主款 TZ-SASA-01 工时占比（%，当前仅此 1 款在售）"
      : otherStyles.length <= 4
        ? `主款 TZ-SASA-01 工时占比（%，其余 ${otherStyles.length} 款平分 ${fmtPct(restPct)}%：${otherStyles.map((c) => `${c} ${fmtPct(eachPct)}%`).join("、")}）`
        : `主款 TZ-SASA-01 工时占比（%，${otherStyles.slice(0, 3).join("、")} 等 ${otherStyles.length} 款各 ${fmtPct(eachPct)}%）`;
  return { sasaPct, restPct, activeStyles, otherStyles, eachPct, shareWeights, label };
}
export function loadStyleIntoStudio(/** @type {string} */ skuCode) {
  const st = (STATE.studioAssets.styles || []).find((s) => s._id === skuCode);
  if (!st) return;
  const prod = (STATE.studioAssets.products || []).find((p) => p.skuCode === skuCode);
  const pat = (STATE.studioAssets.patterns || []).find((p) => p._id === st.patternId || p.skuCode === skuCode);
  const selectedYarns = Object.fromEntries((st.yarnBom || []).map((i) => [i.yarnCode, i.netWeightG]));
  if (!Object.keys(selectedYarns).length && STATE.studioAssets.yarns[0]) setDictEntry(selectedYarns, STATE.studioAssets.yarns[0]._id, 20);
  const parts = Array.isArray(pat?.parts) && pat.parts.length
    ? pat.parts.map((pt) => ({
        name: pt.partName || "主体",
        rounds: (pt.steps || []).map((rd, i) => ({
          r: `R${rd.rowNo ?? i + 1}`, text: rd.text || "",
          sts: Number(rd.stitchCount ?? 6), note: rd.note || "", videoId: rd.videoId || "",
        })),
      }))
    : defaultProdDraft().parts;
  const custExtra = 1000;
  const yuan = (/** @type {unknown} */ fen, /** @type {number} */ fb) => Number((Number(fen ?? fb) / 100).toFixed(2));
  STATE.activeProdKey = skuCode; STATE.prodDraftRestored = false;
  STATE.prod = {
    title: prod?.title || st.name || skuCode, skuCode: st._id, patternId: st.patternId || pat?._id || "pat_sasa_01",
    shipMode: prod?.saleType === "ready_stock" ? "spot_48" : "presale_5", standardMin: Number(st.standardMin ?? 90),
    priceYuan: prod ? yuan(prod.priceFen, 5800) : 58, craftFeeYuan: yuan(st.craftFeeFen, 2800),
    yarnPoolYuan: yuan(st.yarnPoolAccrualFen, 400), wasteRateBp: Number(st.wasteRateBp ?? 1000),
    shipShareYuan: yuan(st.weaverShipShareFen, 300), accessoryYuan: yuan(st.extraAccessoryCostFen, 0),
    enableCustom: true, customExtraYuan: yuan(custExtra, 1000),
    customCraftBonusYuan: yuan(st.customCraftBonusFen, 500), isZeroProfitSku: Boolean(st.isZeroProfitSku), autoSyncDoudianStock: st.autoSyncDoudianStock !== false,
    isCreatorCollab: st.ownerType === "creator", creatorName: st.creatorUserId || "",
    royaltyYuan: yuan(st.royaltyFen, 0), trafficPct: Math.round(Number(st.trafficCommissionBp ?? 0) / 100),
    qcOwner: st.qcOwner || "reviewer_or_admin", douyinTemplateId: STATE.prod?.douyinTemplateId || "3858030749064233873",
    leafCategoryId: STATE.prod?.leafCategoryId || "1000005698", publishMode: "save_draft",
    selectedYarns, activePartIdx: 0, parts, curPreviewRound: 0,
  };
}
export const loadWeaversAndReviewers = () => authedLoad(
  () => Promise.all([callAdmin("admin.listWeavers", {}), callAdmin("admin.listReviewers", {})]),
  ([wRes, revRes]) => {
    STATE.weavers = wRes?.weavers || []; STATE.reviewers = Array.isArray(revRes) ? revRes : [];
    STATE.d1SlotsUsed = wRes?.d1SlotsUsed ?? STATE.d1SlotsUsed; STATE.d2SlotsUsed = wRes?.d2SlotsUsed ?? STATE.d2SlotsUsed;
  },
);
export const loadRecruitState = () => authedLoad(() => callAdmin("admin.getRecruitAdminState", {}), (r) => { if (r) STATE.recruitState = r; });
export const loadAnalytics = () => authedLoad(() => callAdmin("admin.getAnalyticsSummary", {}), (r) => { if (r) STATE.analytics = r; });
export const loadTickets = () => authedLoad(() => callAdmin("admin.listTickets", {}), (r) => {
  STATE.tickets = Array.isArray(r) ? r : [];
  if (!STATE.tickets.some((t) => t._id === STATE.csSelectedId)) STATE.csSelectedId = STATE.tickets[0]?._id || "";
});
export async function loadWorkstationRiskIncidents(limit = 15) {
  if (!STATE.wsOnline) { STATE.wsRiskIncidents = []; STATE.wsRiskIncidentsLoading = false; return []; }
  STATE.wsRiskIncidentsLoading = true;
  try {
    const data = await callWorkstation(`/api/workstation/risk-incidents?limit=${Math.max(1, Math.min(50, Math.floor(Number(limit) || 15)))}`);
    return (STATE.wsRiskIncidents = STATE.wsOnline && Array.isArray(data?.incidents) ? data.incidents : []);
  } catch { return STATE.wsRiskIncidents; }
  finally { STATE.wsRiskIncidentsLoading = false; }
}
export async function runWorkstationSelfCheckApi({ mode = "light", force = false } = {}) {
  if (!STATE.wsOnline) throw new Error("本机电脑助手未连接，请先启动 npm run workstation");
  STATE.selfCheckRunning = true; STATE.selfCheckError = "";
  try {
    const skipCredPush = isWorkstationProdLockedAgainstLocal();
    const report = await callWorkstation("/api/workstation/self-check", {
      mode, force,
      ...(!skipCredPush && STATE.endpointUrl ? { cloudEndpointUrl: STATE.endpointUrl } : {}),
      ...(!skipCredPush && STATE.adminToken ? { cloudAdminToken: STATE.adminToken } : {}),
    });
    if (report) STATE.selfCheckReport = report;
    return report;
  } catch (err) { STATE.selfCheckError = errMsg(err); throw err; }
  finally { STATE.selfCheckRunning = false; }
}
export const loadSystemHealth = () => authedLoad(async () => {
  /** @type {string[]} */
  const errors = [], catchErr = (/** @type {unknown} */ e) => (errors.push(errMsg(e)), null);
  const [healthRes, dlqRes] = await Promise.all([callAdmin("admin.systemHealthCheck", {}).catch(catchErr), callAdmin("admin.listDeadLetters", { limit: 30 }).catch(catchErr)]);
  return { errors, healthRes, dlqRes };
}, ({ errors, healthRes, dlqRes }) => {
  STATE.healthError = errors.join("；");
  if (healthRes) STATE.health = healthRes;
  STATE.deadLetters = dlqRes && "items" in dlqRes && Array.isArray(dlqRes.items) ? dlqRes.items : STATE.deadLetters;
});

export async function loadTabData(/** @type {string} */ tab) {
  if (!isAdminAuthed()) return;
  const once = (/** @type {unknown} */ v, /** @type {() => Promise<unknown>} */ fn) => (v ? Promise.resolve() : fn());
  const ov = () => once(STATE.overview, refreshOverview), st = () => once(STATE.settings, loadSettings), hl = () => once(STATE.health, loadSystemHealth);
  /** @type {Record<string, () => Promise<unknown>[]>} */
  const loaders = {
    inbox: () => [refreshOverview(), st(), hl(), once(STATE.tickets.length, () => loadTickets().catch((err) => { console.warn("[admin] loadTickets failed:", errMsg(err)); }))],
    cs: () => [loadTickets(), ov()], product: () => [loadCatalogStudio(), ov()], media: () => [loadCatalogStudio(), ov()],
    people: () => (STATE.settingsSection = "weaver", [loadWeaversAndReviewers(), st(), ov()]),
    funnel_cfg: () => (STATE.settingsSection = "weaver", [loadRecruitState(), loadWeaversAndReviewers(), ov()]),
    finance: () => (STATE.settingsSection = "money", [refreshOverview(), loadAnalytics(), st()]),
    analytics: () => (STATE.settingsSection = "more", [refreshOverview(), loadAnalytics(), st(), hl()]),
    csv: () => (STATE.settingsSection = "device", [refreshOverview(), st(), hl()]),
    settings: () => {
      const sec = STATE.settingsSection || "auto";
      const extra = sec === "weaver" ? [loadWeaversAndReviewers(), loadRecruitState()]
        : (sec === "money" || sec === "more") ? [loadAnalytics()] : sec === "device" && STATE.wsOnline ? [loadWorkstationRiskIncidents()] : [];
      return [loadSettings(), loadSystemHealth(), ov(), ...extra];
    },
  };
  if (loaders[tab]) await Promise.all(loaders[tab]());
}
export const getYarnLib = () => (STATE.studioAssets.yarns || []).map((y) => ({
  code: y._id, supCode: y.supplierSkuCode || y._id, name: y.name || y._id, hex: YARN_SWATCH_HEX[y._id] || "#CFD7E8",
  costYuan: Number((Number(y.unitCostFen || 400) / 100).toFixed(2)), unitWeightG: Number(y.unitWeightG || 50), active: y.status === "active", raw: y,
}));

export function calcProductEconomics() {
  const p = STATE.prod, lib = getYarnLib(), wasteRateBp = Math.max(0, Math.min(10000, Math.round(Number(p.wasteRateBp ?? 1000))));
  let rawYarnFen = 0, yarnWithWasteFen = 0;
  const outOfStockYarns = [];
  for (const [code, g] of Object.entries(p.selectedYarns || {})) {
    const y = lib.find((x) => x.code === code), netG = Math.max(0, Math.round(Number(g || 0)));
    if (y && !y.active) outOfStockYarns.push(y.name || code);
    if (netG <= 0) continue;
    const uW = Math.max(1, Math.round(Number(y?.unitWeightG || 50)));
    const uCost = Math.max(0, y && Number.isFinite(Number(y.raw?.unitCostFen)) ? Math.round(Number(y.raw.unitCostFen)) : Math.round((y?.costYuan ?? 4) * 100));
    rawYarnFen += Math.floor((netG * uCost + uW - 1) / uW);
    yarnWithWasteFen += Math.floor((Math.floor((netG * (10000 + wasteRateBp) + 9999) / 10000) * uCost + uW - 1) / uW);
  }
  const accessoryFen = Math.max(0, Math.round(Number(p.accessoryYuan || 0) * 100));
  const totalMaterialFen = yarnWithWasteFen + accessoryFen, materialCostWithWaste = totalMaterialFen / 100;
  const price = Number(p.priceYuan || 0), platformFee = price * 0.05;
  const creatorCost = p.isCreatorCollab ? Number(p.royaltyYuan || 0) + price * (Number(p.trafficPct || 0) / 100) : 0;
  const totalCost = Number(p.craftFeeYuan || 0) + Math.max(Number(p.yarnPoolYuan || 0), materialCostWithWaste) + Number(p.shipShareYuan || 0) + platformFee + creatorCost;
  const netProfit = price - totalCost;
  return {
    rawYarnCost: rawYarnFen / 100, wasteRate: wasteRateBp / 10000, yarnWithWasteFen, accessoryFen, totalMaterialFen, materialCostWithWaste,
    yarnPoolDeficit: Math.round(Number(p.yarnPoolYuan || 0) * 100) < totalMaterialFen, outOfStockYarns, platformFee, creatorCost, totalCost, netProfit,
    marginPct: price > 0 ? (netProfit / price) * 100 : 0,
  };
}
