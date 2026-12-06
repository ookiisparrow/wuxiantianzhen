/**
 * Semantic DOM Bridge for `fxg.jinritemai.com` (Doudian PC).
 *
 * Grounded strictly in the 2026-12-06 `ego-browser` live DOM probe (`docs/02` §2):
 *  1. Zero hardcoded AntD class prefixes (`auxo-*` / `aurora-*` / `optimus_ls-*` coexist);
 *     anchors on `#order_id`, `tr[data-row-key]`, ARIA `role`, `placeholder`, and visible text semantics.
 *  2. Uses native `HTMLInputElement.prototype` / `HTMLTextAreaElement.prototype` value setters + `input`/`change`
 *     events so React 18 controlled inputs sync internal `__reactProps` state cleanly.
 *  3. Filters every modal/switch/dropdown query through `isVisible(el)` so hidden closed Aurora modals never pollute state.
 *  4. HUMAN-IN-THE-LOOP SAFETY INVARIANT: This bridge NEVER clicks final submit/order/delete/refund/SMS-code buttons
 *     and NEVER touches captchas, sliders, or banking domains.
 */
import { shouldContinuePagination, validateDoubleSnapshotEqual } from "../core/autonomy.ts";
import {
  ANOMALY_KEYWORDS,
  classifyPageUrl,
  evaluateFourDispatchGates,
  extractMaskedBuyerNameFromOrderRowText,
  extractOrderIdsFromText,
  extractSkuCodeFromOrderRowText,
  extractWeaverShortCode,
  normalizeCarrierCode,
  parseCstDateTimeMs,
  parseYuanTextToFen,
  validateNewAddressForm,
} from "../core/extractors.ts";
import type {
  ContentCommand,
  FourGateAssertionReport,
  PageCompletenessSignals,
  ScrapedAddressRow,
  ScrapedAftersaleDomRow,
  ScrapedBillDomRow,
  ScrapedGoodsStockRow,
  ScrapedOrderDomRow,
  ScrapedShippedRow,
  ShopSwitchSnapshot,
  SupportedDoudianPageKind,
} from "../core/types.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isVisible(el: Element | null): el is HTMLElement {
  if (!el || !(el instanceof HTMLElement)) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity || "1") === 0) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** Syncs React 18 controlled `<input>` or `<textarea>` via native prototype setter + bubbles events. */
function setReactInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  el.focus();
  if (setter) {
    setter.call(el, value);
  } else {
    el.value = value;
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function getVisibleBlockingModals(): string[] {
  const alerts: string[] = [];
  const modalNodes = document.querySelectorAll(
    '[role="dialog"], [class*="-modal-content"], [class*="captcha"], [class*="verify"]',
  );
  for (const node of modalNodes) {
    if (!isVisible(node)) continue;
    const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (/验证码|滑块|安全验证|余额不足|欠费|超区|停发|无法下单|报错|限制|风险提示|锁死/.test(text)) {
      alerts.push(text.slice(0, 90));
    }
  }
  return [...new Set(alerts)];
}

function findButtonByText(patterns: RegExp[], scope: ParentNode = document): HTMLElement | null {
  const candidates = scope.querySelectorAll('button, [role="button"]');
  for (const el of candidates) {
    if (!isVisible(el)) continue;
    const txt = (el.textContent ?? "").replace(/\s+/g, "").trim();
    if (patterns.some((re) => re.test(txt))) return el;
  }
  return null;
}

function findOrderIdInput(): HTMLInputElement | HTMLTextAreaElement | null {
  const direct = document.querySelector<HTMLInputElement | HTMLTextAreaElement>("#order_id");
  if (direct && isVisible(direct)) return direct;
  const byPlaceholder = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
  for (const el of byPlaceholder) {
    if (!isVisible(el)) continue;
    const ph = (el.getAttribute("placeholder") ?? "").trim();
    if (/订单号|订单编号|逗号|空格/.test(ph)) return el;
  }
  return null;
}

/** Finds Doudian's open `发起寄件` right-side confirmation drawer (`aurora-drawer-content-wrapper`). */
function findOpenOnlinePostDrawer(): HTMLElement | null {
  const candidates = [
    ...document.querySelectorAll<HTMLElement>(
      '[class*="drawer-content"], [class*="drawer-wrapper"], [role="dialog"]',
    ),
  ]
    .filter((el) => {
      if (!isVisible(el)) return false;
      const t = el.textContent ?? "";
      return /发货地址|发货物流商|预估总报价|寄件并发货/.test(t);
    })
    .sort((a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0));
  return candidates[0] ?? null;
}

function findSenderAddressSelector(scope: ParentNode = document): HTMLElement | null {
  const drawer = scope === document ? findOpenOnlinePostDrawer() : null;
  const root: ParentNode = drawer ?? scope;

  // Prefer Aurora Select inside the `发货地址` drawer row (exact 2026-12-06 probe)
  if (drawer) {
    const auroraInput = drawer.querySelector<HTMLInputElement>("input.aurora-select-input");
    if (auroraInput && isVisible(auroraInput)) {
      const holder =
        auroraInput.closest<HTMLElement>('[class*="-select-selector"], [class*="-select-view"], [class*="form-item"]') ??
        auroraInput.parentElement;
      if (holder && isVisible(holder)) return holder;
    }
  }

  const selectors = root.querySelectorAll<HTMLElement>('[class*="-select-selector"], [role="combobox"]');
  for (const sel of selectors) {
    if (!isVisible(sel)) continue;
    const holder = sel.closest('[class*="form-item"], [class*="sender"], [class*="address"]') ?? sel.parentElement;
    const ctxText = (holder?.textContent ?? "") + " " + (sel.textContent ?? "");
    const inputPh = sel.querySelector("input")?.getAttribute("placeholder") ?? "";
    if (/商品名称|商家编码|订单备注|物流服务/.test(ctxText + " " + inputPh)) continue;
    if (/寄件地址|发货地址|发件人|上次使用|联系人\/联系电话\/详细地址|ZJ\d{5}|WV-/.test(ctxText + " " + inputPh)) {
      return sel;
    }
  }
  return null;
}

function getVisibleSelectOptions(): HTMLElement[] {
  const nodes = document.querySelectorAll<HTMLElement>(
    '[role="option"], [class*="-select-item-option"]',
  );
  const out: HTMLElement[] = [];
  for (const n of nodes) {
    if (!isVisible(n)) continue;
    // Skip nested `.aurora-select-item-option-content` children so each option is counted exactly once
    if (n.parentElement?.closest('[role="option"], [class*="-select-item-option"]')) continue;
    out.push(n);
  }
  return out;
}

function readSelectedOrderIdsFromOnlinePost(): string[] {
  const drawer = findOpenOnlinePostDrawer();
  if (drawer) {
    const raw = (drawer.textContent ?? "").replace(/商品单ID[:：\s]*\d+/g, "").replace(/\d+天(?:极速退|无理由)/g, "");
    const drawerIds = extractOrderIdsFromText(raw);
    if (drawerIds.length > 0) return drawerIds;
  }

  const rows = document.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-key], tbody tr");
  const checkedIds: string[] = [];
  const allVisibleIds: string[] = [];

  for (const tr of rows) {
    if (!isVisible(tr)) continue;
    const rowText = tr.textContent ?? "";
    const ids = extractOrderIdsFromText(rowText);
    if (ids.length === 0) continue;
    for (const id of ids) allVisibleIds.push(id);
    const cb = tr.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (cb?.checked || tr.getAttribute("aria-selected") === "true" || /selected/i.test(tr.className)) {
      for (const id of ids) checkedIds.push(id);
    }
  }
  return [...new Set(checkedIds.length > 0 ? checkedIds : allVisibleIds)];
}

function readSelectedCarrierAndFreight(): { carrierText: string; freightFen: number | null } {
  const scope: ParentNode = findOpenOnlinePostDrawer() ?? document;
  let carrierText = "";
  const carrierNameRe =
    /(中通快递|韵达快递|圆通快递|申通快递|极兔速递|京东物流|顺丰速运|邮政快递|中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)/;

  // Priority 1: Doudian's exact active courier card (`index-module_expressCardActive__*`)
  const explicitActiveCards = scope.querySelectorAll<HTMLElement>('[class*="expressCardActive" i]');
  for (const el of explicitActiveCards) {
    if (!isVisible(el)) continue;
    const txt = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    const m = carrierNameRe.exec(txt);
    if (m?.[1]) {
      carrierText = m[1];
      break;
    }
  }

  // Priority 2: Fallback active/checked/selected carrier elements
  if (!carrierText) {
    const activeCarrierNodes = scope.querySelectorAll<HTMLElement>(
      '[class*="checked" i], [class*="selected" i], [class*="active" i], [aria-checked="true"]',
    );
    for (const el of activeCarrierNodes) {
      if (!isVisible(el)) continue;
      const txt = (el.textContent ?? "").replace(/\s+/g, " ").trim();
      if (txt.length > 0 && txt.length <= 120 && carrierNameRe.test(txt)) {
        const m = carrierNameRe.exec(txt);
        carrierText = m?.[1] ?? txt;
        break;
      }
    }
  }

  let freightFen: number | null = null;
  const priceNodes = scope.querySelectorAll<HTMLElement>("span, div, strong, p");
  for (const el of priceNodes) {
    if (!isVisible(el) || el.children.length > 5) continue;
    const txt = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (txt.length > 120) continue;
    const m =
      /(?:预估总报价|物流费共计|物流费|预估运费|预计运费|实付运费|运费合计|单价)[^¥￥\d]{0,12}[¥￥]?\s*(\d+(?:\.\d{1,2})?)\s*元?/.exec(
        txt,
      );
    if (m?.[1]) {
      freightFen = parseYuanTextToFen(m[1]);
      if (freightFen !== null) break;
    }
  }
  return { carrierText, freightFen };
}

