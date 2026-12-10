import { shouldContinuePagination } from "../core/autonomy.ts";
import { BLOCKING_MODAL_RE, classifyPageUrl, extractOrderIdsFromText, parseCstDateTimeMs, parseYuanTextToFen } from "../core/extractors.ts";
import type { PageCompletenessSignals, SupportedDoudianPageKind } from "../core/types.ts";

const MOBILE_11_RE = /^1[3-9]\d{9}$/;
export const EMPTY_STATE_RE = /暂无数据|暂无订单|暂无包裹|暂无售后|暂无退款|没有找到|无记录|暂无记录/;
export const MODAL_SEL = '[role="dialog"], .aurora-modal, [class*="-modal-content"]';
export const PROV_CITY_RE = /(北京|天津|上海|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆)(?:省|市|自治区|壮族自治区|回族自治区|维吾尔自治区)?\s*([^\s,，]{2,8}(?:市|州|盟|区))?/;
export const CARRIER_NAME_RE = /(中通快递|韵达快递|圆通快递|申通快递|极兔速递|京东物流|顺丰速运|邮政快递|中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)/;

export const domSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const normText = (el: Element | null | undefined, compact = false): string => (el?.textContent ?? "").replace(/\s+/g, compact ? "" : " ").trim();
export const parseMoneyFen = (raw: string): number | null => { const m = /[¥￥]\s*(\d+(?:\.\d{1,2})?)/.exec(raw); return m?.[1] ? parseYuanTextToFen(m[1]) : null; };
export const filterValidOrderIds = (ids?: readonly string[]): string[] => [...new Set((ids ?? []).map((s) => s.trim()).filter((s) => /^\d{15,22}$/.test(s)))];
export const rowOrderIds = (tr: Element, rowText = normText(tr)): string[] => { const rk = (tr.getAttribute("data-row-key") ?? "").trim(); return /^\d{18,22}$/.test(rk) ? [rk] : extractOrderIdsFromText(rowText); };
export const isEditableInput = (el: HTMLInputElement | HTMLTextAreaElement): boolean => isVisible(el) && !el.disabled && !el.readOnly && el.type !== "checkbox" && el.type !== "radio";

export async function pollUntil<T>(probe: () => T | null | false | undefined, timeoutMs: number, intervalMs = 250, delayFirst = false): Promise<T | null> {
  for (const start = Date.now(); Date.now() - start < timeoutMs;) {
    if (delayFirst) await domSleep(intervalMs);
    const val = probe();
    if (val) return val;
    if (!delayFirst) await domSleep(intervalMs);
  }
  return null;
}

export function isVisible(el: Element | null): el is HTMLElement {
  if (!el || !(el instanceof HTMLElement)) return false;
  const s = window.getComputedStyle(el);
  if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}
