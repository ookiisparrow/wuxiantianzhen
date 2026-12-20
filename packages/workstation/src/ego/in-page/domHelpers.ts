interface VerifyCenterWindow extends Window {
  __vc_is_render__?: boolean;
}

export interface OrderInputLocator {
  orderIdInput?: string;
  orderSearchTextarea?: string;
}

export interface DomHelpersSnippetParams {
  sharedRulesJs: string;
  verifyRedirectUrlReSource: string;
  authRedirectUrlReSource: string;
  domCaptchaTextReSource: string;
}

export interface SharedAppRulesV1 {
  AFTERSALE_CLOSED_TEXT_STRIP_RE: RegExp;
  stripSyntheticOrderSlot: (id: string) => string;
}

export type GlobalWithSharedAppRules = typeof globalThis & Record<symbol, SharedAppRulesV1>;

export interface InPageDomRisk {
  finalUrl: string;
  authRedirected: boolean;
  captchaDetected: boolean;
}

export interface InPageCarrierCandidate {
  el: HTMLElement;
  code: string;
  text: string;
  priceFen: number;
  priceInfos?: ReadonlyArray<{ logistics_cost?: unknown; insured_cost?: unknown }>;
}

export interface InPageDispatchInput {
  targetOrderIds?: readonly string[];
  parentOrderIdByTarget?: Record<string, string | undefined>;
  knownRefundedOrderIds?: readonly string[];
  weaverNo?: string;
  blockedCarriers?: readonly string[];
  excludedCarriers?: readonly string[];
  preferJdUrgentRelay?: boolean;
  primaryCarrier?: string;
  fallbackCarrier?: string;
  maxFreightFen?: number;
}

export interface InPageLocator {
  orderIdInput?: string;
  orderSearchTextarea?: string;
  drawerContainer?: string;
  aftersaleStatusInput?: string;
  searchButtonText?: string;
  openDrawerButtonText?: string;
  senderAddressTrigger?: string;
  carrierCardSelector?: string;
  shippedTabText?: string;
  submitButtonRegex?: string;
  smartFillTextarea?: string;
  smartFillActionText?: string;
  contactNameInput?: string;
  contactPhoneInput?: string;
  detailAddressInput?: string;
  aftersaleRemarkInput?: string;
  smsCodeInput?: string;
}

export interface InPageDomHelpersRuntime {
  sleepIn: (ms: number) => Promise<void>;
  waitUntil: <T>(pred: () => T, timeoutMs?: number, pollMs?: number) => Promise<T>;
  isVis: (el: Element | null | undefined) => boolean;
  norm: (el: Element | null | undefined, compact?: boolean) => string;
  isDisabled: (el: Element | null | undefined) => boolean;
  setNative: (el: HTMLInputElement | HTMLTextAreaElement | Element | null | undefined, val: string, blur?: boolean) => boolean;
  findBtn: (patterns: readonly RegExp[], scope?: ParentNode) => HTMLElement | null;
  findDrawer: (sel?: string) => Element | null;
  findOrderInput: (loc?: OrderInputLocator) => HTMLInputElement | HTMLTextAreaElement | null;
  findTab: (re: RegExp) => HTMLElement | null;
  ensurePendingTab: (clickIfInactive?: boolean) => boolean;
  extractIds: (txt: string | null | undefined) => string[];
  matchSkuExact: (txt: string | null | undefined, code: string | null | undefined) => boolean;
  normCarrier: (raw: string | null | undefined, fallbackRaw?: boolean) => string;
  extractWeaverShortCode: (text: string | null | undefined) => string | undefined;
  matchesWeaverAddressOption: (optionText: string | null | undefined, weaverNo: string | null | undefined) => boolean;
  pickBestCarrier: <T extends InPageCarrierCandidate>(items: readonly T[], inp: InPageDispatchInput, fallbackRaw?: boolean) => T | null;
  isVcDomActive: () => boolean;
  checkPageRiskDom: () => InPageDomRisk;
}

const VALID_PROVINCE_CODE_ALT = "SH|JS|ZJ|AH|BJ|TJ|HE|SX|NM|LN|JL|HL|SD|HA|CQ|SC|GZ|YN|XZ|SN|GS|QH|NX|XJ|FJ|JX|HB|HN|GD|GX|HI";
const DEFAULT_DRAWER_SELECTOR =
  ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']";
const VC_DOM_SELECTOR =
  "#captcha_container, #vc_captcha_wrapper, #vc_loading, .captcha_verify_container, iframe[src*='verifycenter'], iframe[src*='bdturing'], [class*='secsdk-captcha'], [id*='secsdk-captcha']";