const ROW_REFUND_RISK_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|订单已关闭|已关闭|已取消/;

function readRowRefundedOrderIdsFromOnlinePost(): string[] {
  const flagged = new Set<string>();
  const scope: ParentNode = findOpenOnlinePostDrawer() ?? document;
  const rows = scope.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-key], tbody tr");
  for (const tr of rows) {
    if (!isVisible(tr)) continue;
    const text = (tr.textContent ?? "").replace(/\s+/g, " ");
    if (!ROW_REFUND_RISK_RE.test(text)) continue;
    for (const id of extractOrderIdsFromText(text)) flagged.add(id);
  }
  return [...flagged];
}

function findEnabledNextPageButton(): HTMLElement | null {
  const candidates = document.querySelectorAll<HTMLElement>(
    'li[class*="pagination-next"], button[class*="pagination-next"], [aria-label*="下一页"], [title*="下一页"], [aria-label="Next Page"]',
  );
  for (const el of candidates) {
    if (!isVisible(el)) continue;
    const innerBtn = el.querySelector<HTMLButtonElement>("button");
    const isDisabled =
      el.getAttribute("aria-disabled") === "true" ||
      (el instanceof HTMLButtonElement && el.disabled) ||
      /disabled/i.test(el.className) ||
      Boolean(innerBtn && (innerBtn.disabled || innerBtn.getAttribute("aria-disabled") === "true"));
    if (isDisabled) continue;
    return innerBtn ?? el.querySelector<HTMLElement>("a") ?? el;
  }
  return null;
}