export const visibleRows = (scope: ParentNode = document, sel = "tbody tr[data-row-key], tbody tr"): HTMLTableRowElement[] => [...scope.querySelectorAll<HTMLTableRowElement>(sel)].filter(isVisible);
export const rowCells = (tr: HTMLTableRowElement): string[] => [...tr.querySelectorAll("td")].map((td) => normText(td));
export function tableColumnFinder(): (pats: string[]) => number {
  const headers = [...document.querySelectorAll<HTMLElement>("thead th")].map((th) => normText(th, true));
  return (pats: string[]) => headers.findIndex((h) => pats.some((p) => h.includes(p)));
}
export function extractCleanTrackingNo(candidateText: string, orderIds: readonly string[]): string {
  const cleaned = candidateText.replace(/[^\w-]/g, "");
  if (/^[A-Z]{0,4}\d{9,20}$/i.test(cleaned) && !orderIds.includes(cleaned) && !MOBILE_11_RE.test(cleaned)) return cleaned;
  for (const m of candidateText.matchAll(/\b((?:SF|JT|YT|ZT|YD|JD|STO|EMS)?\d{10,18})\b/gi)) if (m[1] && !orderIds.includes(m[1]) && !MOBILE_11_RE.test(m[1])) return m[1];
  return "";
}
async function scrollElTo(el: HTMLElement, y: number, waitMs: number): Promise<void> { el.scrollTop = y; el.dispatchEvent(new Event("scroll", { bubbles: true })); await domSleep(waitMs); }
async function stepScroll(maxY: number, stepPx: number, maxSteps: number, waitMs: number, setY: (y: number) => Promise<void>, onStep: () => boolean | void): Promise<boolean> {
  for (let y = stepPx, steps = 0; y <= maxY + stepPx && steps < maxSteps; y += stepPx, steps++) {
    const targetY = Math.min(y, maxY);
    await setY(targetY);
    if (onStep() === true) return true;
    if (targetY >= maxY) break;
  }
  return false;
}
export async function walkVirtualList(holder: HTMLElement | null, onStep: (scrollTop: number) => boolean | void, stepWaitMs = 180): Promise<void> {
  const scrollable = Boolean(holder && holder.scrollHeight > holder.clientHeight + 4);
  if (scrollable && holder) await scrollElTo(holder, 0, 140);
  if (onStep(holder?.scrollTop ?? 0) === true || !scrollable || !holder) return;
  await stepScroll(holder.scrollHeight, Math.max(140, holder.clientHeight - 40), 100, stepWaitMs, (y) => scrollElTo(holder, y, stepWaitMs), () => onStep(holder.scrollTop));
}

function collectScrollableTableContainers(): HTMLElement[] {
  const found: HTMLElement[] = [], seen = new Set<HTMLElement>();
  const add = (el: HTMLElement | null) => {
    if (!el || seen.has(el) || el === document.body || el === document.documentElement || el.scrollHeight <= el.clientHeight + 24) return;
    const s = window.getComputedStyle(el), r = el.getBoundingClientRect();
    if (/(auto|scroll|overlay)/i.test(s.overflowY || s.overflow || "") && r.width >= 240 && r.height >= 120) { seen.add(el); found.push(el); }
  };
  const anchor = document.querySelector<HTMLElement>('tbody tr[data-row-key], tbody tr, tbody, table, [class*="table-body"], [class*="virtual-list-holder"]');
  for (let cur = anchor?.parentElement ?? null; cur; cur = cur.parentElement) add(cur);
  for (const el of document.querySelectorAll<HTMLElement>('[class*="table-body"], [class*="aurora-table-content"], main')) {
    if (!el.closest('[class*="select-dropdown"], [class*="popover"], [class*="drawer"]')) add(el);
  }
  return found;
}

export async function walkWindowVirtualTable(onStep: () => boolean | void, stepWaitMs = 150): Promise<void> {
  if (onStep() === true || typeof window === "undefined" || typeof document === "undefined") return;
  for (const scroller of collectScrollableTableContainers()) {
    const prevTop = scroller.scrollTop, maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    if (maxScroll <= 24) continue;
    try {
      if (prevTop > 0) { await scrollElTo(scroller, 0, stepWaitMs); if (onStep() === true) return; }
      if (await stepScroll(maxScroll, Math.max(180, Math.floor(scroller.clientHeight * 0.65)), 45, stepWaitMs, (y) => scrollElTo(scroller, y, stepWaitMs), onStep)) return;
    } finally { scroller.scrollTop = prevTop; scroller.dispatchEvent(new Event("scroll", { bubbles: true })); }
  }
  const maxY = Math.max(0, (document.documentElement?.scrollHeight ?? 0) - (window.innerHeight || 700));
  if (maxY <= 60) return;
  const prevY = window.scrollY || 0;
  try { await stepScroll(maxY, Math.max(240, (window.innerHeight || 700) - 180), 40, stepWaitMs, async (y) => { window.scrollTo(0, y); await domSleep(stepWaitMs); }, onStep); }
  finally { window.scrollTo(0, prevY); }
}