export function isElementVisible(el: Element | null | undefined): boolean {
  if (!el || typeof el.getBoundingClientRect !== "function") return false;
  if (el instanceof HTMLElement) {
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) {
      return false;
    }
  }
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

export function normalizeElementText(el: Element | null | undefined, compact = false): string {
  return (el?.textContent ?? "").replace(/\s+/g, compact ? "" : " ").trim();
}

export function isElementDisabled(el: Element | null | undefined): boolean {
  if (!el) return false;
  const disabledProp = "disabled" in el && Boolean((el as HTMLButtonElement | HTMLInputElement).disabled);
  const ariaDisabled = el.getAttribute("aria-disabled") === "true";
  const classDisabled = /(?:^|[-\s_])disabled(?:$|[-\s_])/i.test(String(el.className || ""));
  return disabledProp || ariaDisabled || classDisabled;
}

export function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement | null | undefined,
  val: string,
  blur = false,
): boolean {
  if (!el) return false;
  const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  el.focus();
  if (setter) setter.call(el, String(val));
  else el.value = String(val);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  if (blur) el.dispatchEvent(new Event("blur", { bubbles: true }));
  return true;
}

export function findVisibleButton(
  patterns: readonly RegExp[],
  scope: ParentNode = document,
): HTMLElement | null {
  for (const b of scope.querySelectorAll("button, [role='button']")) {
    if (b instanceof HTMLElement && isElementVisible(b) && !isElementDisabled(b) && patterns.some((re) => re.test(normalizeElementText(b, true)))) {
      return b;
    }
  }
  return null;
}

export function findOnlinePostDrawer(selector?: string): Element | null {
  const candidates = [...document.querySelectorAll(selector || DEFAULT_DRAWER_SELECTOR)]
    .filter((el) => isElementVisible(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))
    .sort((a, b) => (b.textContent?.length || 0) - (a.textContent?.length || 0));
  return candidates[0] ?? null;
}

export function findOrderIdInput(loc?: OrderInputLocator): HTMLInputElement | HTMLTextAreaElement | null {
  const found =
    document.querySelector(loc?.orderIdInput || "#order_id") ||
    document.querySelector(loc?.orderSearchTextarea || "input[placeholder*='单号']");
  if (found instanceof HTMLInputElement || found instanceof HTMLTextAreaElement) return found;
  return null;
}

export function findVisibleTab(pattern: RegExp): HTMLElement | null {
  for (const el of document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")) {
    if (el instanceof HTMLElement && isElementVisible(el) && pattern.test(normalizeElementText(el, true))) {
      return el;
    }
  }
  return null;
}

export function ensurePendingShipmentTab(clickIfInactive = true): boolean {
  const tab = findVisibleTab(/^待寄件/);
  if (!tab) return false;
  const active =
    tab.getAttribute("aria-selected") === "true" ||
    /active|selected/i.test(`${String(tab.className || "")} ${String(tab.parentElement?.className || "")}`);
  if (!active && clickIfInactive) {
    tab.click();
    return true;
  }
  return false;
}

export function extractOrderIdsFromText(txt: string | null | undefined): string[] {
  return [...new Set([...String(txt || "").matchAll(/(?<!\d)\d{18,22}(?!\d)/g)].map((m) => m[0]))];
}

export function matchSkuCodeExact(txt: string | null | undefined, code: string | null | undefined): boolean {
  const clean = String(code || "").trim().toUpperCase();
  if (!clean) return false;
  const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Z0-9_-])${esc}(?![A-Z0-9_-])`).test(String(txt || "").toUpperCase());
}

export function isVerifyCenterDomActive(): boolean {
  return (
    (window as VerifyCenterWindow).__vc_is_render__ === true ||
    [...document.querySelectorAll(VC_DOM_SELECTOR)].some((el) => !(el instanceof HTMLElement) || isElementVisible(el))
  );
}

export function buildDomHelpersSnippet(params: DomHelpersSnippetParams): string {
  return `${params.sharedRulesJs}
const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
const waitUntil = async (pred, timeoutMs = 2500, pollMs = 60) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await sleepIn(pollMs);
  }
  return pred();
};
const isVis = (el) => {
  if (!el || typeof el.getBoundingClientRect !== "function") return false;
  if (el instanceof HTMLElement) {
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
  }
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};
const norm = (el, compact = false) => (el?.textContent ?? "").replace(/\\s+/g, compact ? "" : " ").trim();
const isDisabled = (el) =>
  Boolean(el?.disabled || el?.getAttribute?.("aria-disabled") === "true" || /(?:^|[-_\\s])disabled(?:$|[-_\\s])/i.test(String(el?.className || "")));