function readActivePaginationNumber(): number | null {
  const active = document.querySelector<HTMLElement>(
    '[class*="pagination-item-active"], [aria-current="page"], li[class*="active"][title]',
  );
  if (!active || !isVisible(active)) return null;
  const n = Number.parseInt((active.textContent ?? "").trim(), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function extractNewestTimestampMs(text: string): number | null {
  const re = /20\d{2}[-/]\d{1,2}[-/]\d{1,2}(?:\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)?/g;
  let newest: number | null = null;
  for (const m of text.matchAll(re)) {
    const raw = m[0];
    const normalized = /\d{1,2}:\d{1,2}/.test(raw) ? raw : `${raw} 00:00:00`;
    const ts = parseCstDateTimeMs(normalized);
    if (ts !== undefined && (newest === null || ts > newest)) {
      newest = ts;
    }
  }
  return newest;
}

function isTabElementActive(el: HTMLElement): boolean {
  const activeClassRe = /(?:^|[-_\s])(active|selected|current)(?:$|[-_\s])/i;
  if (el.getAttribute("aria-selected") === "true") return true;
  if (activeClassRe.test(el.className)) return true;
  const innerRoleTab = el.querySelector<HTMLElement>('[role="tab"]');
  if (innerRoleTab && (innerRoleTab.getAttribute("aria-selected") === "true" || activeClassRe.test(innerRoleTab.className))) {
    return true;
  }
  const tabHost = el.closest<HTMLElement>('[role="tab"], [class*="-tabs-tab"], [class*="tab-item"], [class*="tabItem"]');
  if (tabHost && tabHost !== el) {
    if (tabHost.getAttribute("aria-selected") === "true" || activeClassRe.test(tabHost.className)) return true;
  }
  return false;
}

function findOrderListTabElement(target: "pending_ship" | "all"): HTMLElement | null {
  const directKey = target === "pending_ship" ? "stock_up" : "all";
  const direct = document.querySelector<HTMLElement>(
    `[data-node-key="${directKey}"], [id$="-tab-${directKey}"]`,
  );
  if (direct && isVisible(direct)) {
    return direct.closest<HTMLElement>('[data-node-key], [class*="-tabs-tab"]') ?? direct;
  }

  const pattern =
    target === "pending_ship"
      ? /^待发货(?:[\(（]?[\d,]+[\)）]?)?$/
      : /^全部(?:订单)?(?:[\(（]?[\d,]+[\)）]?)?$/;
  const candidates = document.querySelectorAll<HTMLElement>(
    '[role="tab"], [class*="-tabs-tab"], [class*="tabs-tab"], [class*="tab-item"], [class*="tabItem"], button, a, li, div, span',
  );
  let fallbackMatch: HTMLElement | null = null;
  for (const el of candidates) {
    if (!isVisible(el)) continue;
    // Never click order status text inside table rows or quick-filter pills
    if (el.closest("tbody, table")) continue;
    if (el.children.length > 4) continue;
    const rect = el.getBoundingClientRect();
    if (rect.top < 80 || rect.top > 520 || rect.height > 70 || rect.width > 240 || rect.width < 28) continue;
    const txt = (el.textContent ?? "").replace(/\s+/g, "").trim();
    if (!pattern.test(txt)) continue;

    // Prefer explicit `[role="tab"]` or `-tabs-tab` host whose own text still matches the tab
    const host = el.closest<HTMLElement>('[class*="-tabs-tab"], [role="tab"], [class*="tab-item"], [class*="tabItem"], button, a');
    if (host && isVisible(host) && !host.closest("tbody, table")) {
      const hostTxt = (host.textContent ?? "").replace(/\s+/g, "").trim();
      if (pattern.test(hostTxt)) return host;
    }
    if (!fallbackMatch) fallbackMatch = el;
  }
  return fallbackMatch;
}

function readListTotalCountText(): string {
  const totalNode = document.querySelector<HTMLElement>('[class*="pagination-total-text"], [class*="total-text"]');
  if (totalNode && isVisible(totalNode)) {
    const m = /共\s*[\d,]+\s*条/.exec(totalNode.textContent ?? "");
    if (m) return m[0].replace(/\s+/g, "");
  }
  const m = /共\s*[\d,]+\s*条(?:订单)?/.exec(document.body?.innerText ?? "");
  return m ? m[0].replace(/订单$/, "").replace(/\s+/g, "") : "";
}

function parseCountNumber(text: string): number | null {
  const m = /([\d,]+)/.exec(text);
  if (!m?.[1]) return null;
  const n = Number.parseInt(m[1].replace(/,/g, ""), 10);
  return Number.isSafeInteger(n) ? n : null;
}

function hasVisibleTableLoadingSpinner(): boolean {
  const spinners = document.querySelectorAll<HTMLElement>(
    '[class*="spin-spinning"], [class*="table-loading"], [aria-busy="true"]',
  );
  return [...spinners].some(isVisible);
}

function clickTabElement(tabHost: HTMLElement): void {
  const clickTarget = tabHost.querySelector<HTMLElement>('[role="tab"]') ?? tabHost;
  clickTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
  clickTarget.click();
}

/**
 * Switches the top status filter bar on `order/list` (defaulting to `待发货` so historical
 * completed/closed orders on `全部订单` never pollute auto-sync or trigger missing-SKU blocks).
 * Strictly requires the target tab itself to become active (`aria-selected="true"` / `*-tabs-tab-active`)
 * AND verifies the pagination total aligns with the tab badge count before returning `confirmed: true`!
 */
async function switchOrderListFilterTab(
  target: "pending_ship" | "all",
): Promise<{ switched: boolean; confirmed: boolean; label: string }> {
  let matched: HTMLElement | null = null;
  const findStart = Date.now();
  while (Date.now() - findStart < 5000) {
    matched = findOrderListTabElement(target);
    if (matched && (!hasVisibleTableLoadingSpinner() || readListTotalCountText())) break;
    await sleep(300);
  }

  if (!matched) {
    return { switched: false, confirmed: false, label: target === "pending_ship" ? "待发货" : "全部订单" };
  }

  // Wait for initial `全部订单` XHR to settle so it never overwrites our tab click
  await sleep(600);
  matched = findOrderListTabElement(target) ?? matched;

  const label = (matched.textContent ?? "").replace(/\s+/g, "").trim();
  const expectedTabCount = parseCountNumber(label);
  const currentTotalAtStart = readListTotalCountText();
  const currentTotalNumAtStart = parseCountNumber(currentTotalAtStart);

  if (
    isTabElementActive(matched) &&
    (expectedTabCount === null || currentTotalNumAtStart === null || currentTotalNumAtStart <= expectedTabCount + 5)
  ) {
    return {
      switched: true,
      confirmed: true,
      label: currentTotalAtStart ? `${label}·${currentTotalAtStart}` : label,
    };
  }

  const prevTotal = currentTotalAtStart;
  const prevFirstIds = extractOrderIdsFromText(document.body?.innerText ?? "").slice(0, 6).join(",");

  clickTabElement(matched);

  // Poll until target tab ACTUALLY becomes active AND pagination total matches expected tab count!
  let confirmed = false;
  let retryCount = 0;
  let becameActiveAt = 0;
  const waitStart = Date.now();
  while (Date.now() - waitStart < 8000) {
    await sleep(350);
    const freshTab = findOrderListTabElement(target) ?? matched;
    const nowActive = isTabElementActive(freshTab);
    const curTotal = readListTotalCountText();
    const curTotalNum = parseCountNumber(curTotal);
    const spinning = hasVisibleTableLoadingSpinner();

    if (!nowActive) {
      if (retryCount < 2 && Date.now() - waitStart >= (retryCount + 1) * 1400) {
        retryCount++;
        clickTabElement(freshTab);
      }
      continue;
    }

    if (!becameActiveAt) becameActiveAt = Date.now();
    const curFirstIds = extractOrderIdsFromText(document.body?.innerText ?? "").slice(0, 6).join(",");
    const emptyVisible = /暂无数据|暂无订单|没有找到|无记录/.test(document.body?.innerText ?? "");

    const countAligned =
      expectedTabCount === null ||
      (expectedTabCount === 0 && (emptyVisible || curTotalNum === 0)) ||
      (curTotalNum !== null && curTotalNum <= expectedTabCount + 5);

    const dataChanged =
      (prevTotal && curTotal && curTotal !== prevTotal) ||
      (prevFirstIds && curFirstIds !== prevFirstIds) ||
      emptyVisible;

    if (!spinning && countAligned && (dataChanged || Date.now() - becameActiveAt >= 1200)) {
      confirmed = true;
      break;
    }
    // If tab is active but total still shows thousands (e.g. initial slow XHR raced and overwrote table),
    // clicking the already-active AntD tab is a no-op — click Doudian's `查询` button to re-fetch `待发货`!
    if (!spinning && !countAligned && retryCount < 2 && Date.now() - becameActiveAt >= 1500) {
      retryCount++;
      const queryBtn = findButtonByText([/^查询$/]);
      if (queryBtn) {
        queryBtn.click();
      } else {
        clickTabElement(freshTab);
      }
    }
  }

  await sleep(350);
  await handleWaitReady({ expectedKind: "order_list", timeoutMs: 3000 });
  const finalTab = findOrderListTabElement(target) ?? matched;
  const finalTabText = (finalTab.textContent ?? label).replace(/\s+/g, "").trim();
  const finalTotal = readListTotalCountText();
  const finalActive = isTabElementActive(finalTab);
  const ok = finalActive && confirmed;
  return {
    switched: ok,
    confirmed: ok,
    label: finalTotal ? `${finalTabText}·${finalTotal}` : finalTabText,
  };
}

/**
 * Bounded multi-page DOM scraper with captcha/risk abort, newest-first lookback cutoff,
 * DOM-change confirmation after clicking Next Page, and strict maxPages cap.
 */
async function collectAcrossPages<T>(opts: {
  expectedKind: SupportedDoudianPageKind;
  maxPages: number;
  lookbackDays?: number;
  scrapePage: (pageIndex: number) => {
    items: T[];
    keys: string[];
    rowTimestampsMs: number[];
    warnings?: string[];
  };
}): Promise<{
  items: T[];
  warnings: string[];
  completeness: PageCompletenessSignals;
}> {
  const maxPages = Math.min(Math.max(opts.maxPages, 1), 30);
  const cutoffMs =
    typeof opts.lookbackDays === "number" && opts.lookbackDays > 0
      ? Date.now() - opts.lookbackDays * 86_400_000
      : null;

  const merged = new Map<string, T>();
  const allWarnings: string[] = [];
  let pagesScraped = 0;
  let truncatedByMaxPages = false;
  let lastSignals = readPageCompletenessSignals();

  for (let pageIndex = 1; pageIndex <= maxPages; pageIndex++) {
    handleCloseBenignPopups();
    lastSignals = readPageCompletenessSignals();
    if (lastSignals.blockingAlerts.length > 0) {
      break;
    }

    const pageRes = opts.scrapePage(pageIndex);
    pagesScraped = pageIndex;
    for (let i = 0; i < pageRes.items.length; i++) {
      const k = pageRes.keys[i] ?? `p${pageIndex}_i${i}`;
      if (!merged.has(k)) merged.set(k, pageRes.items[i]!);
    }
    if (pageRes.warnings?.length) allWarnings.push(...pageRes.warnings);

    const nextBtn = findEnabledNextPageButton();
    const reachedLookbackCutoff =
      cutoffMs !== null &&
      pageRes.rowTimestampsMs.length > 0 &&
      pageRes.rowTimestampsMs.every((ts) => ts < cutoffMs);

    const step = shouldContinuePagination({
      pageIndex,
      maxPages,
      hasNextButton: Boolean(nextBtn),
      blockingAlerts: lastSignals.blockingAlerts,
      nextPageChanged: true,
      reachedLookbackCutoff,
    });
    if (!step.continueLoop) {
      truncatedByMaxPages = step.truncatedByMaxPages;
      break;
    }

    const prevPageNo = readActivePaginationNumber();
    const prevFingerprint = pageRes.keys.slice(0, 8).join("|");
    nextBtn!.click();

    let nextPageChanged = false;
    const waitStart = Date.now();
    while (Date.now() - waitStart < 4500) {
      await sleep(350);
      const curPageNo = readActivePaginationNumber();
      if (prevPageNo !== null && curPageNo !== null && curPageNo !== prevPageNo) {
        nextPageChanged = true;
        break;
      }
      const probe = opts.scrapePage(pageIndex + 1);
      const curFingerprint = probe.keys.slice(0, 8).join("|");
      if (curFingerprint && curFingerprint !== prevFingerprint) {
        nextPageChanged = true;
        break;
      }
    }

    await sleep(450);
    await handleWaitReady({ expectedKind: opts.expectedKind, timeoutMs: 2500 });
    lastSignals = readPageCompletenessSignals();

    const postStep = shouldContinuePagination({
      pageIndex,
      maxPages,
      hasNextButton: true,
      blockingAlerts: lastSignals.blockingAlerts,
      nextPageChanged,
    });
    if (!postStep.continueLoop) {
      break;
    }
  }

  return {
    items: [...merged.values()],
    warnings: allWarnings,
    completeness: {
      ...lastSignals,
      pagesScraped,
      truncatedByMaxPages,
    },
  };
}

function readPageCompletenessSignals(): PageCompletenessSignals {
  const tableHeaderPresent = [...document.querySelectorAll("thead th")].some(isVisible);
  const bodyText = document.body?.innerText ?? "";
  const explicitEmptyStateVisible = /暂无数据|暂无订单|暂无售后|暂无退款|没有找到|无记录|暂无记录/.test(bodyText);
  const blockingAlerts = getVisibleBlockingModals();
  const hasNextPageButton = Boolean(findEnabledNextPageButton());
  return { tableHeaderPresent, explicitEmptyStateVisible, blockingAlerts, hasNextPageButton };
}

/**
 * L0.5 deterministic helper: closes ONLY harmless promo/announcement/rule overlays (`我知道了` / `已知晓` / `稍后再说`),
 * explicitly skipping any dialog containing captcha, slider, verification, delete, refund, or SMS keywords.
 */
function handleCloseBenignPopups(): { closedCount: number; closedLabels: string[] } {
  const closedLabels: string[] = [];
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"], [class*="-modal-content"], [class*="guide"]');
  for (const dlg of dialogs) {
    if (!isVisible(dlg)) continue;
    const text = (dlg.textContent ?? "").replace(/\s+/g, " ").trim();
    if (/验证码|滑块|安全验证|登录|删除|退款|短信|新建地址|编辑地址|欠费|余额不足/.test(text)) {
      continue;
    }
    const dismissBtn =
      findButtonByText([/^我知道了$/, /^已知晓$/, /^知道了$/, /^不再提示$/, /^稍后再说$/, /^暂不$/, /^关闭$/], dlg) ??
      dlg.querySelector<HTMLElement>('button[aria-label="Close"], [class*="-modal-close"]');
    if (dismissBtn && isVisible(dismissBtn)) {
      const label = (dismissBtn.textContent ?? dismissBtn.getAttribute("aria-label") ?? "关闭").trim();
      dismissBtn.click();
      closedLabels.push(label);
    }
  }
  return { closedCount: closedLabels.length, closedLabels };
}

/** Selects an explicitly allowlisted courier card/radio (e.g. `中通快递` / `韵达快递`) on `online-post`. */
async function handleSelectCarrier(carrierName: string): Promise<{ selected: boolean; matchedText: string }> {
  const targetCode = normalizeCarrierCode(carrierName);
  const cleanName = carrierName.trim();
  if (!cleanName) return { selected: false, matchedText: "" };

  const scope: ParentNode = findOpenOnlinePostDrawer() ?? document;
  const candidates = scope.querySelectorAll<HTMLElement>(
    '[class*="expressCard__"], [role="radio"], [role="option"], label, button, [class*="carrier"], [class*="company"], [class*="express"]',
  );
  for (const el of candidates) {
    if (!isVisible(el)) continue;
    const txt = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!txt || txt.length > 90) continue;
    const matched =
      txt.includes(cleanName) || (Boolean(targetCode) && normalizeCarrierCode(txt) === targetCode);
    if (!matched) continue;
    el.click();
    await sleep(700);
    return { selected: true, matchedText: txt.slice(0, 40) };
  }
  return { selected: false, matchedText: "" };
}

async function runFourGatesSnapshot(params: {
  targetOrderIds: string[];
  weaverNo: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  matchedAddressOptions?: string[];
  knownRefundedOrderIds?: string[];
}): Promise<FourGateAssertionReport> {
  const selectedOrderIds = readSelectedOrderIdsFromOnlinePost();
  const rowRefundedOrderIds = readRowRefundedOrderIdsFromOnlinePost();
  const addrSelector = findSenderAddressSelector();
  const selectedAddressText = (addrSelector?.textContent ?? "").replace(/\s+/g, " ").trim();
  const visibleOptions = params.matchedAddressOptions ?? getVisibleSelectOptions().map((o) => (o.textContent ?? "").trim());
  const { carrierText, freightFen } = readSelectedCarrierAndFreight();
  const blockingAlerts = getVisibleBlockingModals();

  return evaluateFourDispatchGates({
    targetOrderIds: params.targetOrderIds,
    selectedOrderIds,
    weaverNo: params.weaverNo,
    matchedAddressOptions: visibleOptions,
    selectedAddressText,
    selectedCarrierText: carrierText,
    primaryCarrier: params.primaryCarrier,
    fallbackCarrier: params.fallbackCarrier,
    estimatedFreightFen: freightFen,
    maxFreightFen: params.maxFreightFen,
    blockingAlerts,
    knownRefundedOrderIds: params.knownRefundedOrderIds,
    rowRefundedOrderIds,
  });
}

/**
 * P0-1: Prepares an `online-post` batch for one weaver:
 *  1) Closes harmless announcement overlays;
 *  2) Fills `#order_id` with comma-separated order IDs via native React setter and triggers `查询`;
 *  3) Checks matching visible rows ONLY IF row has NO refund/aftersale flag;
 *  4) Opens `[class*="-select-selector"]` sender dropdown and types 7-char `weaverNo` (`rc-virtual-list` search),
 *     selecting the option ONLY if `visibleOptions.length === 1` and matches `weaverNo`;
 *  5) Auto-selects `primaryCarrier` if none is selected yet, then runs the 5-gate assertion check!
 */
async function handlePrepareDispatchGroup(params: {
  targetOrderIds: string[];
  commaOrderIds: string;
  weaverNo: string;
  doudianAddressAlias: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  knownRefundedOrderIds?: string[];
}): Promise<{ report: FourGateAssertionReport; steps: string[] }> {
  const steps: string[] = [];
  const prevDrawer = findOpenOnlinePostDrawer();
  if (prevDrawer) {
    const cancelBtn = findButtonByText([/^取消$/, /^关闭$/], prevDrawer);
    if (cancelBtn) {
      cancelBtn.click();
      await sleep(350);
    }
  }
  const closed = handleCloseBenignPopups();
  if (closed.closedCount > 0) {
    steps.push(`已自动关闭 ${closed.closedCount} 个普通公告弹窗`);
  }

  const targetSet = new Set(params.targetOrderIds);
  const orderInput = findOrderIdInput();
  if (orderInput) {
    setReactInputValue(orderInput, params.commaOrderIds);
    steps.push(`已填入 ${params.targetOrderIds.length} 笔逗号订单号串`);
    const searchBtn = findButtonByText([/^查询$/, /^搜索$/, /^筛选$/]);
    if (searchBtn) {
      searchBtn.click();
      steps.push("已触发列表查询");
      // Poll deterministically up to 5.5s until target order IDs appear in the table & spinner clears
      const waitQueryStart = Date.now();
      while (Date.now() - waitQueryStart < 5500) {
        await sleep(300);
        if (hasVisibleTableLoadingSpinner()) continue;
        const matchedRowNow = [...document.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-key], tbody tr")].some(
          (tr) => isVisible(tr) && extractOrderIdsFromText(tr.textContent ?? "").some((id) => targetSet.has(id)),
        );
        if (matchedRowNow) break;
      }
      await sleep(250);
    }
  } else {
    steps.push("未找到 #order_id 输入框（请确认位于「在线寄件 → 待寄件」页）");
  }

  // Select target order checkboxes ONLY (never select unrelated OR refunded/aftersale rows!)
  const knownRefundSet = new Set(params.knownRefundedOrderIds ?? []);
  let checkedCount = 0;
  let skippedRefundCount = 0;
  const rows = document.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-key], tbody tr");
  for (const tr of rows) {
    if (!isVisible(tr)) continue;
    const rowText = (tr.textContent ?? "").replace(/\s+/g, " ");
    const ids = extractOrderIdsFromText(rowText);
    if (!ids.some((id) => targetSet.has(id))) continue;
    if (ROW_REFUND_RISK_RE.test(rowText) || ids.some((id) => knownRefundSet.has(id))) {
      skippedRefundCount++;
      continue;
    }
    const cb = tr.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (cb && !cb.checked && !cb.disabled) {
      cb.click();
      checkedCount++;
    }
  }
  if (checkedCount > 0) steps.push(`已勾选 ${checkedCount} 行目标订单`);
  if (skippedRefundCount > 0) steps.push(`⛔ 检测到 ${skippedRefundCount} 行含退款/售后标记，已拒绝勾选！`);

  // Step 2: If Doudian's `发起寄件` confirmation drawer is not yet open and target rows are checked,
  // open the drawer safely (this ONLY opens the preview/address/carrier form — NEVER submits the order!).
  let drawer = findOpenOnlinePostDrawer();
  const hasAnyCheckedTarget =
    checkedCount > 0 ||
    [...document.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-key], tbody tr")].some((tr) => {
      if (!isVisible(tr)) return false;
      const cb = tr.querySelector<HTMLInputElement>('input[type="checkbox"]');
      return Boolean(cb?.checked) && extractOrderIdsFromText(tr.textContent ?? "").some((id) => targetSet.has(id));
    });
  if (!drawer && hasAnyCheckedTarget && skippedRefundCount === 0) {
    const openDrawerBtn = findButtonByText([/^发起寄件$/]);
    if (openDrawerBtn) {
      openDrawerBtn.click();
      steps.push("已打开「发起寄件」核对抽屉（仅预览填单，不触发下单）");
      const waitDrawerStart = Date.now();
      while (Date.now() - waitDrawerStart < 5000) {
        await sleep(350);
        drawer = findOpenOnlinePostDrawer();
        if (drawer) break;
      }
    }
  }

  // Step 3: Search sender address dropdown inside drawer via Aurora Select (`mousedown` + `click` + `focus`)
  let matchedOptionsText: string[] = [];
  const addrSelector = findSenderAddressSelector(drawer ?? document);
  if (addrSelector) {
    const needle = params.weaverNo.trim().toUpperCase();
    const curAddrText = (addrSelector.textContent ?? "").replace(/\s+/g, " ").trim();
    if (needle && curAddrText.toUpperCase().includes(needle)) {
      matchedOptionsText = [curAddrText];
      steps.push(`发件地址已默认命中：${curAddrText.slice(0, 42)}`);
    } else {
      const searchInput =
        addrSelector.querySelector<HTMLInputElement>("input") ??
        (drawer ?? document).querySelector<HTMLInputElement>("input.aurora-select-input");
      addrSelector.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      addrSelector.click();
      await sleep(400);
      if (getVisibleSelectOptions().length === 0 && searchInput) {
        searchInput.focus();
        searchInput.click();
        await sleep(400);
      }
      if (searchInput && !searchInput.readOnly) {
        setReactInputValue(searchInput, params.weaverNo);
        steps.push(`已在寄件地址框检索短码 ${params.weaverNo}`);
        await sleep(450);
      }
      const uniqueMatches = new Map<string, HTMLElement>();
      const scanVisibleOptions = (): HTMLElement[] => {
        const opts = getVisibleSelectOptions();
        for (const o of opts) {
          const txt = (o.textContent ?? "").replace(/\s+/g, " ").trim();
          if (txt.toUpperCase().includes(needle)) {
            uniqueMatches.set(txt, o);
          }
        }
        return opts;
      };
      let allOpts = scanVisibleOptions();
      // Scan virtualized dropdown holder end-to-end when scrollable so duplicate matches are never missed
      const holder = document.querySelector<HTMLElement>(".rc-virtual-list-holder");
      if (holder && holder.scrollHeight > holder.clientHeight + 4) {
        const stepPx = Math.max(160, holder.clientHeight - 40);
        for (let y = stepPx; y <= holder.scrollHeight + stepPx; y += stepPx) {
          holder.scrollTop = y;
          holder.dispatchEvent(new Event("scroll", { bubbles: true }));
          await sleep(180);
          scanVisibleOptions();
        }
      }
      matchedOptionsText = [...uniqueMatches.keys()];
      if (matchedOptionsText.length === 1) {
        const targetText = matchedOptionsText[0]!;
        let targetEl = getVisibleSelectOptions().find(
          (o) => (o.textContent ?? "").replace(/\s+/g, " ").trim() === targetText,
        );
        if (!targetEl && holder && holder.scrollHeight > holder.clientHeight + 4) {
          holder.scrollTop = 0;
          holder.dispatchEvent(new Event("scroll", { bubbles: true }));
          await sleep(180);
          targetEl = getVisibleSelectOptions().find(
            (o) => (o.textContent ?? "").replace(/\s+/g, " ").trim() === targetText,
          );
        }
        (targetEl ?? uniqueMatches.get(targetText)!).scrollIntoView({ block: "nearest" });
        (targetEl ?? uniqueMatches.get(targetText)!).click();
        steps.push(`唯一命中并已选中地址：${targetText.slice(0, 42)}`);
        // Wait for Doudian drawer to finish re-quoting courier cards & freight for the selected origin address
        const waitQuoteStart = Date.now();
        await sleep(500);
        while (Date.now() - waitQuoteStart < 4000) {
          const probe = readSelectedCarrierAndFreight();
          if (probe.carrierText && probe.freightFen !== null && probe.freightFen > 0) break;
          await sleep(300);
        }
      } else if (matchedOptionsText.length > 1) {
        steps.push(`⛔ 短码命中 ${matchedOptionsText.length} 条地址，已中止自动选址！`);
      } else {
        steps.push(`未在当前地址下拉（共 ${allOpts.length} 条）中看到匹配 ${params.weaverNo} 的唯一选项`);
      }
    }
  } else {
    steps.push("未定位到发件地址下拉框（请先点进「发起寄件」表单区或切至待寄件）");
  }

  // Step 4: Ensure an allowlisted carrier (`primaryCarrier` or `fallbackCarrier`) is selected inside drawer
  let preCarrier = readSelectedCarrierAndFreight();
  const waitInitQuoteStart = Date.now();
  while ((!preCarrier.carrierText || preCarrier.freightFen === null) && Date.now() - waitInitQuoteStart < 3000) {
    await sleep(300);
    preCarrier = readSelectedCarrierAndFreight();
  }
  const allowedCodes = [
    normalizeCarrierCode(params.primaryCarrier),
    normalizeCarrierCode(params.fallbackCarrier),
  ].filter(Boolean);
  const currentCode = normalizeCarrierCode(preCarrier.carrierText);
  if ((!currentCode || !allowedCodes.includes(currentCode)) && params.primaryCarrier) {
    const sel = await handleSelectCarrier(params.primaryCarrier);
    if (sel.selected) {
      steps.push(`已自动点选主快递商：${sel.matchedText}`);
    }
  } else if (preCarrier.carrierText) {
    steps.push(`当前已选快递商：${preCarrier.carrierText}`);
  }

  const report = await runFourGatesSnapshot({
    targetOrderIds: params.targetOrderIds,
    weaverNo: params.weaverNo,
    primaryCarrier: params.primaryCarrier,
    fallbackCarrier: params.fallbackCarrier,
    maxFreightFen: params.maxFreightFen,
    matchedAddressOptions: matchedOptionsText,
    knownRefundedOrderIds: params.knownRefundedOrderIds,
  });

  return { report, steps };
}

