import { shouldContinuePagination } from "../core/autonomy.ts";
import { BLOCKING_MODAL_RE, classifyPageUrl, parseCstDateTimeMs } from "../core/extractors.ts";
import type { PageCompletenessSignals, SupportedDoudianPageKind } from "../core/types.ts";

const MOBILE_11_RE = /^1[3-9]\d{9}$/;
export const EMPTY_STATE_RE = /暂无数据|暂无订单|暂无包裹|暂无售后|暂无退款|没有找到|无记录|暂无记录/;

export const domSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export const normText = (el: Element | null | undefined, compact = false): string =>
  (el?.textContent ?? "").replace(/\s+/g, compact ? "" : " ").trim();

export async function pollUntil<T>(
  probe: () => T | null | false | undefined,
  timeoutMs: number,
  intervalMs = 250,
  delayFirst = false,
): Promise<T | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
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

export const visibleRows = (scope: ParentNode = document, sel = "tbody tr[data-row-key], tbody tr"): HTMLTableRowElement[] =>
  [...scope.querySelectorAll<HTMLTableRowElement>(sel)].filter(isVisible);

export const rowCells = (tr: HTMLTableRowElement): string[] => [...tr.querySelectorAll("td")].map((td) => normText(td));

export function tableColumnFinder(): (pats: string[]) => number {
  const headers = [...document.querySelectorAll<HTMLElement>("thead th")].map((th) => normText(th, true));
  return (pats: string[]) => headers.findIndex((h) => pats.some((p) => h.includes(p)));
}

export function extractCleanTrackingNo(candidateText: string, orderIds: readonly string[]): string {
  const cleaned = candidateText.replace(/[^\w-]/g, "");
  if (/^[A-Z]{0,4}\d{9,20}$/i.test(cleaned) && !orderIds.includes(cleaned) && !MOBILE_11_RE.test(cleaned)) return cleaned;
  for (const m of candidateText.matchAll(/\b((?:SF|JT|YT|ZT|YD|JD|STO|EMS)?\d{10,18})\b/gi)) {
    const token = m[1] ?? "";
    if (token && !orderIds.includes(token) && !MOBILE_11_RE.test(token)) return token;
  }
  return "";
}

export async function walkVirtualList(
  holder: HTMLElement | null,
  onStep: (scrollTop: number) => boolean | void,
  stepWaitMs = 180,
): Promise<void> {
  const scrollable = Boolean(holder && holder.scrollHeight > holder.clientHeight + 4);
  if (scrollable && holder) {
    holder.scrollTop = 0;
    holder.dispatchEvent(new Event("scroll", { bubbles: true }));
    await domSleep(140);
  }
  if (onStep(holder?.scrollTop ?? 0) === true || !scrollable || !holder) return;
  const stepPx = Math.max(140, holder.clientHeight - 40);
  for (let y = stepPx; y <= holder.scrollHeight + stepPx; y += stepPx) {
    holder.scrollTop = y;
    holder.dispatchEvent(new Event("scroll", { bubbles: true }));
    await domSleep(stepWaitMs);
    if (onStep(holder.scrollTop) === true) return;
  }
}

function collectScrollableTableContainers(): HTMLElement[] {
  const found: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const addIfScrollable = (el: HTMLElement | null) => {
    if (!el || seen.has(el)) return;
    if (el === document.body || el === document.documentElement) return;
    if (el.scrollHeight <= el.clientHeight + 24) return;
    const style = window.getComputedStyle(el);
    const oy = style.overflowY || style.overflow || "";
    if (!/(auto|scroll|overlay)/i.test(oy)) return;
    // Ignore small popovers/dropdowns/sidebars unrelated to the main table
    const rect = el.getBoundingClientRect();
    if (rect.width < 240 || rect.height < 120) return;
    seen.add(el);
    found.push(el);
  };

  const anchor =
    document.querySelector<HTMLElement>("tbody tr[data-row-key], tbody tr, tbody, table") ??
    document.querySelector<HTMLElement>('[class*="table-body"], [class*="virtual-list-holder"]');
  for (let cur = anchor?.parentElement ?? null; cur; cur = cur.parentElement) {
    addIfScrollable(cur);
  }
  for (const el of document.querySelectorAll<HTMLElement>('[class*="table-body"], [class*="aurora-table-content"], main')) {
    if (el.closest('[class*="select-dropdown"], [class*="popover"], [class*="drawer"]')) continue;
    addIfScrollable(el);
  }
  return found;
}