const setNative = (el, val, blur = false) => {
  if (!el) return false;
  const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  el.focus?.();
  if (setter) setter.call(el, String(val));
  else el.value = String(val);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  if (blur) el.dispatchEvent(new Event("blur", { bubbles: true }));
  return true;
};
const findBtn = (patterns, scope = document) => {
  for (const b of scope.querySelectorAll("button, [role='button']")) {
    if (isVis(b) && !isDisabled(b) && patterns.some((re) => re.test(norm(b, true)))) return b;
  }
  return null;
};
const findDrawer = (sel) =>
  [...document.querySelectorAll(sel || ${JSON.stringify(DEFAULT_DRAWER_SELECTOR)})]
    .filter((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))
    .sort((a, b) => (b.textContent?.length || 0) - (a.textContent?.length || 0))[0] || null;
const findOrderInput = (loc) =>
  document.querySelector(loc?.orderIdInput || "#order_id") ||
  document.querySelector(loc?.orderSearchTextarea || "input[placeholder*='单号']");
const findTab = (re) =>
  [...document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")].find((el) => isVis(el) && re.test(norm(el, true)));
const ensurePendingTab = (clickIfInactive = true) => {
  const tab = findTab(/^待寄件/);
  if (!tab) return false;
  const active = tab.getAttribute("aria-selected") === "true" ||
    /active|selected/i.test(String(tab.className || "") + " " + String(tab.parentElement?.className || ""));
  if (!active && clickIfInactive) { tab.click(); return true; }
  return false;
};
const extractIds = (txt) => [...new Set([...String(txt || "").matchAll(/(?<!\\d)\\d{18,22}(?!\\d)/g)].map((m) => m[0]))];
const matchSkuExact = (txt, code) => {
  const clean = String(code || "").trim().toUpperCase();
  if (!clean) return false;
  const esc = clean.replace(/[.*+?^$\{}()|[\\]\\\\]/g, "\\\\$&");
  return new RegExp("(?<![A-Z0-9_-])" + esc + "(?![A-Z0-9_-])").test(String(txt || "").toUpperCase());
};
const normCarrier = (raw, fallbackRaw = false) =>
  globalThis[Symbol.for("app.rules.v1")].matchKnownCarrierCode(raw) || (fallbackRaw ? String(raw || "").trim().toLowerCase() : "");
const WEAVER_SHORT_CODE_RE = new RegExp("(?<![A-Z0-9])((?:" + ${JSON.stringify(VALID_PROVINCE_CODE_ALT)} + ")\\\\d{5}|WV-[A-Z0-9]{2,4}-\\\\d{3,4})(?![A-Z0-9])", "i");
const SENDER_ALIAS_CUT_RE = /(?<!\\d)1[3-9]\\d(?:\\*{4}|\\d{4})\\d{4}(?!\\d)|(?:^|[\\s,，|｜/])(?:\\d{3,4}-\\d{7,8}|(?:北京|天津|上海|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆)(?:省|市|壮族自治区|回族自治区|维吾尔自治区|自治区))/;
const extractSenderAliasSegment = (text) => {
  const s = String(text ?? "").trim();
  if (!s) return "";
  const m = SENDER_ALIAS_CUT_RE.exec(s);
  return m && m.index !== undefined ? s.slice(0, m.index).trim() : s;
};
const extractWeaverShortCode = (text) => {
  const seg = extractSenderAliasSegment(text);
  return seg ? WEAVER_SHORT_CODE_RE.exec(seg.toUpperCase())?.[1] : undefined;
};
const matchesWeaverAddressOption = (optText, weaverNo) => {
  const clean = String(weaverNo ?? "").trim().toUpperCase();
  const raw = String(optText ?? "").trim().toUpperCase();
  if (!clean || !raw) return false;
  if (extractWeaverShortCode(clean) === clean) return extractWeaverShortCode(raw) === clean;
  if (/^[A-Z]{2}\\d{5}$/.test(clean)) return false;
  if (clean.length < 2) return false;
  const senderSeg = extractSenderAliasSegment(raw);
  if (!senderSeg) return false;
  const esc = clean.replace(/[.*+?^$\{}()|[\\]\\\\]/g, "\\\\$&");
  return new RegExp("(?:^|[\\\\s,，|｜\\\\-·：:（）()])" + esc + "(?:$|[\\\\s,，|｜\\\\-·：:（(）)\\\\d])", "i").test(senderSeg);
};
const pickBestCarrier = (items, inp, fallbackRaw = false) => {
  const blocked = new Set([...(inp.blockedCarriers || []), ...(inp.excludedCarriers || [])].map((c) => normCarrier(c, fallbackRaw)).filter(Boolean));
  const desired = [...(inp.preferJdUrgentRelay ? ["jd"] : []), normCarrier(inp.primaryCarrier, fallbackRaw), normCarrier(inp.fallbackCarrier, fallbackRaw)].filter(Boolean);
  const allowed = items.filter((c) => c.code && !blocked.has(c.code));
  const fallbackAllowlist = new Set(globalThis[Symbol.for("app.rules.v1")]?.DOUDIAN_FALLBACK_CARRIER_ALLOWLIST || ["yunda", "zhongtong", "jtexpress", "yuantong", "shentong", "jd"]);
  const maxFen = Number(inp.maxFreightFen);
  const hasMax = Number.isFinite(maxFen) && maxFen > 0;
  const parentMap = inp.parentOrderIdByTarget && typeof inp.parentOrderIdByTarget === "object" ? inp.parentOrderIdByTarget : null;
  const physicalParents = new Set(
    (Array.isArray(inp.targetOrderIds) ? inp.targetOrderIds : [])
      .map((id) => {
        const clean = String(id || "").trim();
        return (parentMap && parentMap[clean] ? String(parentMap[clean]).trim() : "") || clean.replace(/_\\d+$/, "");
      })
      .filter(Boolean),
  );
  const pkgCount = Math.max(1, physicalParents.size || (Array.isArray(inp.targetOrderIds) ? inp.targetOrderIds.length : 1));
  const fitsBudget = (c) => {
    if (!hasMax) return true;
    const effMax = inp.preferJdUrgentRelay && c.code === "jd" ? Math.max(maxFen, 950) : maxFen;
    const rawInfos = Array.isArray(c.priceInfos) ? c.priceInfos : [];
    if (rawInfos.length > 0) {
      const perPkg = rawInfos.map((pi) => Math.round(Number(pi?.logistics_cost ?? 0) + Number(pi?.insured_cost ?? 0)));
      if (perPkg.length < pkgCount || perPkg.some((p) => !Number.isFinite(p) || p <= 0 || p > effMax)) return false;
    }
    return Number.isFinite(c.priceFen) && c.priceFen > 0 && c.priceFen <= effMax * pkgCount;
  };
  const desiredMatched = desired.filter((w) => !blocked.has(w)).map((w) => allowed.find((c) => c.code === w)).filter(Boolean);
  if (desiredMatched.length > 0) {
    return desiredMatched.find(fitsBudget) || desiredMatched[0];
  }
  const fallbackAllowed = allowed.filter((c) => fallbackAllowlist.has(c.code));
  const sortedAllowed = [...fallbackAllowed].sort((a, b) => a.priceFen - b.priceFen);
  return sortedAllowed.find(fitsBudget)
    || sortedAllowed[0]
    || null;
};
const isVcDomActive = () =>
  window.__vc_is_render__ === true ||
  [...document.querySelectorAll(${JSON.stringify(VC_DOM_SELECTOR)})].some(
    (el) => !(el instanceof HTMLElement) || isVis(el),
  );
const checkPageRiskDom = () => {
  const href = String(location?.href || "");
  const isVerifyUrl = ${params.verifyRedirectUrlReSource}.test(href);
  const isAuthUrl = !isVerifyUrl && ${params.authRedirectUrlReSource}.test(href);
  const hasFfaChrome = /\\/ffa\\//i.test(href) && Boolean(document.querySelector("[class*='sidebar'], [class*='header'], [class*='layout'], nav, [role='navigation']"));
  const modalNodes = [...document.querySelectorAll("[role='dialog'], [class*='modal'], [class*='login'], [class*='captcha'], [class*='verify']")].filter(isVis);
  const modalTxt = modalNodes.map((el) => (el.textContent || "").slice(0, 600)).join(" ");
  const fallbackTxt = !hasFfaChrome ? (document.body?.innerText || "").slice(0, 1500) : "";
  const scanTxt = (modalTxt + " " + fallbackTxt).trim();
  const hasCaptchaDom = isVcDomActive();
  return {
    finalUrl: href,
    authRedirected: isAuthUrl || /扫码登录|账号登录|手机号登录/.test(scanTxt),
    captchaDetected: isVerifyUrl || hasCaptchaDom || (Boolean(scanTxt) && ${params.domCaptchaTextReSource}.test(scanTxt)),
  };
};
`;
}