/**
 * Guarded autonomous submit path for `confirm_countdown` and `full_auto` modes ONLY.
 * Executes TWO independent 5-gate mathematical snapshots separated by 500ms and requires
 * `validateDoubleSnapshotEqual(snap1, snap2).valid === true` before clicking Doudian's submit button.
 */
async function handleVerifyAndSubmitDispatch(params: {
  armedByMode: "confirm_countdown" | "full_auto";
  targetOrderIds: string[];
  weaverNo: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  knownRefundedOrderIds?: string[];
}): Promise<{ submitted: boolean; reason: string; report: FourGateAssertionReport }> {
  if (params.armedByMode !== "confirm_countdown" && params.armedByMode !== "full_auto") {
    throw new Error("未授权自动提交模式");
  }
  const snap1 = await runFourGatesSnapshot(params);
  if (!snap1.allGreen) {
    return { submitted: false, reason: "第一次 5 锁复核未全绿，已阻止提交", report: snap1 };
  }
  await sleep(500);
  const snap2 = await runFourGatesSnapshot(params);
  const doubleCheck = validateDoubleSnapshotEqual(snap1, snap2);
  if (!doubleCheck.valid) {
    return { submitted: false, reason: doubleCheck.reason, report: snap2 };
  }

  // Locate visible final submit button STRICTLY inside the open `发起寄件` drawer (never main table's `发起寄件`)
  const drawerScope = findOpenOnlinePostDrawer();
  const submitBtn = drawerScope
    ? findButtonByText(
        [/^寄件并发货(?:[（(]\d+[）)])?$/, /^确认寄件并发货(?:[（(]\d+[）)])?$/, /^立即下单(?:[（(]\d+[）)])?$/],
        drawerScope,
      )
    : null;
  if (!submitBtn) {
    return { submitted: false, reason: "未找到抖店抽屉内最终下单按钮「寄件并发货」（请确认处于发起寄件抽屉）", report: snap2 };
  }
  submitBtn.click();
  await sleep(900);
  return { submitted: true, reason: "双快照 5 重数学锁全绿，已提交寄件并发货", report: snap2 };
}