export async function walkWindowVirtualTable(
  onStep: () => boolean | void,
  stepWaitMs = 150,
): Promise<void> {
  if (onStep() === true) return;
  if (typeof window === "undefined" || typeof document === "undefined") return;

  // Doudian's Garfish shell pins the outer viewport and scrolls an inner content/table container.
  // Walk every scrollable container wrapping the table first, then fall back to window scroll.
  const containers = collectScrollableTableContainers();
  for (const scroller of containers) {
    const prevTop = scroller.scrollTop;
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    if (maxScroll <= 24) continue;
    const stepPx = Math.max(180, Math.floor(scroller.clientHeight * 0.65));
    try {
      if (prevTop > 0) {
        scroller.scrollTop = 0;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
        await domSleep(stepWaitMs);
        if (onStep() === true) return;
      }
      let steps = 0;
      for (let y = stepPx; y <= maxScroll + stepPx && steps < 45; y += stepPx, steps++) {
        const targetY = Math.min(y, maxScroll);
        scroller.scrollTop = targetY;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
        await domSleep(stepWaitMs);
        if (onStep() === true) return;
        if (targetY >= maxScroll) break;
      }
    } finally {
      scroller.scrollTop = prevTop;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    }
  }

  const docEl = document.documentElement;
  const maxY = Math.max(0, (docEl?.scrollHeight ?? 0) - (window.innerHeight || 700));
  if (maxY <= 60) return;
  const stepPx = Math.max(240, (window.innerHeight || 700) - 180);
  const prevY = window.scrollY || 0;
  try {
    let steps = 0;
    for (let y = stepPx; y <= maxY + stepPx && steps < 40; y += stepPx, steps++) {
      window.scrollTo(0, Math.min(y, maxY));
      await domSleep(stepWaitMs);
      if (onStep() === true) break;
      if (y >= maxY) break;
    }
  } finally {
    window.scrollTo(0, prevY);
  }
}

export function setReactInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  el.focus();
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

export function isDoudianLoginRedirect(): boolean {
  if (
    typeof location !== "undefined" &&
    /\/login\b|passport\.|sso\.|\/oauth/.test(`${location.hostname}${location.pathname}${location.search}`.toLowerCase())
  ) {
    return true;
  }
  if (document.querySelector("thead th, #order_id")) return false;
  return /登录抖店|扫码登录|账号密码登录|抖店商家登录|请先登录/.test((document.body?.innerText ?? "").slice(0, 1200));
}

export function findOpenOnlinePostDrawer(): HTMLElement | null {
  return (
    [...document.querySelectorAll<HTMLElement>('[class*="drawer-content"], [class*="drawer-wrapper"], [role="dialog"]')]
      .filter((el) => isVisible(el) && /发货地址|发货物流商|预估总报价|寄件并发货/.test(el.textContent ?? ""))
      .sort((a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0))[0] ?? null
  );
}