export function setReactInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")?.set;
  el.focus(); if (setter) setter.call(el, value); else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
}
export function isDoudianLoginRedirect(): boolean {
  if (typeof location !== "undefined" && /\/login\b|passport\.|sso\.|\/oauth/.test(`${location.hostname}${location.pathname}${location.search}`.toLowerCase())) return true;
  return !document.querySelector("thead th, #order_id") && /登录抖店|扫码登录|账号密码登录|抖店商家登录|请先登录/.test((document.body?.innerText ?? "").slice(0, 1200));
}
export function findOpenOnlinePostDrawer(): HTMLElement | null {
  return [...document.querySelectorAll<HTMLElement>('[class*="drawer-content"], [class*="drawer-wrapper"], [role="dialog"]')]
    .filter((el) => isVisible(el) && /发货地址|发货物流商|预估总报价|寄件并发货/.test(el.textContent ?? ""))
    .sort((a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0))[0] ?? null;
}

export function getVisibleBlockingModals(): string[] {
  const alerts: string[] = isDoudianLoginRedirect() ? ["检测到跳转登录页（抖店登录已失效，请重新登录）"] : [], openDrawer = findOpenOnlinePostDrawer();
  for (const node of document.querySelectorAll('[role="dialog"], [role="alert"], [class*="-modal-content"], [class*="-message-error"], [class*="-notification"], [class*="captcha"], [class*="verify"]')) {
    if (!isVisible(node) || (openDrawer && (node === openDrawer || node.contains(openDrawer)))) continue;
    const text = normText(node);
    if (!text || (openDrawer?.contains(node) && node.getAttribute("role") === "dialog" && /发货地址|发货物流商|预估总报价|寄件并发货/.test(text))) continue;
    const cls = typeof node.className === "string" ? node.className : "";
    if (/-(?:alert|message|notification)-(?:info|success)\b/i.test(cls) && !BLOCKING_MODAL_RE.test(text)) continue;
    if (/-(?:alert|message|notification-notice)-error\b/i.test(cls) || BLOCKING_MODAL_RE.test(text)) alerts.push(text.slice(0, 90));
  }
  return [...new Set(alerts)];
}