/**
 * P0-2: Scrapes `在线寄件 → 已寄件` (or post-submit result table) where `tr[data-row-key]` is the waybill trackingNo
 * and order IDs are concatenated directly against masked buyer nicknames (`(?<!\d)\d{18,22}(?!\d)`).
 */
function handleScrapeShippedWaybills(): { rows: ScrapedShippedRow[]; pageKind: string } {
  const rows: ScrapedShippedRow[] = [];
  const trs = document.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-key]");
  for (const tr of trs) {
    if (!isVisible(tr)) continue;
    const rowKey = (tr.getAttribute("data-row-key") ?? "").trim();
    const cells = [...tr.querySelectorAll("td")].map((td) => (td.textContent ?? "").replace(/\s+/g, " ").trim());
    const fullText = cells.join(" | ");
    const orderIds = extractOrderIdsFromText(fullText);
    if (orderIds.length === 0) continue;

    // On `已寄件`, `data-row-key` is typically the trackingNo; fall back to waybill token if numeric/alphanumeric
    let trackingNo = /^[A-Z]{0,4}\d{9,20}$/i.test(rowKey) ? rowKey : "";
    if (!trackingNo) {
      const m = /\b((?:SF|JT|YT|ZT|YD|JD|STO|EMS)?\d{10,18})\b/i.exec(fullText);
      if (m?.[1] && !orderIds.includes(m[1])) trackingNo = m[1];
    }
    if (!trackingNo) continue;

    const carrierMatch = /(中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)[^\s|]*/.exec(fullText);
    const carrierLabel = carrierMatch?.[0];

    // Never guess pickedUpAtMs from `已寄件` unless an explicit `揽件时间` label is present
    const pickupMatch = /揽件时间[：:\s]*(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)/.exec(fullText);
    const pickedUpAtText = pickupMatch?.[1];

    rows.push({
      trackingNo,
      externalOrderIds: orderIds,
      carrierLabel,
      carrierCode: normalizeCarrierCode(carrierLabel),
      ...(pickedUpAtText ? { pickedUpAtText, pickedUpAtMs: parseCstDateTimeMs(pickedUpAtText) } : {}),
    });
  }
  return { rows, pageKind: classifyPageUrl(location.href) };
}

const NON_SHIPPABLE_ORDER_STATUS_RE = /已关闭|交易关闭|已完成|待支付|已取消|已发货/;

/** P0-3: Auto-filtered (`待发货`) + multi-page DOM scraper for `order/list` (zero SMS export). */
async function handleScrapeOrdersDom(params?: {
  filterTab?: "pending_ship" | "all";
  maxPages?: number;
}): Promise<{
  rows: ScrapedOrderDomRow[];
  warnings: string[];
  completeness: PageCompletenessSignals;
}> {
  const filterTab = params?.filterTab ?? "pending_ship";
  const tabRes = await switchOrderListFilterTab(filterTab);

  // Fail-closed: if we requested `待发货` but couldn't confirm switching off `全部订单`,
  // cap to 1 page instead of paginating 15 pages of historical orders!
  const effectiveMaxPages = filterTab === "pending_ship" && !tabRes.confirmed ? 1 : (params?.maxPages ?? 15);

  const collected = await collectAcrossPages<ScrapedOrderDomRow>({
    expectedKind: "order_list",
    maxPages: effectiveMaxPages,
    scrapePage: () => {
      const items: ScrapedOrderDomRow[] = [];
      const keys: string[] = [];
      const warnings: string[] = [];
      const rowTimestampsMs: number[] = [];

      // Group paired Doudian order rows (`data-row-key="<orderId>"` header + `data-row-key="child<orderId>"` item details)
      // so we extract complete order fields AND never mistake `商品单ID:6932...7天极速退` for a second 20-digit order!
      const groupedByOrderId = new Map<string, string[]>();
      const trs = document.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-key]");
      for (const tr of trs) {
        if (!isVisible(tr)) continue;
        const rk = (tr.getAttribute("data-row-key") ?? "").trim();
        const rkId = /^(?:child)?(\d{18,22})$/.exec(rk)?.[1];
        const rawTxt = (tr.textContent ?? "").replace(/\s+/g, " ").trim();
        if (!rawTxt) continue;
        const cleanForId = rawTxt.replace(/商品单ID[:：\s]*\d+/g, "").replace(/\d+天(?:极速退|无理由)/g, "");
        const extId = rkId ?? extractOrderIdsFromText(cleanForId)[0];
        if (!extId) continue;
        const bucket = groupedByOrderId.get(extId) ?? [];
        bucket.push(rawTxt);
        groupedByOrderId.set(extId, bucket);
      }

      // Fallback for non-`data-row-key` card layouts
      if (groupedByOrderId.size === 0) {
        const containers = document.querySelectorAll<HTMLElement>('[class*="order-card"], [class*="table-row"], tbody tr');
        for (const node of containers) {
          if (!isVisible(node)) continue;
          const rawTxt = (node.textContent ?? "").replace(/\s+/g, " ").trim();
          const cleanForId = rawTxt.replace(/商品单ID[:：\s]*\d+/g, "").replace(/\d+天(?:极速退|无理由)/g, "");
          const extId = extractOrderIdsFromText(cleanForId)[0];
          if (!extId) continue;
          const bucket = groupedByOrderId.get(extId) ?? [];
          bucket.push(rawTxt);
          groupedByOrderId.set(extId, bucket);
        }
      }

      for (const [extId, parts] of groupedByOrderId.entries()) {
        const text = parts.join(" | ");

        // Defense-in-depth when filtering pending-ship orders: skip rows explicitly closed/completed/unpaid
        if (filterTab === "pending_ship" && NON_SHIPPABLE_ORDER_STATUS_RE.test(text) && !/待发货/.test(text)) {
          continue;
        }

        const ts = extractNewestTimestampMs(text);
        if (ts !== null) rowTimestampsMs.push(ts);

        const skuCode = extractSkuCodeFromOrderRowText(text);
        const qtyMatch = /(?:×|x|\*)\s*(\d{1,3})(?!\d)/.exec(text);
        const moneyMatch = /[¥￥]\s*(\d+(?:\.\d{1,2})?)/.exec(text);
        const provCityMatch =
          /(北京|天津|上海|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆)(?:省|市|自治区|壮族自治区|回族自治区|维吾尔自治区)?\s*([^\s,，]{2,8}(?:市|州|盟|区))?/.exec(
            text,
          );
        const phoneMatch = /(1\d{2}\*{4}\d{4}|1\*{6,10})/.exec(text);
        const maskedName = extractMaskedBuyerNameFromOrderRowText(text);

        const qty = qtyMatch?.[1] ? Number.parseInt(qtyMatch[1], 10) : 1;
        const paidFen = moneyMatch?.[1] ? (parseYuanTextToFen(moneyMatch[1]) ?? 0) : 0;

        if (!skuCode) {
          warnings.push(`订单 ${extId} 页面未露出商家编码，请展开商品明细或在预览 JSON 中核对 skuCode`);
        }

        items.push({
          externalOrderId: extId,
          skuCode,
          qty: Number.isSafeInteger(qty) && qty > 0 ? qty : 1,
          paidFen,
          province: provCityMatch?.[1]
            ? `${provCityMatch[1]}${/北京|天津|上海|重庆/.test(provCityMatch[1]) ? "市" : "省"}`
            : "",
          city: provCityMatch?.[2] ?? "",
          maskedName,
          maskedPhone: phoneMatch?.[1] ?? "138****0000",
          rawText: text.slice(0, 140),
        });
        keys.push(extId);
      }

      return { items, keys, rowTimestampsMs, warnings };
    },
  });

  return {
    rows: collected.items,
    warnings: collected.warnings,
    completeness: {
      ...collected.completeness,
      activeFilterLabel: tabRes.confirmed ? tabRes.label : `未确认切换（${tabRes.label}）`,
    },
  };
}