export function getVisibleBlockingModals(): string[] {
  const alerts: string[] = isDoudianLoginRedirect() ? ["检测到跳转登录页（抖店登录已失效，请重新登录）"] : [];
  const openDrawer = findOpenOnlinePostDrawer();
  const sel = '[role="dialog"], [role="alert"], [class*="-modal-content"], [class*="-message-error"], [class*="-notification"], [class*="captcha"], [class*="verify"]';
  for (const node of document.querySelectorAll(sel)) {
    if (!isVisible(node)) continue;
    if (openDrawer && (node === openDrawer || node.contains(openDrawer))) continue;
    const text = normText(node);
    if (!text) continue;
    if (openDrawer && openDrawer.contains(node) && node.getAttribute("role") === "dialog" && /发货地址|发货物流商|预估总报价|寄件并发货/.test(text)) {
      continue;
    }
    const cls = typeof node.className === "string" ? node.className : "";
    const isBenignAlert = /-(?:alert|message|notification)-(?:info|success)\b/i.test(cls);
    if (isBenignAlert && !BLOCKING_MODAL_RE.test(text)) continue;
    const isErr = /-(?:alert|message|notification-notice)-error\b/i.test(cls);
    if (isErr || BLOCKING_MODAL_RE.test(text)) alerts.push(text.slice(0, 90));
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
  for (const el of scope.querySelectorAll<HTMLElement>('button, [role="button"]')) {
    if (isVisible(el) && !isElementDisabled(el) && patterns.some((re) => re.test(normText(el, true)))) return el;
  }
  return null;
}

export function findOrderIdInput(): HTMLInputElement | HTMLTextAreaElement | null {
  const direct = document.querySelector<HTMLInputElement | HTMLTextAreaElement>("#order_id");
  if (direct && isVisible(direct)) return direct;
  return [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].find(
    (el) => isVisible(el) && /订单号|订单编号|逗号|空格/.test((el.getAttribute("placeholder") ?? "").trim()),
  ) ?? null;
}

export const hasVisibleTableLoadingSpinner = (): boolean =>
  [...document.querySelectorAll<HTMLElement>('[class*="spin-spinning"], [class*="table-loading"], [aria-busy="true"]')].some(isVisible);

export function findEnabledNextPageButton(): HTMLElement | null {
  const sel = 'li[class*="pagination-next"], button[class*="pagination-next"], [aria-label*="下一页"], [title*="下一页"], [aria-label="Next Page"]';
  for (const el of document.querySelectorAll<HTMLElement>(sel)) {
    if (!isVisible(el)) continue;
    const innerBtn = el.querySelector<HTMLButtonElement>("button");
    if (!isElementDisabled(el) && !(innerBtn && isElementDisabled(innerBtn))) return innerBtn ?? el.querySelector<HTMLElement>("a") ?? el;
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
  const activeRe = /(?:^|[-_\s])(active|selected|current)(?:$|[-_\s])/i;
  const active = (n: HTMLElement | null) => Boolean(n && (n.getAttribute("aria-selected") === "true" || activeRe.test(n.className)));
  return active(el) || active(el.querySelector<HTMLElement>('[role="tab"]')) || active(el.closest<HTMLElement>('[role="tab"], [class*="-tabs-tab"], [class*="tab-item"], [class*="tabItem"]'));
}

export function clickTabElement(tabHost: HTMLElement): void {
  const target = tabHost.querySelector<HTMLElement>('[role="tab"]') ?? tabHost;
  target.scrollIntoView({ block: "nearest", inline: "nearest" });
  target.click();
}

export function readListTotalCountText(): string {
  const node = document.querySelector<HTMLElement>('[class*="pagination-total-text"], [class*="total-text"]');
  const m = (node && isVisible(node) ? /共\s*[\d,]+\s*条/.exec(node.textContent ?? "") : null) ?? /共\s*[\d,]+\s*条(?:订单)?/.exec(document.body?.innerText ?? "");
  return m ? m[0].replace(/订单$/, "").replace(/\s+/g, "") : "";
}

export function parseCountNumber(text: string): number | null {
  const m = /([\d,]+)/.exec(text);
  const n = m?.[1] ? Number.parseInt(m[1].replace(/,/g, ""), 10) : Number.NaN;
  return Number.isSafeInteger(n) ? n : null;
}

export const readPageCompletenessSignals = (): PageCompletenessSignals => ({
  tableHeaderPresent: [...document.querySelectorAll("thead th")].some(isVisible),
  explicitEmptyStateVisible: EMPTY_STATE_RE.test(document.body?.innerText ?? ""),
  blockingAlerts: getVisibleBlockingModals(),
  hasNextPageButton: Boolean(findEnabledNextPageButton()),
});

export function handleCloseBenignPopups(): { closedCount: number; closedLabels: string[] } {
  const closedLabels: string[] = [];
  const openDrawer = findOpenOnlinePostDrawer();
  for (const dlg of document.querySelectorAll<HTMLElement>('[role="dialog"], [class*="-modal-content"], [class*="guide"]')) {
    if (!isVisible(dlg)) continue;
    if (openDrawer && (dlg === openDrawer || dlg.contains(openDrawer) || openDrawer.contains(dlg))) continue;
    const text = normText(dlg);
    if (BLOCKING_MODAL_RE.test(text) || /删除|退款|短信|新建地址|编辑地址|发起寄件|发货地址|发货物流商|预估总报价|寄件并发货/.test(text)) continue;
    const btn =
      findClickableButtonByText([/^我知道了$/, /^已知晓$/, /^知道了$/, /^不再提示$/, /^稍后再说$/, /^暂不$/, /^关闭$/], dlg) ??
      dlg.querySelector<HTMLElement>('button[aria-label="Close"]:not(:disabled), [class*="-modal-close"]');
    if (btn && isVisible(btn) && !isElementDisabled(btn)) {
      btn.click();
      closedLabels.push((btn.textContent ?? btn.getAttribute("aria-label") ?? "关闭").trim());
    }
  }
  return { closedCount: closedLabels.length, closedLabels };
}

export async function handleWaitReady(params?: {
  expectedKind?: SupportedDoudianPageKind;
  timeoutMs?: number;
}): Promise<{ ready: boolean; waitedMs: number; pageKind: string; authExpired?: boolean; blockingAlerts?: string[] }> {
  const start = Date.now();
  const timeoutMs = Math.min(Math.max(params?.timeoutMs ?? 4000, 500), 8000);
  const kind = params?.expectedKind ?? classifyPageUrl(location.href);

  const isHydrated = (): boolean => {
    if (kind === "online_post") {
      const uiMounted =
        Boolean(findOrderIdInput()) ||
        [...document.querySelectorAll('[role="tab"], [class*="-tabs-tab"]')].some(isVisible);
      if (!uiMounted || hasVisibleTableLoadingSpinner()) return false;
      const bodyText = document.body?.innerText ?? "";
      const hasDataRow = visibleRows(document, "tbody tr").some(
        (tr) => !/measure-row|empty-row|placeholder/i.test(tr.className ?? "") && normText(tr, true).length >= 12,
      );
      return hasDataRow || EMPTY_STATE_RE.test(bodyText) || /共\s*0\s*条/.test(bodyText);
    }
    if (kind === "price_inquiry") return [...document.querySelectorAll("input")].some(isVisible);
    if (hasVisibleTableLoadingSpinner()) return false;
    return (
      visibleRows(document, "tbody tr").some((tr) => !/measure-row|empty-row|placeholder/i.test(tr.className ?? "") && normText(tr, true).length >= 12) ||
      EMPTY_STATE_RE.test(document.body?.innerText ?? "")
    );
  };

  const hit = await pollUntil(() => (isDoudianLoginRedirect() ? "auth" : isHydrated() ? "ready" : null), timeoutMs, 250);
  if (hit === "auth") {
    return { ready: false, waitedMs: Date.now() - start, pageKind: classifyPageUrl(location.href), authExpired: true, blockingAlerts: getVisibleBlockingModals() };
  }
  if (hit === "ready") {
    await domSleep(250);
    return { ready: true, waitedMs: Date.now() - start, pageKind: classifyPageUrl(location.href), blockingAlerts: getVisibleBlockingModals() };
  }
  return { ready: isHydrated(), waitedMs: Date.now() - start, pageKind: classifyPageUrl(location.href), blockingAlerts: getVisibleBlockingModals() };
}

export interface PageScrapeResult<T> {
  items: T[];
  keys: string[];
  fingerprint?: string;
  rowTimestampsMs: number[];
  warnings?: string[];
  skippedClosedCount?: number;
  unrecognizedStatusCount?: number;
}

export const buildContentPageFingerprint = (keys: readonly string[], explicitFingerprint?: string): string =>
  explicitFingerprint?.trim() || keys.slice(0, 12).join("|");

export async function collectAcrossPages<T>(opts: {
  expectedKind: SupportedDoudianPageKind;
  maxPages: number;
  lookbackDays?: number;
  scrollVirtualRows?: boolean;
  scrapePage: () => PageScrapeResult<T>;
}): Promise<{ items: T[]; warnings: string[]; completeness: PageCompletenessSignals }> {
  const maxPages = Math.min(Math.max(opts.maxPages, 1), 30);
  const cutoffMs = typeof opts.lookbackDays === "number" && opts.lookbackDays > 0 ? Date.now() - opts.lookbackDays * 86_400_000 : null;
  const merged = new Map<string, T>();
  const allWarnings: string[] = [];
  let pagesScraped = 0;
  let truncatedByMaxPages = false;
  let skippedClosedCount = 0;
  let unrecognizedStatusCount = 0;
  let lastSignals = readPageCompletenessSignals();

  for (let pageIndex = 1; pageIndex <= maxPages; pageIndex++) {
    handleCloseBenignPopups();
    lastSignals = readPageCompletenessSignals();
    if (lastSignals.blockingAlerts.length > 0) break;

    let pageRes: PageScrapeResult<T>;
    if (opts.scrollVirtualRows) {
      const pageItems = new Map<string, T>();
      const pageKeys: string[] = [];
      const pageTs: number[] = [];
      const pageWarns: string[] = [];
      let pageFp = "";
      let pageSkipped = 0;
      let pageUnrecognized = 0;
      await walkWindowVirtualTable(() => {
        const part = opts.scrapePage();
        if (!pageFp && part.fingerprint) pageFp = part.fingerprint;
        pageSkipped = Math.max(pageSkipped, part.skippedClosedCount ?? 0);
        pageUnrecognized = Math.max(pageUnrecognized, part.unrecognizedStatusCount ?? 0);
        part.items.forEach((item, i) => {
          const k = part.keys[i] ?? JSON.stringify(item);
          if (!pageItems.has(k)) {
            pageItems.set(k, item);
            pageKeys.push(k);
          }
        });
        pageTs.push(...part.rowTimestampsMs);
        if (part.warnings?.length) pageWarns.push(...part.warnings);
      });
      pageRes = {
        items: [...pageItems.values()],
        keys: pageKeys,
        ...(pageFp ? { fingerprint: pageFp } : {}),
        rowTimestampsMs: pageTs,
        warnings: [...new Set(pageWarns)],
        skippedClosedCount: pageSkipped,
        unrecognizedStatusCount: pageUnrecognized,
      };
    } else {
      pageRes = opts.scrapePage();
    }
    pagesScraped = pageIndex;
    skippedClosedCount += pageRes.skippedClosedCount ?? 0;
    unrecognizedStatusCount += pageRes.unrecognizedStatusCount ?? 0;
    pageRes.items.forEach((item, i) => {
      const k = pageRes.keys[i] ?? JSON.stringify(item);
      if (!merged.has(k)) merged.set(k, item);
    });
    if (pageRes.warnings?.length) allWarnings.push(...pageRes.warnings);

    const nextBtn = findEnabledNextPageButton();
    const pre = shouldContinuePagination({
      pageIndex, maxPages, hasNextButton: Boolean(nextBtn), blockingAlerts: lastSignals.blockingAlerts, nextPageChanged: true,
      reachedLookbackCutoff: cutoffMs !== null && pageRes.rowTimestampsMs.length > 0 && pageRes.rowTimestampsMs.every((ts) => ts < cutoffMs),
    });
    if (!pre.continueLoop) { truncatedByMaxPages ||= pre.truncatedByMaxPages; break; }

    const prevPageNo = readActivePaginationNumber();
    const prevFp = buildContentPageFingerprint(pageRes.keys, pageRes.fingerprint);
    nextBtn!.click();

    const changed = await pollUntil(() => {
      if (hasVisibleTableLoadingSpinner()) return false;
      const curPageNo = readActivePaginationNumber();
      const probe = opts.scrapePage();
      const curFp = buildContentPageFingerprint(probe.keys, probe.fingerprint);
      return (prevPageNo !== null && curPageNo !== null && curPageNo !== prevPageNo) || (Boolean(curFp) && curFp !== prevFp);
    }, 5500, 300, true);

    await domSleep(350);
    await handleWaitReady({ expectedKind: opts.expectedKind, timeoutMs: 2500 });
    lastSignals = readPageCompletenessSignals();
    const post = shouldContinuePagination({
      pageIndex, maxPages, hasNextButton: true, blockingAlerts: lastSignals.blockingAlerts, nextPageChanged: Boolean(changed),
    });
    if (!post.continueLoop) { truncatedByMaxPages ||= post.truncatedByMaxPages; break; }
  }

  return {
    items: [...merged.values()],
    warnings: allWarnings,
    completeness: {
      ...lastSignals,
      pagesScraped,
      truncatedByMaxPages,
      ...(skippedClosedCount > 0 ? { skippedClosedCount } : {}),
      ...(unrecognizedStatusCount > 0 ? { unrecognizedStatusCount } : {}),
    },
  };
}