export function isElementDisabled(el: HTMLElement): boolean {
  if ((el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && el.disabled) return true;
  if (el.getAttribute("aria-disabled") === "true" || el.hasAttribute("disabled") || /(?:^|[-_\s])disabled(?:$|[-_\s])/i.test(el.className)) return true;
  const host = el.closest<HTMLButtonElement>("button");
  return Boolean(host && (host.disabled || host.getAttribute("aria-disabled") === "true"));
}
export function findClickableButtonByText(patterns: RegExp[], scope: ParentNode = document): HTMLElement | null {
  for (const el of scope.querySelectorAll<HTMLElement>('button, [role="button"]')) if (isVisible(el) && !isElementDisabled(el) && patterns.some((re) => re.test(normText(el, true)))) return el;
  return null;
}
export function findOrderIdInput(): HTMLInputElement | HTMLTextAreaElement | null {
  const direct = document.querySelector<HTMLInputElement | HTMLTextAreaElement>("#order_id");
  return direct && isVisible(direct) ? direct : [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].find((el) => isVisible(el) && /订单号|订单编号|逗号|空格/.test((el.getAttribute("placeholder") ?? "").trim())) ?? null;
}
export const hasVisibleTableLoadingSpinner = (): boolean => [...document.querySelectorAll<HTMLElement>('[class*="spin-spinning"], [class*="table-loading"], [aria-busy="true"]')].some(isVisible);
export function findEnabledNextPageButton(): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>('li[class*="pagination-next"], button[class*="pagination-next"], [aria-label*="下一页"], [title*="下一页"], [aria-label="Next Page"]')) {
    if (!isVisible(el)) continue;
    const inner = el.querySelector<HTMLButtonElement>("button");
    if (!isElementDisabled(el) && !(inner && isElementDisabled(inner))) return inner ?? el.querySelector<HTMLElement>("a") ?? el;
  }
  return null;
}
export function readActivePaginationNumber(): number | null {
  const active = document.querySelector<HTMLElement>('[class*="pagination-item-active"], [aria-current="page"], li[class*="active"][title]');
  const n = active && isVisible(active) ? Number.parseInt((active.textContent ?? "").trim(), 10) : Number.NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
export function extractNewestTimestampMs(text: string): number | null {
  let newest: number | null = null;
  for (const m of text.matchAll(/20\d{2}[-/]\d{1,2}[-/]\d{1,2}(?:\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)?/g)) {
    const ts = parseCstDateTimeMs(/\d{1,2}:\d{1,2}/.test(m[0]) ? m[0] : `${m[0]} 00:00:00`);
    if (ts !== undefined && (newest === null || ts > newest)) newest = ts;
  }
  return newest;
}
export function isTabElementActive(el: HTMLElement): boolean {
  const active = (n: HTMLElement | null) => Boolean(n && (n.getAttribute("aria-selected") === "true" || /(?:^|[-_\s])(active|selected|current)(?:$|[-_\s])/i.test(n.className)));
  return active(el) || active(el.querySelector<HTMLElement>('[role="tab"]')) || active(el.closest<HTMLElement>('[role="tab"], [class*="-tabs-tab"], [class*="tab-item"], [class*="tabItem"]'));
}
export function clickTabElement(tabHost: HTMLElement): void { const t = tabHost.querySelector<HTMLElement>('[role="tab"]') ?? tabHost; t.scrollIntoView({ block: "nearest", inline: "nearest" }); t.click(); }
export function readListTotalCountText(): string {
  const node = document.querySelector<HTMLElement>('[class*="pagination-total-text"], [class*="total-text"]');
  const m = (node && isVisible(node) ? /共\s*[\d,]+\s*条/.exec(node.textContent ?? "") : null) ?? /共\s*[\d,]+\s*条(?:订单)?/.exec(document.body?.innerText ?? "");
  return m ? m[0].replace(/订单$/, "").replace(/\s+/g, "") : "";
}
export function parseCountNumber(text: string): number | null { const m = /([\d,]+)/.exec(text), n = m?.[1] ? Number.parseInt(m[1].replace(/,/g, ""), 10) : Number.NaN; return Number.isSafeInteger(n) ? n : null; }
export const readPageCompletenessSignals = (): PageCompletenessSignals => ({
  tableHeaderPresent: [...document.querySelectorAll("thead th")].some(isVisible), explicitEmptyStateVisible: EMPTY_STATE_RE.test(document.body?.innerText ?? ""),
  blockingAlerts: getVisibleBlockingModals(), hasNextPageButton: Boolean(findEnabledNextPageButton()),
});
export const findVisibleDialog = (pred?: (el: HTMLElement) => boolean, sel = MODAL_SEL): HTMLElement | null => [...document.querySelectorAll<HTMLElement>(sel)].find((el) => isVisible(el) && (!pred || pred(el))) ?? null;
export const waitForDialog = (pred?: (el: HTMLElement) => boolean, timeoutMs = 2000, sel = MODAL_SEL): Promise<HTMLElement | null> => pollUntil(() => findVisibleDialog(pred, sel), timeoutMs, 200, true);
export async function closeDialogModal(dlg: HTMLElement | null, waitMs = 250): Promise<void> {
  if (!dlg) return;
  const btn = findClickableButtonByText([/^取\s*消$/, /^取消$/, /^关闭$/], dlg) ?? dlg.querySelector<HTMLElement>('button[aria-label="Close"], button[aria-label="关闭"]');
  if (btn) btn.click(); else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  if (waitMs > 0) await domSleep(waitMs);
}
export async function closeOpenOnlinePostDrawer(waitMs = 300): Promise<void> {
  const drawer = findOpenOnlinePostDrawer(), btn = drawer ? findClickableButtonByText([/^取消$/, /^关闭$/], drawer) : null;
  if (btn) { btn.click(); await domSleep(waitMs); }
}

export function findVisibleInput(placeholderRe: RegExp, opts?: { includeTextarea?: boolean; preferContextRe?: RegExp; fallbackIdx?: number }): HTMLInputElement | HTMLTextAreaElement | null {
  const list = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(opts?.includeTextarea ? "input, textarea" : "input")]
    .filter((el) => isEditableInput(el) && placeholderRe.test((el.getAttribute("placeholder") ?? "").trim()));
  if (!list.length) return null;
  if (opts?.preferContextRe) {
    const hit = list.find((el) => opts.preferContextRe!.test(normText(el.closest('[class*="form-item"], [class*="col"], label') ?? el.parentElement)));
    if (hit) return hit;
  }
  return (opts?.fallbackIdx !== undefined && list.length > opts.fallbackIdx ? list[opts.fallbackIdx] : list[0]) ?? null;
}