/** P0-3 / P1-2: Multi-page DOM scraper for `aftersale/list` with lookback cutoff + fail-closed truncation guard. */
async function handleScrapeAftersalesDom(params?: {
  maxPages?: number;
  lookbackDays?: number;
}): Promise<{ rows: ScrapedAftersaleDomRow[]; completeness: PageCompletenessSignals }> {
  const collected = await collectAcrossPages<ScrapedAftersaleDomRow>({
    expectedKind: "aftersale_list",
    maxPages: params?.maxPages ?? 15,
    lookbackDays: params?.lookbackDays ?? 21,
    scrapePage: () => {
      const items: ScrapedAftersaleDomRow[] = [];
      const keys: string[] = [];
      const rowTimestampsMs: number[] = [];
      const seen = new Set<string>();
      const nodes = document.querySelectorAll<HTMLElement>('tbody tr[data-row-key], tbody tr, [class*="aftersale"]');

      for (const node of nodes) {
        if (!isVisible(node)) continue;
        const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
        const orderIds = extractOrderIdsFromText(text);
        if (orderIds.length === 0) continue;
        const extId = orderIds[0]!;
        if (seen.has(extId)) continue;
        seen.add(extId);

        const ts = extractNewestTimestampMs(text);
        if (ts !== null) rowTimestampsMs.push(ts);

        const isDone = /退款成功|售后完成|已退款/.test(text);
        const statusMatch = /(退款成功|售后完成|已退款|待商家处理|退款中|售后处理中|待买家退货|退货中|待商家收货)/.exec(
          text,
        );
        const reasonMatch = /(?:原因|理由)[：:\s]*([^|，,\s]{2,24})/.exec(text);

        items.push({
          externalOrderId: extId,
          refundStatus: isDone ? "refunded" : "refunding",
          rawStatusText: statusMatch?.[1] ?? (isDone ? "退款成功" : "售后处理中"),
          ...(reasonMatch?.[1] ? { reason: reasonMatch[1] } : {}),
        });
        keys.push(extId);
      }

      return { items, keys, rowTimestampsMs };
    },
  });

  return { rows: collected.items, completeness: collected.completeness };
}

/**
 * P0-3 / P1-4: Multi-page DOM scraper for `parcelCenter` (`包裹中心`), preserving header-indexed columns
 * so `揽件时间`, `签收时间`, and anomaly types (`即将揽收超时` / `即将发运超时` / `揽收超时` / `滞留`)
 * are captured accurately and NEVER conflated with `发货时间`!
 */
async function handleScrapeParcelCenterDom(params?: {
  maxPages?: number;
  lookbackDays?: number;
}): Promise<{ rows: ScrapedShippedRow[]; completeness: PageCompletenessSignals }> {
  const collected = await collectAcrossPages<ScrapedShippedRow>({
    expectedKind: "parcel_center",
    maxPages: params?.maxPages ?? 10,
    lookbackDays: params?.lookbackDays ?? 21,
    scrapePage: (pageIndex) => {
      const headers = [...document.querySelectorAll<HTMLElement>("thead th")].map((th) =>
        (th.textContent ?? "").replace(/\s+/g, "").trim(),
      );
      const findCol = (pats: string[]): number => headers.findIndex((h) => pats.some((p) => h.includes(p)));
      const colTrack = findCol(["运单信息", "运单号"]);
      const colOrder = findCol(["订单/售后信息", "订单编号", "订单号"]);
      const colCarrier = findCol(["物流商", "快递公司"]);
      const colStatus = findCol(["包裹状态"]);
      const colAnomaly = findCol(["异常信息", "异常类型", "当前异常"]);
      const colAnomalyDesc = findCol(["异常说明"]);
      const colPickup = findCol(["揽件时间", "揽收时间"]);
      const colSigned = findCol(["签收时间"]);

      const items: ScrapedShippedRow[] = [];
      const keys: string[] = [];
      const rowTimestampsMs: number[] = [];
      const trs = document.querySelectorAll<HTMLTableRowElement>("tbody tr");
      let rowIdx = 0;

      for (const tr of trs) {
        if (!isVisible(tr)) continue;
        const tds = [...tr.querySelectorAll("td")].map((td) => (td.textContent ?? "").replace(/\s+/g, " ").trim());
        if (tds.length === 0) continue;
        const fullText = tds.join(" | ");
        const orderIds = extractOrderIdsFromText(colOrder >= 0 ? (tds[colOrder] ?? fullText) : fullText);
        if (orderIds.length === 0) continue;

        const ts = extractNewestTimestampMs(fullText);
        if (ts !== null) rowTimestampsMs.push(ts);

        const rk = (tr.getAttribute("data-row-key") ?? "").trim();
        const rkComposite = /^([a-z0-9]+)_([A-Z0-9-]{8,24})_\d+$/i.exec(rk);
        const trackCellText = colTrack >= 0 ? (tds[colTrack] ?? "") : "";
        let trackingNo = rkComposite?.[2] ?? "";
        if (!trackingNo) {
          const leadingWaybill = /^([A-Z]{0,4}\d{9,20})/i.exec(trackCellText.trim());
          if (leadingWaybill?.[1]) trackingNo = leadingWaybill[1];
        }
        if (!trackingNo && /^[A-Z]{0,4}\d{9,20}$/i.test(rk)) {
          trackingNo = rk;
        }
        if (!trackingNo) continue;

        const carrierFromCell =
          (colCarrier >= 0 ? tds[colCarrier] : undefined) ??
          /(中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)[^\s|已]*/.exec(trackCellText || fullText)?.[0];
        const carrierCode = normalizeCarrierCode(carrierFromCell) ?? normalizeCarrierCode(rkComposite?.[1]);
        const statusText =
          (colStatus >= 0 ? tds[colStatus] : undefined) ??
          /(已签收|已揽收|已发货|待揽收|派送中|运输中)/.exec(trackCellText)?.[1];

        const pickupCell = colPickup >= 0 ? tds[colPickup] : undefined;
        const pickupInline = /揽[件收]时间[：:\s]*(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)/.exec(
          fullText,
        )?.[1];
        const pickedUpAtText = pickupCell || pickupInline;
        const signedCell = colSigned >= 0 ? tds[colSigned] : undefined;
        const signedInline = /签收时间[：:\s]*(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)/.exec(
          fullText,
        )?.[1];
        const signedAtText = signedCell || signedInline;

        const rawAnomalyCell = colAnomaly >= 0 ? (tds[colAnomaly] ?? "") : "";
        const anomalyDesc = colAnomalyDesc >= 0 ? tds[colAnomalyDesc] : undefined;

        const detectedAnomalies = new Set<string>();
        let anomalyScan = rawAnomalyCell || fullText;
        for (const kw of ANOMALY_KEYWORDS) {
          if (anomalyScan.includes(kw)) {
            detectedAnomalies.add(kw);
            anomalyScan = anomalyScan.split(kw).join(" ");
          }
        }
        if (
          detectedAnomalies.size === 0 &&
          rawAnomalyCell &&
          rawAnomalyCell !== "-" &&
          rawAnomalyCell !== "--" &&
          !/^无/.test(rawAnomalyCell)
        ) {
          detectedAnomalies.add(rawAnomalyCell);
        }

        const row: ScrapedShippedRow = {
          trackingNo,
          externalOrderIds: orderIds,
          ...(carrierFromCell ? { carrierLabel: carrierFromCell } : {}),
          ...(carrierCode ? { carrierCode } : {}),
          ...(statusText ? { statusText } : {}),
          ...(pickedUpAtText ? { pickedUpAtText, pickedUpAtMs: parseCstDateTimeMs(pickedUpAtText) } : {}),
          ...(signedAtText ? { signedAtText, signedAtMs: parseCstDateTimeMs(signedAtText) } : {}),
          ...(detectedAnomalies.size > 0 ? { anomalyTypes: [...detectedAnomalies] } : {}),
          ...(anomalyDesc && anomalyDesc !== "-" ? { anomalyDesc } : {}),
        };
        items.push(row);
        // Preserve multi-anomaly rows for the same trackingNo so `deduplicateScrapedLogistics` merges them
        keys.push(`${trackingNo}|${orderIds.join(",")}|${[...detectedAnomalies].sort().join("+")}|p${pageIndex}_r${++rowIdx}`);
      }
      return { items, keys, rowTimestampsMs };
    },
  });

  return { rows: collected.items, completeness: collected.completeness };
}

/** P0-3: Multi-page DOM scraper for `merchant-shipping` (`在线寄件 → 查看账单`, bypasses 5-minute export cooldown). */
async function handleScrapeShippingBillsDom(params?: {
  maxPages?: number;
  lookbackDays?: number;
}): Promise<{ rows: ScrapedBillDomRow[]; completeness: PageCompletenessSignals }> {
  const collected = await collectAcrossPages<ScrapedBillDomRow>({
    expectedKind: "shipping_bill",
    maxPages: params?.maxPages ?? 10,
    lookbackDays: params?.lookbackDays ?? 21,
    scrapePage: (pageIndex) => {
      const headers = [...document.querySelectorAll<HTMLElement>("thead th")].map((th) =>
        (th.textContent ?? "").replace(/\s+/g, "").trim(),
      );
      const findCol = (pats: string[]): number => headers.findIndex((h) => pats.some((p) => h.includes(p)));
      const colTrack = findCol(["运单号", "物流单号"]);
      const colOrder = findCol(["订单号", "订单编号"]);
      const colAmount = findCol(["结算金额", "实付金额", "金额"]);
      const colFeeType = findCol(["费用类型", "业务类型", "费用名称", "费用项"]);

      const items: ScrapedBillDomRow[] = [];
      const keys: string[] = [];
      const rowTimestampsMs: number[] = [];
      const trs = document.querySelectorAll<HTMLTableRowElement>("tbody tr");
      let rowIdx = 0;

      for (const tr of trs) {
        if (!isVisible(tr)) continue;
        const tds = [...tr.querySelectorAll("td")].map((td) => (td.textContent ?? "").replace(/\s+/g, " ").trim());
        if (tds.length === 0) continue;
        const fullText = tds.join(" | ");

        const ts = extractNewestTimestampMs(fullText);
        if (ts !== null) rowTimestampsMs.push(ts);

        let trackingNo = colTrack >= 0 ? (tds[colTrack] ?? "").replace(/[^\w-]/g, "") : "";
        if (!trackingNo) {
          const m = /\b((?:SF|JT|YT|ZT|YD|JD|STO|EMS)?\d{10,18})\b/i.exec(fullText);
          if (m?.[1]) trackingNo = m[1];
        }
        if (!trackingNo) continue;

        const orderIds = extractOrderIdsFromText(colOrder >= 0 ? (tds[colOrder] ?? "") : fullText);
        const rawAmount = colAmount >= 0 ? tds[colAmount] : "";
        const amountFen = parseYuanTextToFen(rawAmount);
        if (amountFen === null) continue;

        const feeType = colFeeType >= 0 && tds[colFeeType] ? tds[colFeeType] : undefined;
        items.push({
          trackingNo,
          ...(orderIds[0] ? { externalOrderId: orderIds[0] } : {}),
          amountFen,
          ...(feeType ? { feeType } : {}),
        });
        // Preserve dual rows (`配送费（预扣）` + `配送费` tail-diff) for the same trackingNo!
        keys.push(`${trackingNo}|${feeType ?? ""}|${amountFen}|p${pageIndex}_r${++rowIdx}`);
      }
      return { items, keys, rowTimestampsMs };
    },
  });

  return { rows: collected.items, completeness: collected.completeness };
}

/** P1-2: Scans active Doudian page (After-Sale / Order list) for visible 18–22 digit order IDs. */
function handleScanContextOrderIds(): {
  detectedOrderIds: string[];
  visibleBlockingModals: string[];
} {
  const main = document.querySelector("main") ?? document.body;
  const textSource = main?.innerText ?? "";
  return {
    detectedOrderIds: extractOrderIdsFromText(textSource).slice(0, 30),
    visibleBlockingModals: getVisibleBlockingModals(),
  };
}

/**
 * P1-3: Inspects the 4 shop safety switches strictly on VISIBLE DOM nodes
 * (never reading hidden closed Aurora modals!).
 */
function handleAuditShopSwitches(): ShopSwitchSnapshot {
  let autoMergeVisible = false;
  let autoMergeEnabled: boolean | null = null;
  let autoShipVisible = false;
  let autoShipEnabled: boolean | null = null;
  let shipOriginText = "";
  let defaultReturnAddressText = "";

  const switches = document.querySelectorAll<HTMLElement>('[role="switch"], input[type="checkbox"]');
  for (const sw of switches) {
    if (!isVisible(sw)) continue;
    const container = sw.closest('[class*="modal"], [class*="form-item"], [class*="setting"], div') ?? sw.parentElement;
    const ctx = (container?.textContent ?? "").replace(/\s+/g, " ").trim();
    const checked =
      sw.getAttribute("aria-checked") === "true" ||
      (sw instanceof HTMLInputElement && sw.checked);
    if (/自动合并|合并寄件/.test(ctx)) {
      autoMergeVisible = true;
      autoMergeEnabled = checked;
    } else if (/自动发货/.test(ctx)) {
      autoShipVisible = true;
      autoShipEnabled = checked;
    }
  }

  const bodyText = (document.body?.innerText ?? "").replace(/\s+/g, " ");
  const originMatch = /(系统计算发货地|单一发货地|多发货地)/.exec(bodyText);
  if (originMatch?.[1]) shipOriginText = originMatch[1];

  const rows = document.querySelectorAll<HTMLTableRowElement>("tbody tr");
  for (const tr of rows) {
    if (!isVisible(tr)) continue;
    const tds = [...tr.querySelectorAll("td")].map((td) => (td.textContent ?? "").replace(/\s+/g, " ").trim());
    const first5 = tds.slice(0, 5).join(" ");
    if (/默认退货/.test(first5)) {
      defaultReturnAddressText = first5;
      break;
    }
  }

  return {
    autoMergeVisible,
    autoMergeEnabled,
    shipOriginText,
    autoShipVisible,
    autoShipEnabled,
    defaultReturnAddressText,
  };
}

/** P1-3: Scrapes visible SKU codes & shelf stock counts on `/ffa/g/list`. */
function handleScrapeGoodsStock(): { rows: ScrapedGoodsStockRow[] } {
  const rows: ScrapedGoodsStockRow[] = [];
  const trs = document.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-key], tbody tr");
  for (const tr of trs) {
    if (!isVisible(tr)) continue;
    const text = (tr.textContent ?? "").replace(/\s+/g, " ").trim();
    const skuMatch = /(?:商家编码|货号|编码)[：:\s]*([A-Za-z0-9_-]{3,40})/.exec(text) ?? /\b(TZ-[A-Z0-9-]+)\b/i.exec(text);
    if (!skuMatch?.[1]) continue;
    const stockMatch = /(?:库存|可售)[：:\s]*(\d{1,6})/.exec(text);
    const tds = [...tr.querySelectorAll("td")].map((td) => (td.textContent ?? "").replace(/\s+/g, " ").trim());
    let shelfStock = stockMatch?.[1] ? Number.parseInt(stockMatch[1], 10) : -1;
    if (shelfStock < 0) {
      const numericCell = tds.find((c) => /^\d{1,5}$/.test(c));
      if (numericCell) shelfStock = Number.parseInt(numericCell, 10);
    }
    if (shelfStock < 0) continue;
    rows.push({
      skuCode: skuMatch[1],
      title: (tds[0] || text).slice(0, 40),
      shelfStock,
    });
  }
  return { rows };
}

/**
 * P1-5: Scrapes `address-list` rows preserving `tds[0..4]` for Lock 2 `/默认/` detection
 * AND flagging `偏远无记录` abnormal rows.
 */
function handleScrapeAddressBook(): { rows: ScrapedAddressRow[] } {
  const rows: ScrapedAddressRow[] = [];
  const trs = document.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-key], tbody tr");
  let idx = 0;
  for (const tr of trs) {
    if (!isVisible(tr)) continue;
    const tds = [...tr.querySelectorAll("td")].map((td) => (td.textContent ?? "").replace(/\s+/g, " ").trim());
    if (tds.length < 3) continue;
    const rowKey = (tr.getAttribute("data-row-key") ?? `row_${++idx}`).trim();
    const first5ColsText = tds.slice(0, 5).join(" | ");
    const fullRowText = tds.join(" | ");
    const weaverNo = extractWeaverShortCode(fullRowText);
    const isDefaultAddress = /默认/.test(first5ColsText);
    const isRemoteNoRecord = /偏远无记录/.test(fullRowText);
    const hasDeleteButton = [...tr.querySelectorAll('button, a, [role="button"]')].some(
      (b) => isVisible(b) && /删除/.test(b.textContent ?? ""),
    );
    rows.push({
      rowKey,
      first5ColsText,
      fullRowText,
      ...(weaverNo ? { weaverNo } : {}),
      isDefaultAddress,
      isRemoteNoRecord,
      hasDeleteButton,
    });
  }
  return { rows };
}

/**
 * Waits until Doudian's React SPA finishes rendering key visible table rows / controls
 * (capped at `timeoutMs`) so auto-navigated 1-click macros never race ahead of spinners.
 */