export async function fillSearchAndWait(
  input: HTMLInputElement | HTMLTextAreaElement, value: string,
  opts?: { buttons?: RegExp[]; enterFallback?: boolean; spinnerTimeoutMs?: number; preWaitMs?: number; postWaitMs?: number; resetFirst?: boolean },
): Promise<boolean> {
  if (opts?.resetFirst) { const r = findClickableButtonByText([/^重置$/]); if (r) { r.click(); await domSleep(300); } }
  setReactInputValue(input, value);
  const btn = findClickableButtonByText(opts?.buttons ?? [/^查询$/, /^搜索$/]);
  if (btn) btn.click();
  else if (opts?.enterFallback) input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  else return false;
  if (opts?.preWaitMs) await domSleep(opts.preWaitMs);
  await pollUntil(() => !hasVisibleTableLoadingSpinner(), opts?.spinnerTimeoutMs ?? 4500, 250, true);
  if (opts?.postWaitMs) await domSleep(opts.postWaitMs);
  return true;
}

export const getVisibleSelectOptions = (): HTMLElement[] => {
  const okBox = (n: HTMLElement) => { const r = n.getBoundingClientRect(); return r.height >= 16 && r.width >= 60; };
  const real = [...document.querySelectorAll<HTMLElement>('[class*="-select-item-option"]')].filter((n) => !/-select-item-option-(?:content|state)\b/.test(typeof n.className === "string" ? n.className : "") && isVisible(n) && okBox(n));
  return real.length ? real : [...document.querySelectorAll<HTMLElement>('[role="option"]')].filter((n) => isVisible(n) && !n.parentElement?.closest('[role="option"], [class*="-select-item-option"]') && okBox(n) && !/^\d{6,14}$/.test(normText(n, true)));
};

export async function openSelectAndPick(sel: HTMLElement, optionRe: RegExp): Promise<boolean> {
  sel.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); sel.click(); await domSleep(350);
  const opt = getVisibleSelectOptions().find((o) => optionRe.test(normText(o, true)));
  if (!opt) { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return false; }
  opt.click(); await domSleep(250);
  return true;
}

export async function advanceToNextPage(probeFp: () => string, prevFp: string, timeoutMs = 5500, intervalMs = 300): Promise<boolean> {
  const nextBtn = findEnabledNextPageButton();
  if (!nextBtn) return false;
  const prevNo = readActivePaginationNumber();
  nextBtn.click();
  return Boolean(await pollUntil(() => {
    if (hasVisibleTableLoadingSpinner()) return false;
    const curNo = readActivePaginationNumber(), curFp = probeFp();
    return (prevNo !== null && curNo !== null && curNo !== prevNo) || (Boolean(curFp) && curFp !== prevFp);
  }, timeoutMs, intervalMs, true));
}