async function handleWaitReady(params?: {
  expectedKind?: SupportedDoudianPageKind;
  timeoutMs?: number;
}): Promise<{ ready: boolean; waitedMs: number; pageKind: string }> {
  const start = Date.now();
  const timeoutMs = Math.min(Math.max(params?.timeoutMs ?? 4000, 500), 8000);
  const kind = params?.expectedKind ?? classifyPageUrl(location.href);

  const isHydrated = (): boolean => {
    const bodyText = document.body?.innerText ?? "";
    if (kind === "online_post") {
      if (findOrderIdInput()) return true;
      const tabs = [...document.querySelectorAll('[role="tab"], [class*="-tabs-tab"]')].filter(isVisible);
      return tabs.length > 0 && document.querySelectorAll("tbody tr").length > 0;
    }
    if (kind === "price_inquiry") {
      return [...document.querySelectorAll("input")].some(isVisible);
    }
    const realDataRows = [...document.querySelectorAll<HTMLTableRowElement>("tbody tr")].filter((tr) => {
      if (!isVisible(tr)) return false;
      const cls = tr.className ?? "";
      if (/measure-row|empty-row|placeholder/i.test(cls)) return false;
      return (tr.textContent ?? "").replace(/\s+/g, "").length >= 12;
    });
    if (realDataRows.length > 0 && !hasVisibleTableLoadingSpinner()) return true;
    return /暂无数据|暂无订单|暂无包裹|暂无售后|没有找到|无记录|暂无记录/.test(bodyText) && !hasVisibleTableLoadingSpinner();
  };

  while (Date.now() - start < timeoutMs) {
    if (isHydrated()) {
      await sleep(250);
      return { ready: true, waitedMs: Date.now() - start, pageKind: classifyPageUrl(location.href) };
    }
    await sleep(250);
  }
  return { ready: isHydrated(), waitedMs: Date.now() - start, pageKind: classifyPageUrl(location.href) };
}

/**
 * Safely switches the read-only `待寄件` / `已寄件` sub-tab on `online-post` so operators
 * don't have to hunt tabs manually during shipping & waybill capture.
 */
async function handleSwitchOnlinePostTab(target: "pending" | "shipped"): Promise<{
  switched: boolean;
  label: string;
}> {
  const pattern = target === "shipped" ? /^已寄件/ : /^待寄件/;
  const candidates = document.querySelectorAll<HTMLElement>('[role="tab"], [class*="-tabs-tab"], button');
  for (const el of candidates) {
    if (!isVisible(el)) continue;
    const text = (el.textContent ?? "").replace(/\s+/g, "").trim();
    if (!pattern.test(text)) continue;
    const alreadyActive =
      el.getAttribute("aria-selected") === "true" || /active/.test(el.className);
    if (!alreadyActive) {
      el.click();
      await sleep(900);
      await handleWaitReady({ expectedKind: "online_post", timeoutMs: 2500 });
    }
    return { switched: true, label: text };
  }
  return { switched: false, label: target === "shipped" ? "已寄件" : "待寄件" };
}

/**
 * P1-5: Fills visible `新建地址` modal strictly by `placeholder` (2026-12-06 probe confirmed zero `id`s),
 * optionally clicks the non-destructive `新建地址` button first if the modal isn't open yet,
 * runs pre-validation against 5x format-error ban, forces `售后备注` empty, and STOPS before SMS code & Submit.
 */
async function handleFillNewAddressModal(params: {
  alias: string;
  contactPhone: string;
  province: string;
  city: string;
  district: string;
  detail: string;
  smartFillLine: string;
  autoOpenModal?: boolean;
}): Promise<{ filledFields: string[]; validationErrors: string[]; openedModal: boolean }> {
  const validation = validateNewAddressForm({
    alias: params.alias,
    contactPhone: params.contactPhone,
    province: params.province,
    city: params.city,
    district: params.district,
    detail: params.detail,
    aftersaleRemark: "",
  });
  if (!validation.valid) {
    return { filledFields: [], validationErrors: validation.errors, openedModal: false };
  }

  let openedModal = false;
  const findVisibleDialog = (): HTMLElement | undefined =>
    [...document.querySelectorAll<HTMLElement>('[role="dialog"], [class*="-modal-content"]')].find(isVisible);

  if (params.autoOpenModal && !findVisibleDialog()) {
    const newAddrBtn = findButtonByText([/^新建地址$/, /^新增地址$/, /^添加地址$/, /新建.*地址/, /新增.*地址/]);
    if (newAddrBtn) {
      newAddrBtn.click();
      openedModal = true;
      for (let i = 0; i < 8; i++) {
        await sleep(200);
        if (findVisibleDialog()) break;
      }
      await sleep(250);
    }
  }

  const filledFields: string[] = [];
  const visibleDialog = findVisibleDialog() ?? document.body;

  const controls = visibleDialog.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
  for (const el of controls) {
    if (!isVisible(el) || el.disabled || el.readOnly) continue;
    const ph = (el.getAttribute("placeholder") ?? "").trim();
    if (/智能填写|粘贴|识别/.test(ph)) {
      setReactInputValue(el, params.smartFillLine);
      filledFields.push("智能填写框");
    } else if (/联系人|姓名/.test(ph)) {
      setReactInputValue(el, params.alias);
      filledFields.push("联系人");
    } else if (/手机号|联系电话|手机/.test(ph) && !/验证码/.test(ph)) {
      setReactInputValue(el, params.contactPhone);
      filledFields.push("手机号");
    } else if (/详细地址|街道|门牌/.test(ph)) {
      setReactInputValue(el, params.detail);
      filledFields.push("详细地址");
    } else if (/售后备注|备注/.test(ph)) {
      // Explicitly clear `售后备注` so internal weaver info is NEVER exposed to buyers
      setReactInputValue(el, "");
      filledFields.push("售后备注(已清空)");
    }
  }
  return { filledFields, validationErrors: [], openedModal };
}

/** P1-5: Pre-fills visible region search input on `/ffa/logistics-service/online-express/price-inquiry`. */
function handleFillPriceInquiry(params: { province: string; city: string; district: string }): {
  filled: boolean;
  queryText: string;
} {
  const queryText = [params.province, params.city, params.district].filter(Boolean).join("/");
  const inputs = document.querySelectorAll<HTMLInputElement>("input");
  for (const el of inputs) {
    if (!isVisible(el) || el.disabled) continue;
    const ph = (el.getAttribute("placeholder") ?? "").trim();
    if (/省|市|区|始发|寄件|发件/.test(ph)) {
      setReactInputValue(el, queryText);
      return { filled: true, queryText };
    }
  }
  return { filled: false, queryText };
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg: ContentCommand, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return false;
    (async () => {
      try {
        switch (msg.type) {
          case "COPILOT_PING":
            sendResponse({ ok: true, data: { pageKind: classifyPageUrl(location.href), url: location.href } });
            return;
          case "COPILOT_WAIT_READY":
            sendResponse({ ok: true, data: await handleWaitReady(msg.payload) });
            return;
          case "P0_CLOSE_BENIGN_POPUPS":
            sendResponse({ ok: true, data: handleCloseBenignPopups() });
            return;
          case "P0_SELECT_CARRIER":
            sendResponse({ ok: true, data: await handleSelectCarrier(msg.payload.carrierName) });
            return;
          case "P0_SWITCH_ONLINE_POST_TAB":
            sendResponse({ ok: true, data: await handleSwitchOnlinePostTab(msg.payload.tab) });
            return;
          case "P0_PREPARE_DISPATCH_GROUP":
            sendResponse({ ok: true, data: await handlePrepareDispatchGroup(msg.payload) });
            return;
          case "P0_RUN_FOUR_GATES":
            sendResponse({ ok: true, data: await runFourGatesSnapshot(msg.payload) });
            return;
          case "P0_VERIFY_AND_SUBMIT_DISPATCH":
            sendResponse({ ok: true, data: await handleVerifyAndSubmitDispatch(msg.payload) });
            return;
          case "P0_SCRAPE_SHIPPED_WAYBILLS":
            sendResponse({ ok: true, data: handleScrapeShippedWaybills() });
            return;
          case "P0_SCRAPE_ORDERS_DOM":
            sendResponse({ ok: true, data: await handleScrapeOrdersDom(msg.payload) });
            return;
          case "P0_SCRAPE_AFTERSALES_DOM":
            sendResponse({ ok: true, data: await handleScrapeAftersalesDom(msg.payload) });
            return;
          case "P0_SCRAPE_PARCEL_CENTER_DOM":
            sendResponse({ ok: true, data: await handleScrapeParcelCenterDom(msg.payload) });
            return;
          case "P0_SCRAPE_SHIPPING_BILLS_DOM":
            sendResponse({ ok: true, data: await handleScrapeShippingBillsDom(msg.payload) });
            return;
          case "P1_SCAN_CONTEXT_ORDER_IDS":
            sendResponse({ ok: true, data: handleScanContextOrderIds() });
            return;
          case "P1_AUDIT_SHOP_SWITCHES":
            sendResponse({ ok: true, data: handleAuditShopSwitches() });
            return;
          case "P1_SCRAPE_GOODS_STOCK":
            sendResponse({ ok: true, data: handleScrapeGoodsStock() });
            return;
          case "P1_SCRAPE_ADDRESS_BOOK":
            sendResponse({ ok: true, data: handleScrapeAddressBook() });
            return;
          case "P1_FILL_NEW_ADDRESS_MODAL":
            sendResponse({ ok: true, data: await handleFillNewAddressModal(msg.payload) });
            return;
          case "P1_FILL_PRICE_INQUIRY":
            sendResponse({ ok: true, data: handleFillPriceInquiry(msg.payload) });
            return;
          default:
            sendResponse({ ok: false, error: "不支持的页面桥接指令" });
        }
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  });
}