export function handleCloseBenignPopups(): { closedCount: number; closedLabels: string[] } {
  const closedLabels: string[] = [], openDrawer = findOpenOnlinePostDrawer();
  for (const dlg of document.querySelectorAll<HTMLElement>('[role="dialog"], [class*="-modal-content"], [class*="guide"]')) {
    if (!isVisible(dlg) || (openDrawer && (dlg === openDrawer || dlg.contains(openDrawer) || openDrawer.contains(dlg)))) continue;
    const text = normText(dlg);
    if (BLOCKING_MODAL_RE.test(text) || /删除|退款|短信|新建地址|编辑地址|发起寄件|发货地址|发货物流商|预估总报价|寄件并发货/.test(text)) continue;
    const btn = findClickableButtonByText([/^我知道了$/, /^已知晓$/, /^知道了$/, /^不再提示$/, /^稍后再说$/, /^暂不$/, /^关闭$/], dlg)
      ?? dlg.querySelector<HTMLElement>('button[aria-label="Close"]:not(:disabled), [class*="-modal-close"]');
    if (btn && isVisible(btn) && !isElementDisabled(btn)) { btn.click(); closedLabels.push((btn.textContent ?? btn.getAttribute("aria-label") ?? "关闭").trim()); }
  }
  return { closedCount: closedLabels.length, closedLabels };
}

export async function handleWaitReady(params?: { expectedKind?: SupportedDoudianPageKind; timeoutMs?: number }) {
  const start = Date.now(), timeoutMs = Math.min(Math.max(params?.timeoutMs ?? 4000, 500), 8000), kind = params?.expectedKind ?? classifyPageUrl(location.href);
  const hasRealRow = () => visibleRows(document, "tbody tr").some((tr) => !/measure-row|empty-row|placeholder/i.test(tr.className ?? "") && normText(tr, true).length >= 12);
  const isHydrated = (): boolean => {
    if (kind === "price_inquiry") return [...document.querySelectorAll("input")].some(isVisible);
    const body = document.body?.innerText ?? "";
    if (kind === "online_post" && !(Boolean(findOrderIdInput()) || [...document.querySelectorAll('[role="tab"], [class*="-tabs-tab"]')].some(isVisible))) return false;
    return !hasVisibleTableLoadingSpinner() && (hasRealRow() || EMPTY_STATE_RE.test(body) || (kind === "online_post" && /共\s*0\s*条/.test(body)));
  };
  const hit = await pollUntil(() => (isDoudianLoginRedirect() ? "auth" : isHydrated() ? "ready" : null), timeoutMs, 250);
  if (hit === "ready") await domSleep(250);
  return { ready: hit === "ready" ? true : hit === "auth" ? false : isHydrated(), waitedMs: Date.now() - start, pageKind: classifyPageUrl(location.href), ...(hit === "auth" ? { authExpired: true } : {}), blockingAlerts: getVisibleBlockingModals() };
}

export interface PageScrapeResult<T> {
  items: T[]; keys: string[]; fingerprint?: string; rowTimestampsMs: number[];
  warnings?: string[]; skippedClosedCount?: number; unrecognizedStatusCount?: number;
}
export const buildContentPageFingerprint = (keys: readonly string[], explicitFingerprint?: string): string => explicitFingerprint?.trim() || keys.slice(0, 12).join("|");

export async function collectAcrossPages<T>(opts: {
  expectedKind: SupportedDoudianPageKind; maxPages: number; lookbackDays?: number; scrollVirtualRows?: boolean; scrapePage: () => PageScrapeResult<T>;
}): Promise<{ items: T[]; warnings: string[]; completeness: PageCompletenessSignals }> {
  const maxPages = Math.min(Math.max(opts.maxPages, 1), 30);
  const cutoffMs = typeof opts.lookbackDays === "number" && opts.lookbackDays > 0 ? Date.now() - opts.lookbackDays * 86_400_000 : null;
  const merged = new Map<string, T>(), allWarnings: string[] = [];
  let pagesScraped = 0, truncatedByMaxPages = false, skippedClosedCount = 0, unrecognizedStatusCount = 0, lastSignals = readPageCompletenessSignals();

  const scrapeCurrent = async (): Promise<PageScrapeResult<T>> => {
    if (!opts.scrollVirtualRows) return opts.scrapePage();
    const pageItems = new Map<string, T>(), pageKeys: string[] = [], pageTs: number[] = [], pageWarns: string[] = [];
    let pageFp = "", pageSkipped = 0, pageUnrec = 0;
    await walkWindowVirtualTable(() => {
      const part = opts.scrapePage();
      if (!pageFp && part.fingerprint) pageFp = part.fingerprint;
      pageSkipped = Math.max(pageSkipped, part.skippedClosedCount ?? 0); pageUnrec = Math.max(pageUnrec, part.unrecognizedStatusCount ?? 0);
      part.items.forEach((it, i) => { const k = part.keys[i] ?? JSON.stringify(it); if (!pageItems.has(k)) { pageItems.set(k, it); pageKeys.push(k); } });
      pageTs.push(...part.rowTimestampsMs);
      if (part.warnings?.length) pageWarns.push(...part.warnings);
    });
    return { items: [...pageItems.values()], keys: pageKeys, ...(pageFp ? { fingerprint: pageFp } : {}), rowTimestampsMs: pageTs, warnings: [...new Set(pageWarns)], skippedClosedCount: pageSkipped, unrecognizedStatusCount: pageUnrec };
  };

  for (let pageIndex = 1; pageIndex <= maxPages; pageIndex++) {
    handleCloseBenignPopups();
    lastSignals = readPageCompletenessSignals();
    if (lastSignals.blockingAlerts.length > 0) break;
    const pageRes = await scrapeCurrent();
    pagesScraped = pageIndex; skippedClosedCount += pageRes.skippedClosedCount ?? 0; unrecognizedStatusCount += pageRes.unrecognizedStatusCount ?? 0;
    pageRes.items.forEach((it, i) => { const k = pageRes.keys[i] ?? JSON.stringify(it); if (!merged.has(k)) merged.set(k, it); });
    if (pageRes.warnings?.length) allWarnings.push(...pageRes.warnings);

    const pre = shouldContinuePagination({
      pageIndex, maxPages, hasNextButton: Boolean(findEnabledNextPageButton()), blockingAlerts: lastSignals.blockingAlerts, nextPageChanged: true,
      reachedLookbackCutoff: cutoffMs !== null && pageRes.rowTimestampsMs.length > 0 && pageRes.rowTimestampsMs.every((ts) => ts < cutoffMs),
    });
    if (!pre.continueLoop) { truncatedByMaxPages ||= pre.truncatedByMaxPages; break; }

    const prevFp = buildContentPageFingerprint(pageRes.keys, pageRes.fingerprint);
    const changed = await advanceToNextPage(() => { const p = opts.scrapePage(); return buildContentPageFingerprint(p.keys, p.fingerprint); }, prevFp);
    await domSleep(350); await handleWaitReady({ expectedKind: opts.expectedKind, timeoutMs: 2500 });
    lastSignals = readPageCompletenessSignals();
    const post = shouldContinuePagination({ pageIndex, maxPages, hasNextButton: true, blockingAlerts: lastSignals.blockingAlerts, nextPageChanged: changed });
    if (!post.continueLoop) { truncatedByMaxPages ||= post.truncatedByMaxPages; break; }
  }
  return { items: [...merged.values()], warnings: allWarnings, completeness: { ...lastSignals, pagesScraped, truncatedByMaxPages, ...(skippedClosedCount > 0 ? { skippedClosedCount } : {}), ...(unrecognizedStatusCount > 0 ? { unrecognizedStatusCount } : {}) } };
}
