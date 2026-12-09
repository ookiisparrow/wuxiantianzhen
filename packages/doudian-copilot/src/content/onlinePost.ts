import { validateDoubleSnapshotEqual } from "../core/autonomy.ts";
import {
  classifyPageUrl, detectOrderRowRiskFlags, evaluateFourDispatchGates, extractCarrierCutoffFromCardText,
  extractCourierMetaFromShippedRowText, extractDoudianOrderTags, extractMaskedBuyerNameFromOrderRowText,
  extractOrderIdsFromText, extractAllSkuCodesFromOrderRowText,
  isCancelledShippedWaybillText, matchesWeaverAddressOption, normalizeCarrierCode, normalizeProvinceName, parseCstDateTimeMs,
  parsePromisedShipDeadlineMs, parseYuanTextToFen, selectBestAllowedCarrierFromCards,
  type DrawerCarrierCardInfo,
} from "../core/extractors.ts";
import type {
  DispatchGatePayload, FourGateAssertionReport, PageCompletenessSignals,
  ScrapedOrderDomRow, ScrapedShippedRow,
} from "../core/types.ts";
import {
  EMPTY_STATE_RE, collectAcrossPages, domSleep, extractCleanTrackingNo, findClickableButtonByText,
  findOpenOnlinePostDrawer, findOrderIdInput, getVisibleBlockingModals, handleCloseBenignPopups,
  handleWaitReady, hasVisibleTableLoadingSpinner, isDoudianLoginRedirect, isVisible, normText,
  parseCountNumber, pollUntil, readListTotalCountText, readPageCompletenessSignals, rowCells,
  setReactInputValue, tableColumnFinder, visibleRows, walkVirtualList, walkWindowVirtualTable,
} from "./domPrimitives.ts";

const ROW_REFUND_RISK_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|订单已关闭|已关闭|已取消/;
const SUCCESS_TOAST_RE = /寄件成功|下单成功|发货成功|预约成功/;
const CARRIER_NAME_RE =
  /(中通快递|韵达快递|圆通快递|申通快递|极兔速递|京东物流|顺丰速运|邮政快递|中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)/;

let lastSenderScanState: {
  weaverNo: string;
  duplicateAddressDetected: boolean;
  verifiedUniqueAddressCount: number;
  matchedAddressOptions: string[];
} | null = null;

export function findSenderAddressSelector(scope: ParentNode = document): HTMLElement | null {
  const drawer = scope === document ? findOpenOnlinePostDrawer() : null;
  const root: ParentNode = drawer ?? scope;
  const auroraInput = drawer?.querySelector<HTMLInputElement>("input.aurora-select-input");
  if (auroraInput && isVisible(auroraInput)) {
    const holder = auroraInput.closest<HTMLElement>('.aurora-select, [class*="-select-selector"], [class*="-select-view"], [class*="form-item"]') ?? auroraInput.parentElement;
    if (holder && isVisible(holder)) return holder;
  }
  for (const sel of root.querySelectorAll<HTMLElement>('.aurora-select, [class*="-select-selector"], [role="combobox"]')) {
    if (!isVisible(sel)) continue;
    const holder =
      sel.parentElement?.closest('.aurora-form-item, [class*="form-item-control"], [class*="label-wrapper"], [class*="sender"], [class*="address"]') ??
      sel.parentElement;
    const ctx = `${holder?.textContent ?? ""} ${sel.textContent ?? ""} ${sel.querySelector("input")?.getAttribute("placeholder") ?? ""}`;
    if (!/商品名称|商家编码|订单备注|物流服务/.test(ctx) && /寄件地址|发货地址|发件人|上次使用|联系人\/联系电话\/详细地址|ZJ\d{5}|WV-/.test(ctx)) {
      return sel;
    }
  }
  return null;
}

export const getVisibleSelectOptions = (): HTMLElement[] => {
  const realSelectItems = [...document.querySelectorAll<HTMLElement>('[class*="-select-item-option"]')].filter((n) => {
    const cls = typeof n.className === "string" ? n.className : "";
    if (/-select-item-option-(?:content|state)\b/.test(cls)) return false;
    if (!isVisible(n)) return false;
    const rect = n.getBoundingClientRect();
    return rect.height >= 16 && rect.width >= 60;
  });
  if (realSelectItems.length > 0) return realSelectItems;
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')].filter((n) => {
    if (!isVisible(n) || n.parentElement?.closest('[role="option"], [class*="-select-item-option"]')) return false;
    const rect = n.getBoundingClientRect();
    const txt = normText(n, true);
    // Ignore rc-select's invisible/screen-reader-only numeric ID mirror nodes (e.g. `111263875`)
    if (rect.height < 16 || rect.width < 60 || /^\d{6,14}$/.test(txt)) return false;
    return true;
  });
};

const SENDER_ADDR_PHONE_RE = /1[3-9]\d{9}|1[3-9]\d\*{4}\d{4}/g;
const SENDER_ADDR_ROW_RE = /(?:1[3-9]\d{9}|1[3-9]\d\*{4}\d{4}|(?:省|市|区|县|街道|镇|路|号))/;

/**
 * Finds Doudian `发起寄件 -> 发货地址` custom popover portal containing the search box
 * (`请输入联系人/联系电话/详细地址`) and `+ 新建地址` footer.
 */
export function findOpenSenderAddressPopover(): HTMLElement | null {
  const drawer = findOpenOnlinePostDrawer();
  const searchInp = [...document.querySelectorAll<HTMLInputElement>("input")].find(
    (el) =>
      isVisible(el) &&
      !el.disabled &&
      /联系人\/联系电话\/详细地址|请输入联系人/.test((el.getAttribute("placeholder") ?? "").trim()) &&
      !el.closest("table, tbody"),
  );
  if (searchInp) {
    let cur: HTMLElement | null = searchInp.parentElement;
    while (cur && cur !== document.body && cur !== drawer) {
      const txt = normText(cur);
      const rect = cur.getBoundingClientRect();
      const looksLikePopover =
        rect.height >= 80 &&
        rect.height <= 760 &&
        rect.width >= 260 &&
        (txt.includes("新建地址") || (txt.match(SENDER_ADDR_PHONE_RE)?.length ?? 0) >= 1);
      if (looksLikePopover) return cur;
      cur = cur.parentElement;
    }
  }
  const popovers = [...document.querySelectorAll<HTMLElement>('[class*="popover"], [class*="popup"], [class*="dropdown"], [class*="overlay"]')].filter((el) => {
    if (!isVisible(el) || el === drawer || el.contains(drawer)) return false;
    const txt = normText(el);
    return txt.includes("新建地址") && (txt.match(SENDER_ADDR_PHONE_RE)?.length ?? 0) >= 1;
  });
  return popovers.sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height)[0] ?? null;
}

/** Returns visible clickable option elements for Doudian's `发货地址` dropdown (standard select OR custom popover). */
export function getVisibleSenderAddressOptions(): HTMLElement[] {
  const standard = getVisibleSelectOptions().filter((o) => {
    const txt = normText(o);
    return txt.length >= 8 && SENDER_ADDR_ROW_RE.test(txt);
  });
  if (standard.length > 0) return standard;
  const popover = findOpenSenderAddressPopover();
  if (!popover) return [];

  const candidates = [...popover.querySelectorAll<HTMLElement>("li, div")].filter((el) => {
    if (!isVisible(el)) return false;
    if (el.querySelector("input, textarea")) return false;
    const txt = normText(el);
    if (txt.length < 10 || txt.length > 260) return false;
    if (/^\+?\s*新建地址$/.test(txt) || txt.includes("新建地址")) return false;
    if (!SENDER_ADDR_ROW_RE.test(txt)) return false;
    const phoneCount = txt.match(SENDER_ADDR_PHONE_RE)?.length ?? 0;
    if (phoneCount > 1) return false;
    const rect = el.getBoundingClientRect();
    return rect.height >= 20 && rect.height <= 120 && rect.width >= 200;
  });

  // Keep the outermost single-address row (exclude inner text spans/divs nested inside an option row)
  const candSet = new Set(candidates);
  return candidates.filter((el) => {
    let p = el.parentElement;
    while (p && p !== popover) {
      if (candSet.has(p)) return false;
      p = p.parentElement;
    }
    return true;
  });
}

function findSenderAddressScrollHolder(popover: HTMLElement | null): HTMLElement | null {
  const visibleRc = [...document.querySelectorAll<HTMLElement>(".rc-virtual-list-holder")].find(
    (el) => isVisible(el) && el.getBoundingClientRect().height >= 80 && SENDER_ADDR_ROW_RE.test(normText(el)),
  );
  if (visibleRc) return visibleRc;
  if (!popover) return null;
  const scrollers = [...popover.querySelectorAll<HTMLElement>("div, ul")].filter(
    (el) => isVisible(el) && el.scrollHeight > el.clientHeight + 8 && el.clientHeight >= 80,
  );
  return scrollers.sort((a, b) => b.clientHeight - a.clientHeight)[0] ?? null;
}

export function readSelectedOrderIdsFromOnlinePost(): string[] {
  const drawer = findOpenOnlinePostDrawer();
  if (drawer) {
    const ids = extractOrderIdsFromText((drawer.textContent ?? "").replace(/商品单ID[:：\s]*\d+/g, "").replace(/\d+天(?:极速退|无理由)/g, ""));
    if (ids.length > 0) return ids;
  }
  const checked = visibleRows()
    .filter((tr) => tr.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked || tr.getAttribute("aria-selected") === "true" || /selected/i.test(tr.className))
    .flatMap((tr) => extractOrderIdsFromText(tr.textContent ?? ""));
  return [...new Set(checked)];
}

export function readSelectedCarrierAndFreight(): {
  carrierText: string;
  freightFen: number | null;
  perPackageFreightFen: number[];
} {
  const drawer = findOpenOnlinePostDrawer();
  const scope: ParentNode = drawer ?? document;
  const pickCarrier = (sel: string, maxLen: number): string => {
    for (const el of scope.querySelectorAll<HTMLElement>(sel)) {
      if (!isVisible(el)) continue;
      const txt = normText(el);
      if (!txt || txt.length > maxLen) continue;
      const hit = CARRIER_NAME_RE.exec(txt)?.[1];
      if (hit) return hit;
    }
    return "";
  };
  const carrierText =
    pickCarrier('[class*="expressCardActive" i]', 400) ||
    pickCarrier('[class*="checked" i], [class*="selected" i], [class*="active" i], [aria-checked="true"]', 120);

  const readFreight = (root: ParentNode, re: RegExp): number | null => {
    for (const el of root.querySelectorAll<HTMLElement>("span, div, strong, p")) {
      if (!isVisible(el) || el.children.length > 5) continue;
      const txt = normText(el);
      if (txt.length > 140) continue;
      const m = re.exec(txt);
      const fen = m?.[1] ? parseYuanTextToFen(m[1]) : null;
      if (fen !== null) return fen;
    }
    return null;
  };
  const primaryRe = /(?:预估总报价|物流费共计|运费合计)[^¥￥\d]{0,12}[¥￥]?\s*(\d+(?:\.\d{1,2})?)\s*元?/;
  const secondaryRe = /(?:物流费|预估运费|预计运费|实付运费)[^¥￥\d]{0,12}[¥￥]?\s*(\d+(?:\.\d{1,2})?)\s*元?/;
  const footer = drawer?.querySelector<HTMLElement>('[class*="drawer-footer"], footer') ?? null;
  const freightFen =
    (footer && readFreight(footer, primaryRe)) ??
    readFreight(scope, primaryRe) ??
    (footer && readFreight(footer, secondaryRe)) ??
    readFreight(scope, secondaryRe);

  const perPackageFreightFen: number[] = [];
  if (drawer) {
    for (const tr of visibleRows(drawer, "tbody tr")) {
      const txt = normText(tr);
      if (!extractOrderIdsFromText(txt).length) continue;
      const m = /物流费[：:\s]*[¥￥]?\s*(\d+(?:\.\d{1,2})?)/.exec(txt);
      const rowFen = m?.[1] ? parseYuanTextToFen(m[1]) : null;
      if (rowFen !== null) perPackageFreightFen.push(rowFen);
    }
  }
  return { carrierText, freightFen, perPackageFreightFen };
}

async function ensureNoAftersaleFilterOnOnlinePost(): Promise<boolean> {
  const label = [...document.querySelectorAll<HTMLElement>("label, span, div")].find(
    (e) => isVisible(e) && e.children.length === 0 && normText(e, true) === "售后状态",
  );
  const holder = label?.closest('[class*="form-item"], [class*="col"], div')?.parentElement;
  const sel = holder?.querySelector<HTMLElement>('.aurora-select, [class*="-select-selector"], [role="combobox"]');
  if (!sel || !isVisible(sel)) return false;
  if (normText(sel).includes("无售后或售后关闭")) return true;
  sel.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  sel.click();
  await domSleep(350);
  const opt = getVisibleSelectOptions().find((o) => /^无售后或售后关闭$/.test(normText(o, true)));
  if (!opt) {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return false;
  }
  opt.click();
  await domSleep(250);
  return true;
}

export function readRowRefundedOrderIdsFromOnlinePost(): string[] {
  const flagged = new Set<string>();
  for (const tr of visibleRows(findOpenOnlinePostDrawer() ?? document)) {
    const text = normText(tr);
    if (ROW_REFUND_RISK_RE.test(text)) extractOrderIdsFromText(text).forEach((id) => flagged.add(id));
  }
  return [...flagged];
}

export async function handleSelectCarrier(carrierName: string): Promise<{ selected: boolean; matchedText: string }> {
  const targetCode = normalizeCarrierCode(carrierName);
  const cleanName = carrierName.trim();
  if (!cleanName) return { selected: false, matchedText: "" };
  const sel = '[class*="expressCard__"], [role="radio"], [role="option"], label, button, [class*="carrier"], [class*="company"], [class*="express"]';
  for (const el of (findOpenOnlinePostDrawer() ?? document).querySelectorAll<HTMLElement>(sel)) {
    if (!isVisible(el)) continue;
    const txt = normText(el);
    if (txt && txt.length <= 90 && (txt.includes(cleanName) || (Boolean(targetCode) && normalizeCarrierCode(txt) === targetCode))) {
      el.click();
      await domSleep(700);
      return { selected: true, matchedText: txt.slice(0, 40) };
    }
  }
  return { selected: false, matchedText: "" };
}

export function readDrawerCarrierCards(): DrawerCarrierCardInfo[] {
  const drawer = findOpenOnlinePostDrawer();
  if (!drawer) return [];
  const cards: DrawerCarrierCardInfo[] = [];
  const seen = new Set<string>();
  const sel = '[class*="expressCard__"], [role="radio"], [class*="carrier"], [class*="express"]';
  for (const el of drawer.querySelectorAll<HTMLElement>(sel)) {
    if (!isVisible(el)) continue;
    const txt = normText(el);
    if (!txt || txt.length > 140) continue;
    const nameMatch = CARRIER_NAME_RE.exec(txt)?.[1];
    const code = normalizeCarrierCode(nameMatch);
    if (!nameMatch || !code || seen.has(code)) continue;
    const priceMatch = /[¥￥]\s*(\d+(?:\.\d{1,2})?)/.exec(txt)?.[1];
    const priceFen = priceMatch ? parseYuanTextToFen(priceMatch) : null;
    const cutoff = extractCarrierCutoffFromCardText(txt);
    seen.add(code);
    cards.push({ carrierName: nameMatch, carrierCode: code, priceFen, ...(cutoff ? { cutoff } : {}) });
  }
  return cards;
}

export async function runFourGatesSnapshot(params: DispatchGatePayload): Promise<FourGateAssertionReport> {
  const cleanNo = params.weaverNo.trim().toUpperCase();
  const cached = lastSenderScanState?.weaverNo === cleanNo ? lastSenderScanState : null;
  const visibleNow = getVisibleSenderAddressOptions().map((o) => normText(o));
  const { carrierText, freightFen, perPackageFreightFen } = readSelectedCarrierAndFreight();
  return evaluateFourDispatchGates({
    targetOrderIds: params.targetOrderIds,
    selectedOrderIds: readSelectedOrderIdsFromOnlinePost(),
    weaverNo: params.weaverNo,
    matchedAddressOptions:
      params.matchedAddressOptions ??
      (cached && cached.matchedAddressOptions.length > 0 ? cached.matchedAddressOptions : visibleNow),
    selectedAddressText: normText(findSenderAddressSelector()),
    duplicateAddressDetected: Boolean(params.duplicateAddressDetected || cached?.duplicateAddressDetected),
    verifiedUniqueCount: params.verifiedUniqueAddressCount ?? cached?.verifiedUniqueAddressCount,
    selectedCarrierText: carrierText,
    primaryCarrier: params.primaryCarrier,
    fallbackCarrier: params.fallbackCarrier,
    blockedCarriers: params.blockedCarriers,
    excludedCarriers: params.excludedCarriers,
    preferJdUrgentRelay: params.preferJdUrgentRelay,
    estimatedFreightFen: freightFen,
    perPackageFreightFen: perPackageFreightFen.length > 0 ? perPackageFreightFen : undefined,
    maxFreightFen: params.maxFreightFen,
    blockingAlerts: getVisibleBlockingModals(),
    knownRefundedOrderIds: params.knownRefundedOrderIds,
    rowRefundedOrderIds: readRowRefundedOrderIdsFromOnlinePost(),
  });
}

function clearUnwantedTableSelections(targetSet: Set<string>, clearAll = false): void {
  for (const tr of visibleRows()) {
    const cb = tr.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (cb?.checked && !cb.disabled && (clearAll || !extractOrderIdsFromText(tr.textContent ?? "").some((id) => targetSet.has(id)))) cb.click();
  }
}

export async function handlePrepareDispatchGroup(
  params: DispatchGatePayload & { commaOrderIds: string; doudianAddressAlias: string },
): Promise<{
  report: FourGateAssertionReport;
  steps: string[];
  duplicateAddressDetected: boolean;
  verifiedUniqueAddressCount: number;
  matchedAddressOptions: string[];
  foundOrderIds: string[];
  missingOrderIds: string[];
  riskFlaggedOrders: Array<{ orderId: string; reasons: string[] }>;
  rowRefundedOrderIds: string[];
}> {
  if (isDoudianLoginRedirect()) throw new Error("AUTH_EXPIRED: 检测到抖店登录已失效，请重新登录抖店后台");
  const steps: string[] = [];
  const cleanNo = params.weaverNo.trim().toUpperCase();
  lastSenderScanState = { weaverNo: cleanNo, duplicateAddressDetected: false, verifiedUniqueAddressCount: 0, matchedAddressOptions: [] };

  const prevDrawer = findOpenOnlinePostDrawer();
  const cancelBtn = prevDrawer ? findClickableButtonByText([/^取消$/, /^关闭$/], prevDrawer) : null;
  if (cancelBtn) { cancelBtn.click(); await domSleep(350); }
  const closed = handleCloseBenignPopups();
  if (closed.closedCount > 0) steps.push(`已自动关闭 ${closed.closedCount} 个普通公告弹窗`);

  const targetSet = new Set(params.targetOrderIds.map((s) => s.trim()).filter(Boolean));
  clearUnwantedTableSelections(targetSet, true);

  if (!(await ensureNoAftersaleFilterOnOnlinePost())) {
    throw new Error("AFTER_SALE_FILTER_FAILED: 未能确认「无售后或售后关闭」筛选已生效，Fail-Closed 中止勾单");
  }
  steps.push("已套用抖店原生「无售后或售后关闭」筛选");

  const orderInput = findOrderIdInput();
  if (orderInput) {
    const prevTotal = readListTotalCountText();
    setReactInputValue(orderInput, params.commaOrderIds);
    steps.push(`已填入 ${targetSet.size} 笔逗号订单号串`);
    const searchBtn = findClickableButtonByText([/^查询$/, /^搜索$/, /^筛选$/]);
    if (searchBtn) {
      searchBtn.click();
      steps.push("已触发列表查询");
      const searchStart = Date.now();
      await pollUntil(() => {
        if (hasVisibleTableLoadingSpinner()) return false;
        const curTotal = readListTotalCountText();
        const curNum = parseCountNumber(curTotal);
        const visibleIds = new Set(visibleRows().flatMap((tr) => extractOrderIdsFromText(tr.textContent ?? "")));
        if (targetSet.size > 0 && [...targetSet].every((id) => visibleIds.has(id))) return true;
        if (curTotal && curTotal !== prevTotal && Date.now() - searchStart >= 450) return true;
        if (curNum === 0 && Date.now() - searchStart >= 700) return true;
        return Date.now() - searchStart >= 2800 && !hasVisibleTableLoadingSpinner();
      }, 5500, 250, true);
      await domSleep(250);
    }
  } else {
    steps.push("未找到 #order_id 输入框（请确认位于「在线寄件 → 待寄件」页）");
  }

  const col = tableColumnFinder();
  const colNote = col(["留言/备注", "买家留言", "备注"]);
  const colStatus = col(["订单/售后状态", "售后状态", "订单状态"]);
  const knownRefundSet = new Set(params.knownRefundedOrderIds ?? []);
  const foundSet = new Set<string>();
  const rowRefundedSet = new Set<string>();
  const riskMap = new Map<string, string[]>();
  const checkedSet = new Set<string>();

  await walkWindowVirtualTable(() => {
    for (const tr of visibleRows()) {
      const rowText = normText(tr);
      const rk = (tr.getAttribute("data-row-key") ?? "").trim();
      const ids = /^\d{18,22}$/.test(rk) ? [rk] : extractOrderIdsFromText(rowText);
      const matchedIds = ids.filter((id) => targetSet.has(id));
      const cb = tr.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (matchedIds.length === 0) {
        if (cb?.checked && !cb.disabled) cb.click();
        continue;
      }
      const tds = rowCells(tr);
      const statusText = colStatus >= 0 ? (tds[colStatus] ?? "") : "";
      const noteText = colNote >= 0 ? (tds[colNote] ?? "") : "";
      const hasRefund =
        ROW_REFUND_RISK_RE.test(statusText) ||
        ROW_REFUND_RISK_RE.test(rowText) ||
        matchedIds.some((id) => knownRefundSet.has(id));
      const riskFlags = detectOrderRowRiskFlags(rowText, noteText);
      for (const id of matchedIds) {
        foundSet.add(id);
        if (hasRefund) rowRefundedSet.add(id);
        else if (riskFlags.length > 0) riskMap.set(id, riskFlags);
      }
      if (hasRefund || riskFlags.length > 0) {
        if (cb?.checked && !cb.disabled) cb.click();
      } else if (cb && !cb.disabled) {
        if (!cb.checked) cb.click();
        for (const id of matchedIds) checkedSet.add(id);
      }
    }
    return foundSet.size >= targetSet.size && checkedSet.size + rowRefundedSet.size + riskMap.size >= targetSet.size;
  });

  const foundOrderIds = [...foundSet];
  const missingOrderIds = [...targetSet].filter((id) => !foundSet.has(id));
  const rowRefundedOrderIds = [...rowRefundedSet];
  const riskFlaggedOrders = [...riskMap.entries()].map(([orderId, reasons]) => ({ orderId, reasons }));

  if (checkedSet.size > 0) steps.push(`已勾选 ${checkedSet.size} 行目标订单`);
  if (missingOrderIds.length > 0) steps.push(`⚠️ 待寄件列表未找到 ${missingOrderIds.length} 笔订单：${missingOrderIds.join("、")}`);
  if (rowRefundedOrderIds.length > 0) steps.push(`⛔ 检测到 ${rowRefundedOrderIds.length} 笔含退款/售后标记，已拒绝勾选！`);
  if (riskFlaggedOrders.length > 0) steps.push(`⚠️ 检测到 ${riskFlaggedOrders.length} 笔含买家留言或改址/风控标签，已拦下转人工确认`);

  if (missingOrderIds.length > 0 || riskFlaggedOrders.length > 0 || rowRefundedOrderIds.length > 0) {
    const report = await runFourGatesSnapshot({
      ...params,
      knownRefundedOrderIds: [...new Set([...(params.knownRefundedOrderIds ?? []), ...rowRefundedOrderIds])],
      matchedAddressOptions: [],
      duplicateAddressDetected: false,
      verifiedUniqueAddressCount: 0,
    });
    return {
      report, steps, duplicateAddressDetected: false, verifiedUniqueAddressCount: 0, matchedAddressOptions: [],
      foundOrderIds, missingOrderIds, riskFlaggedOrders, rowRefundedOrderIds,
    };
  }

  let drawer = findOpenOnlinePostDrawer();
  if (!drawer && checkedSet.size > 0) {
    const openBtn = findClickableButtonByText([/^发起寄件$/]);
    if (openBtn) {
      openBtn.click();
      steps.push("已打开「发起寄件」核对抽屉（仅预览填单，不触发下单）");
      drawer = await pollUntil(() => findOpenOnlinePostDrawer(), 5000, 350, true);
    }
  }

  let matchedOptionsText: string[] = [];
  let duplicateAddressDetected = false;
  let verifiedUniqueAddressCount = 0;
  let addrSelector = findSenderAddressSelector(drawer ?? document);
  if (!addrSelector && drawer) {
    addrSelector = await pollUntil(() => findSenderAddressSelector(drawer!), 3000, 200);
  }
  if (addrSelector && cleanNo) {
    // Wait briefly for drawer slide-in & initial address XHR hydration before opening dropdown
    await pollUntil(() => normText(addrSelector!).length >= 6, 2000, 150);
    const clickTarget = addrSelector.querySelector<HTMLElement>('[class*="-select-selector"]') ?? addrSelector;
    clickTarget.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    clickTarget.click();
    let openedOpts = await pollUntil(() => {
      const list = getVisibleSenderAddressOptions();
      return list.length > 0 ? list : null;
    }, 2400, 200, true);
    if (!openedOpts) {
      // Retry click directly on outer .aurora-select in case drawer animation absorbed the first click
      addrSelector.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      addrSelector.click();
      openedOpts = await pollUntil(() => {
        const list = getVisibleSenderAddressOptions();
        return list.length > 0 ? list : null;
      }, 2400, 200, true);
    }

    let popover = findOpenSenderAddressPopover();
    let searchInput =
      popover?.querySelector<HTMLInputElement>("input") ??
      addrSelector.querySelector<HTMLInputElement>("input:not([readonly])") ??
      (drawer ?? document).querySelector<HTMLInputElement>("input.aurora-select-input:not([readonly])");

    const scanPopoverOptions = async (): Promise<{ uniqueMatches: Map<string, number>; holder: HTMLElement | null; initialOptionCount: number }> => {
      const holder = findSenderAddressScrollHolder(findOpenSenderAddressPopover());
      const uniqueMatches = new Map<string, number>();
      let initialOptionCount = 0;
      await walkVirtualList(holder, (scrollTop) => {
        const opts = getVisibleSenderAddressOptions();
        if (initialOptionCount === 0) initialOptionCount = opts.length;
        for (const o of opts) {
          const txt = normText(o);
          if (matchesWeaverAddressOption(txt, cleanNo) && !uniqueMatches.has(txt)) uniqueMatches.set(txt, scrollTop);
        }
      });
      return { uniqueMatches, holder, initialOptionCount };
    };

    let scanRes = await scanPopoverOptions();
    if (scanRes.uniqueMatches.size === 0 && searchInput && !searchInput.readOnly) {
      setReactInputValue(searchInput, params.weaverNo);
      steps.push(`已在寄件地址框检索短码 ${params.weaverNo}`);
      const popSearchBtn =
        popover?.querySelector<HTMLElement>('button, [role="button"], [class*="search"]') ?? null;
      if (popSearchBtn && isVisible(popSearchBtn) && !/新建地址/.test(normText(popSearchBtn))) {
        popSearchBtn.click();
      } else {
        searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      }
      await domSleep(550);
      scanRes = await scanPopoverOptions();
    }

    const { uniqueMatches, holder, initialOptionCount } = scanRes;
    matchedOptionsText = [...uniqueMatches.keys()];
    verifiedUniqueAddressCount = matchedOptionsText.length;
    duplicateAddressDetected = verifiedUniqueAddressCount > 1;
    const closeDropdown = () => {
      (searchInput ?? addrSelector).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      (searchInput ?? addrSelector).blur();
      if (findOpenSenderAddressPopover()) addrSelector.click();
    };

    if (verifiedUniqueAddressCount === 1) {
      const targetText = matchedOptionsText[0]!;
      const queryLive = () => getVisibleSenderAddressOptions().find((o) => o.isConnected && isVisible(o) && normText(o) === targetText);
      if (holder && holder.scrollHeight > holder.clientHeight + 4) {
        holder.scrollTop = uniqueMatches.get(targetText) ?? 0;
        holder.dispatchEvent(new Event("scroll", { bubbles: true }));
        await domSleep(180);
      }
      let liveTarget = queryLive();
      if (!liveTarget) await walkVirtualList(holder, () => Boolean((liveTarget = queryLive())), 160);
      if (liveTarget && liveTarget.isConnected && isVisible(liveTarget)) {
        liveTarget.scrollIntoView({ block: "nearest" });
        liveTarget.click();
        await domSleep(300);
        if (getVisibleSenderAddressOptions().length > 0 || findOpenSenderAddressPopover()) {
          closeDropdown();
          await domSleep(200);
        }
        const committed = await pollUntil(() => matchesWeaverAddressOption(normText(findSenderAddressSelector(drawer ?? document)), cleanNo), 1500, 200);
        steps.push(committed ? `唯一命中并已选中确认地址：${targetText.slice(0, 42)}` : `⚠️ 已点击唯一选项但地址框未更新为 ${cleanNo}（待 Gate 2 拦截）`);
        await domSleep(400);
        await pollUntil(() => { const p = readSelectedCarrierAndFreight(); return Boolean(p.carrierText && p.freightFen !== null && p.freightFen > 0); }, 4000, 300);
      } else {
        steps.push(`⚠️ 虚拟列表未能重新定位到活 DOM 选项 ${cleanNo}，已拒绝盲点`);
      }
    } else if (duplicateAddressDetected) {
      closeDropdown();
      steps.push(`⛔ 短码 ${cleanNo} 命中 ${verifiedUniqueAddressCount} 条重复地址，已中止自动选址！`);
    } else {
      closeDropdown();
      steps.push(`未在当前地址下拉（共 ${initialOptionCount} 条）中看到严格匹配 ${params.weaverNo} 的唯一选项`);
    }
  } else {
    steps.push("未定位到发件地址下拉框（请先点进「发起寄件」表单区或切至待寄件）");
  }

  lastSenderScanState = { weaverNo: cleanNo, duplicateAddressDetected, verifiedUniqueAddressCount, matchedAddressOptions: matchedOptionsText };

  await pollUntil(() => { const p = readSelectedCarrierAndFreight(); return Boolean(p.carrierText && p.freightFen !== null); }, 3000, 300);
  const preCarrier = readSelectedCarrierAndFreight();
  const drawerCards = readDrawerCarrierCards();
  const bestCard = selectBestAllowedCarrierFromCards(drawerCards, {
    primaryCarrier: params.primaryCarrier,
    fallbackCarrier: params.fallbackCarrier,
    blockedCarriers: params.blockedCarriers,
    excludedCarriers: params.excludedCarriers,
    preferJdUrgentRelay: params.preferJdUrgentRelay,
  });
  const currentCode = normalizeCarrierCode(preCarrier.carrierText);
  if (bestCard && currentCode !== bestCard.carrierCode) {
    const sel = await handleSelectCarrier(bestCard.carrierName);
    if (sel.selected) {
      const cutoffMsg = bestCard.cutoff ? `（当日截单 ${bestCard.cutoff.hour}:${String(bestCard.cutoff.minute).padStart(2, "0")}）` : "";
      steps.push(`已智能点选最优允许快递商：${sel.matchedText}${cutoffMsg}`);
    }
  } else if (!bestCard) {
    const allowedCodes = [params.primaryCarrier, params.fallbackCarrier].map(normalizeCarrierCode).filter((c): c is string => Boolean(c));
    if ((!currentCode || !allowedCodes.includes(currentCode)) && params.primaryCarrier) {
      const sel = await handleSelectCarrier(params.primaryCarrier);
      if (sel.selected) steps.push(`已自动点选主快递商：${sel.matchedText}`);
    }
  } else if (preCarrier.carrierText) {
    steps.push(`当前已选快递商：${preCarrier.carrierText}`);
  }

  const report = await runFourGatesSnapshot({ ...params, matchedAddressOptions: matchedOptionsText, duplicateAddressDetected, verifiedUniqueAddressCount });
  return {
    report, steps, duplicateAddressDetected, verifiedUniqueAddressCount, matchedAddressOptions: matchedOptionsText,
    foundOrderIds, missingOrderIds, riskFlaggedOrders, rowRefundedOrderIds,
  };
}

function hasVisibleSubmitSuccessToast(): boolean {
  return [...document.querySelectorAll<HTMLElement>('[class*="-message-success"], [class*="-notification"], [role="status"]')].some(
    (el) => isVisible(el) && SUCCESS_TOAST_RE.test(el.textContent ?? ""),
  );
}

export async function handleVerifyAndSubmitDispatch(
  params: DispatchGatePayload & { armedByMode: "confirm_countdown" | "full_auto" },
): Promise<{ submitted: boolean; ambiguous?: boolean; reason: string; report: FourGateAssertionReport }> {
  if (params.armedByMode !== "confirm_countdown" && params.armedByMode !== "full_auto") throw new Error("未授权自动提交模式");
  const snap1 = await runFourGatesSnapshot(params);
  if (!snap1.allGreen) return { submitted: false, reason: "第一次 5 锁复核未全绿，已阻止提交", report: snap1 };
  await domSleep(500);
  const snap2 = await runFourGatesSnapshot(params);
  const doubleCheck = validateDoubleSnapshotEqual(snap1, snap2);
  if (!doubleCheck.valid) return { submitted: false, reason: doubleCheck.reason, report: snap2 };

  const drawerScope = findOpenOnlinePostDrawer();
  const submitBtn = drawerScope
    ? findClickableButtonByText([/^寄件并发货(?:[（(]\d+[）)])?$/, /^确认寄件并发货(?:[（(]\d+[）)])?$/, /^立即下单(?:[（(]\d+[）)])?$/], drawerScope)
    : null;
  if (!submitBtn) return { submitted: false, reason: "未找到可点击的抽屉最终下单按钮「寄件并发货」（按钮可能已禁用或抽屉未打开）", report: snap2 };

  const targetIds = params.targetOrderIds.map((s) => s.trim()).filter(Boolean);
  submitBtn.click();
  let drawerClosedAt: number | null = null;
  const outcome = await pollUntil<{ submitted: boolean; ambiguous?: boolean; reason: string }>(() => {
    const postAlerts = getVisibleBlockingModals();
    if (postAlerts.length > 0) {
      return { submitted: false, ambiguous: true, reason: `点击下单后抖店返回异常提示（结果未确认，请人工核验是否已生成运单防重发）：${postAlerts[0]}` };
    }
    if (hasVisibleSubmitSuccessToast()) {
      return { submitted: true, reason: "双快照 5 重数学锁全绿，已观察到抖店下单成功提示" };
    }
    if (!findOpenOnlinePostDrawer()) {
      drawerClosedAt ??= Date.now();
      if (isDoudianLoginRedirect() || classifyPageUrl(location.href) !== "online_post") {
        return { submitted: false, ambiguous: true, reason: "点击下单后页面发生跳转或登录失效，提交结果待人工核验防重发" };
      }
      if (Date.now() - drawerClosedAt < 600 || hasVisibleTableLoadingSpinner()) return null;
      const remainingIds = new Set(visibleRows().flatMap((tr) => extractOrderIdsFromText(tr.textContent ?? "")));
      if (targetIds.length > 0 && targetIds.every((id) => !remainingIds.has(id))) {
        return { submitted: true, reason: "双快照 5 重数学锁全绿，抽屉已关闭且目标单已移出待寄件列表" };
      }
      return null;
    }
    return null;
  }, 5500, 250, true);
  if (outcome) return { ...outcome, report: snap2 };
  const timeoutReason = drawerClosedAt !== null
    ? "抽屉已关闭但 5.5 秒内未观察到成功提示且目标单仍在待寄件列表，提交结果待人工核验防重发"
    : "点击下单后 5.5 秒内未观察到抽屉关闭或成功提示，提交结果待人工核验（未标已发）";
  return { submitted: false, ambiguous: true, reason: timeoutReason, report: snap2 };
}

export async function handleSwitchOnlinePostTab(target: "pending" | "shipped"): Promise<{ switched: boolean; label: string }> {
  const pattern = target === "shipped" ? /^已寄件/ : /^待寄件/;
  for (const el of document.querySelectorAll<HTMLElement>('[role="tab"], [class*="-tabs-tab"], button')) {
    if (!isVisible(el)) continue;
    const text = normText(el, true);
    if (!pattern.test(text)) continue;
    if (el.getAttribute("aria-selected") !== "true" && !/active/.test(el.className)) {
      el.click();
      await domSleep(900);
      await handleWaitReady({ expectedKind: "online_post", timeoutMs: 2500 });
    }
    return { switched: true, label: text };
  }
  return { switched: false, label: target === "shipped" ? "已寄件" : "待寄件" };
}

export async function handleScrapeShippedWaybills(params?: {
  maxPages?: number;
  orderIds?: string[];
}): Promise<{ rows: ScrapedShippedRow[]; pageKind: string }> {
  const filterIds = [...new Set((params?.orderIds ?? []).map((s) => s.trim()).filter((s) => /^\d{15,22}$/.test(s)))];
  const inp = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].find(
    (el) => isVisible(el) && !el.disabled && !el.readOnly && /多个单号|订单号|运单号/.test((el.getAttribute("placeholder") ?? "").trim()),
  );
  if (inp) {
    const nextVal = filterIds.length > 0 ? filterIds.join(",") : "";
    if (inp.value.trim() !== nextVal || filterIds.length > 0) {
      setReactInputValue(inp, nextVal);
    }
  }
  // Always click 查询 on 已寄件 so Doudian flushes any stale tab cache and fetches newly allocated waybills.
  const searchBtn = findClickableButtonByText([/^查询$/, /^搜索$/]);
  if (searchBtn) {
    searchBtn.click();
    await domSleep(300);
    await pollUntil(() => !hasVisibleTableLoadingSpinner(), 4500, 250, true);
    await waitForOnlinePostTableSettled(4500);
    await domSleep(250);
  }
  await collapseOnlinePostFilterIfExpanded();
  const collected = await collectAcrossPages<ScrapedShippedRow>({
    expectedKind: "online_post",
    maxPages: filterIds.length > 0 ? 1 : (params?.maxPages ?? 5),
    scrollVirtualRows: true,
    scrapePage: () => {
      const col = tableColumnFinder();
      const colAction = col(["操作"]);
      const items: ScrapedShippedRow[] = [];
      const keys: string[] = [];
      const fpParts: string[] = [];
      const rowTimestampsMs: number[] = [];
      for (const tr of visibleRows()) {
        const tds = rowCells(tr);
        const fullText = tds.join(" | ");
        const statusTextNoActions = colAction >= 0 ? tds.filter((_, idx) => idx !== colAction).join(" | ") : fullText;
        const orderIds = extractOrderIdsFromText(fullText);
        if (orderIds.length === 0) continue;
        const rk = (tr.getAttribute("data-row-key") ?? "").trim();
        if (fpParts.length < 12) fpParts.push(rk || orderIds[0]!);
        if (isCancelledShippedWaybillText(statusTextNoActions)) continue;
        const trackingNo = extractCleanTrackingNo(rk || fullText, orderIds) || extractCleanTrackingNo(fullText, orderIds);
        if (!trackingNo) continue;
        const carrierLabel = /(中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)[^\s|（(]*/.exec(fullText)?.[0];
        const courierMeta = extractCourierMetaFromShippedRowText(fullText);
        const statusText = /(已签收|已揽收|运输中|派送中|待揽收)/.exec(fullText)?.[1];
        const pickedUpAtText = /揽[件收]时间[：:\s]*(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)/.exec(fullText)?.[1];
        const explicitPickupMs = parseCstDateTimeMs(pickedUpAtText);
        const isPhysicallyPickedUp = Boolean(statusText && /^(已揽收|运输中|派送中|已签收)$/.test(statusText));
        const pickedUpAtMs = explicitPickupMs ?? (isPhysicallyPickedUp ? Date.now() : undefined);
        const signedAtMs = statusText === "已签收" ? Date.now() : undefined;
        if (pickedUpAtMs !== undefined) rowTimestampsMs.push(pickedUpAtMs);
        items.push({
          trackingNo, externalOrderIds: orderIds, carrierLabel, carrierCode: normalizeCarrierCode(carrierLabel),
          ...courierMeta,
          ...(statusText ? { statusText } : {}),
          ...(pickedUpAtText ? { pickedUpAtText } : {}),
          ...(pickedUpAtMs !== undefined ? { pickedUpAtMs } : {}),
          ...(signedAtMs !== undefined ? { signedAtMs } : {}),
        });
        keys.push(`${trackingNo}|${orderIds.join(",")}`);
      }
      return { items, keys, fingerprint: fpParts.join("|"), rowTimestampsMs };
    },
  });
  return { rows: collected.items, pageKind: classifyPageUrl(location.href) };
}

const ONLINE_POST_PROV_CITY_RE =
  /(北京|天津|上海|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆)(?:省|市|自治区|壮族自治区|回族自治区|维吾尔自治区)?\s*([^\s,，]{2,8}(?:市|州|盟|区))?/;
const ONLINE_POST_QTY_RE = /(?:×\s*(\d{1,3})|共\s*(\d{1,3})\s*件|(\d{1,3})\s*件|(?:^|[\s\]】)）|])x\s*(\d{1,3}))(?!\d)/i;
const ONLINE_POST_REQUIRED_COL_LABELS = ["商家编码", "订单/售后状态", "发货剩余时间/下单时间", "商家收入金额"] as const;
let onlinePostColumnsConfigured = false;

/**
 * Self-heals hidden Doudian `online-post -> 待寄件` table columns once per page load by opening
 * `表格配置`, checking the 4 required columns, and saving so the operator never has to configure columns manually.
 */
async function ensureOnlinePostColumnsVisible(): Promise<boolean> {
  if (onlinePostColumnsConfigured) return false;
  const col = tableColumnFinder();
  const hasStatus = col(["订单/售后状态", "售后状态", "订单状态"]) >= 0;
  const hasTime = col(["发货剩余时间/下单时间", "承诺发货"]) >= 0;
  const hasAmount = col(["商家收入金额", "实付金额"]) >= 0;
  const sampleRows = visibleRows().slice(0, 3);
  const missingSku = sampleRows.length > 0 && sampleRows.every((tr) => extractAllSkuCodesFromOrderRowText(normText(tr)).length === 0);
  if (hasStatus && hasTime && hasAmount && !missingSku) {
    onlinePostColumnsConfigured = true;
    return false;
  }

  onlinePostColumnsConfigured = true;
  const cfgBtn =
    findClickableButtonByText([/^表格配置$/, /^自定义列$/, /^列配置$/]) ??
    [...document.querySelectorAll<HTMLElement>("button, a, span, div")].find(
      (el) => isVisible(el) && el.children.length <= 2 && /^(表格配置|自定义列)$/.test(normText(el, true)),
    ) ??
    null;
  if (!cfgBtn) return false;

  cfgBtn.click();
  const panel = await pollUntil<HTMLElement>(
    () =>
      [...document.querySelectorAll<HTMLElement>('[role="dialog"], .aurora-modal, [class*="-modal-content"], [class*="popover"], [class*="drawer"]')].find(
        (el) => isVisible(el) && /商家编码|表格配置|订单\/售后状态|发货剩余时间/.test(normText(el)),
      ),
    2000,
    200,
    true,
  );
  if (!panel) return false;

  let toggled = 0;
  for (const label of panel.querySelectorAll<HTMLElement>('label, [class*="checkbox-wrapper"], [role="checkbox"]')) {
    if (!isVisible(label)) continue;
    const txt = normText(label, true);
    if (!ONLINE_POST_REQUIRED_COL_LABELS.some((req) => txt === req || txt.includes(req))) continue;
    const cb = label.matches('input[type="checkbox"]') ? (label as HTMLInputElement) : label.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const isChecked = cb ? cb.checked : label.getAttribute("aria-checked") === "true" || /checked/.test(label.className);
    if (!isChecked && !(cb?.disabled)) {
      (cb ?? label).click();
      toggled++;
      await domSleep(100);
    }
  }

  const saveBtn = findClickableButtonByText([/^确定$/, /^保存$/, /^应用$/], panel);
  if (toggled > 0 && saveBtn) {
    saveBtn.click();
    await pollUntil(() => !isVisible(panel), 2500, 200, true);
    await pollUntil(() => !hasVisibleTableLoadingSpinner(), 3500, 200, true);
    await domSleep(300);
    return true;
  }
  const closeBtn = findClickableButtonByText([/^取消$/, /^关闭$/], panel);
  if (closeBtn) closeBtn.click();
  else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await domSleep(200);
  return false;
}

async function collapseOnlinePostFilterIfExpanded(): Promise<boolean> {
  const collapseBtn = [...document.querySelectorAll<HTMLElement>("button, a, span, div")].find((el) => {
    if (!isVisible(el) || el.closest("tbody, table, [role='dialog'], [class*='-modal'], [class*='drawer']")) return false;
    if (el.children.length > 2) return false;
    return /^收起$/.test(normText(el, true));
  });
  if (!collapseBtn) return false;
  collapseBtn.click();
  await domSleep(200);
  return true;
}

async function waitForOnlinePostTableSettled(timeoutMs = 6500): Promise<void> {
  const isSettled = (): boolean => {
    if (hasVisibleTableLoadingSpinner()) return false;
    const rows = visibleRows().filter((tr) => extractOrderIdsFromText(normText(tr)).length > 0);
    if (rows.length > 0) return true;
    const bodyText = document.body?.innerText ?? "";
    if (/共\s*([1-9]\d*)\s*条/.test(bodyText)) return false;
    return EMPTY_STATE_RE.test(bodyText) || /共\s*0\s*条/.test(bodyText);
  };
  const settled = await pollUntil(() => isSettled(), timeoutMs, 250, true);
  if (!settled) {
    const tableEl = document.querySelector<HTMLElement>("table, .arco-table, .ant-table, [class*='table-body']");
    tableEl?.scrollIntoView({ block: "center" });
    await pollUntil(() => isSettled(), 2500, 250, true);
  }
}

export type OnlinePostScrapedOrderRow = ScrapedOrderDomRow & { parentExternalOrderId?: string };

const MULTI_SKU_RISK_TAG = "多SKU合单需核对";

function extractSingleQtyFromText(raw: string): number | null {
  const m = ONLINE_POST_QTY_RE.exec(raw);
  const rawQty = m?.[1] ?? m?.[2] ?? m?.[3] ?? m?.[4];
  if (!rawQty) return null;
  const parsed = Number.parseInt(rawQty, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function tryParseUnambiguousMultiSkuSubItems(params: {
  extId: string;
  allSkus: readonly string[];
  subItemTexts: readonly string[];
  totalQty: number | null;
}): Array<{ externalOrderId: string; skuCode: string; qty: number; paidFen?: number }> | null {
  if (params.subItemTexts.length < 2) return null;
  const parsed: Array<{ externalOrderId: string; skuCode: string; qty: number; paidFen?: number }> = [];
  const seenSubIds = new Set<string>();
  const coveredSkus = new Set<string>();

  for (const seg of params.subItemTexts) {
    const skus = extractAllSkuCodesFromOrderRowText(seg);
    if (skus.length !== 1) continue;
    const skuCode = skus[0]!;
    const subIdMatch = /商品单ID[：:\s]*(\d{18,22})(?!\d)/.exec(seg);
    const subId = subIdMatch?.[1] ?? extractOrderIdsFromText(seg).find((id) => id !== params.extId);
    const qty = extractSingleQtyFromText(seg);
    if (!subId || seenSubIds.has(subId) || qty === null) return null;
    const moneyStr = /[¥￥]\s*(\d+(?:\.\d{1,2})?)/.exec(seg)?.[1];
    const paidFen = moneyStr ? (parseYuanTextToFen(moneyStr) ?? undefined) : undefined;
    seenSubIds.add(subId);
    coveredSkus.add(skuCode);
    parsed.push({ externalOrderId: subId, skuCode, qty, ...(paidFen !== undefined ? { paidFen } : {}) });
  }

  if (parsed.length < 2) return null;
  if (!params.allSkus.every((s) => coveredSkus.has(s))) return null;
  if (params.totalQty !== null) {
    const sumQty = parsed.reduce((acc, it) => acc + it.qty, 0);
    if (sumQty !== params.totalQty) return null;
  }
  return parsed;
}

export function parseOnlinePostRowItems(input: {
  extId: string;
  goodsCell: string;
  subItemTexts?: readonly string[];
  totalCell: string;
  amountCell: string;
  recvCell: string;
  noteCell: string;
  timeCell: string;
  fullText: string;
  nowMs: number;
}): { items: OnlinePostScrapedOrderRow[]; warnings: string[]; orderTs?: number } {
  const { extId, goodsCell, totalCell, amountCell, recvCell, noteCell, timeCell, fullText, nowMs } = input;
  const warnings: string[] = [];

  const goodsSkus = extractAllSkuCodesFromOrderRowText(goodsCell);
  const allSkus = goodsSkus.length > 0 ? goodsSkus : extractAllSkuCodesFromOrderRowText(fullText);
  if (allSkus.length === 0) {
    warnings.push(`待寄件订单 ${extId} 未露出商家编码（建议在「表格配置」勾选商家编码）`);
  }

  const totalQty = extractSingleQtyFromText(totalCell);
  const moneyStr = /[¥￥]\s*(\d+(?:\.\d{1,2})?)/.exec(amountCell || totalCell || fullText)?.[1];
  const paidFen = moneyStr ? (parseYuanTextToFen(moneyStr) ?? 0) : 0;
  const pc = ONLINE_POST_PROV_CITY_RE.exec(recvCell) ?? ONLINE_POST_PROV_CITY_RE.exec(fullText);
  const cleanBuyerNote = noteCell
    .replace(/暂无备注|暂无留言|添加备注|编辑备注|备注|留言|暂无|—|--|-/g, "")
    .replace(/^\s*无\s*$/, "")
    .replace(/\s+/g, " ")
    .trim() || undefined;
  const doudianRiskTags = extractDoudianOrderTags(fullText);
  const promisedShipDeadlineAt = parsePromisedShipDeadlineMs(timeCell, nowMs);
  const orderTs = parseCstDateTimeMs(timeCell);

  const sharedBase = {
    province: pc?.[1] ? normalizeProvinceName(pc[1]) : "",
    city: pc?.[2] ?? "",
    maskedName: extractMaskedBuyerNameFromOrderRowText(recvCell, extId),
    maskedPhone: /(1\d{2}\*{4}\d{4}|1\*{6,10})/.exec(recvCell)?.[1] ?? `000****${extId.slice(-4)}`,
    ...(promisedShipDeadlineAt !== undefined ? { promisedShipDeadlineAt } : {}),
    rawText: fullText.slice(0, 160),
  };

  if (allSkus.length > 1) {
    const candidateSubTexts =
      input.subItemTexts && input.subItemTexts.length >= 2
        ? input.subItemTexts
        : goodsCell
            .split(/\n+|\s*[|｜;；]\s*/)
            .map((s) => s.trim())
            .filter((s) => extractAllSkuCodesFromOrderRowText(s).length > 0);
    const parsedSubs = tryParseUnambiguousMultiSkuSubItems({
      extId,
      allSkus,
      subItemTexts: candidateSubTexts,
      totalQty,
    });
    if (parsedSubs) {
      const items: OnlinePostScrapedOrderRow[] = parsedSubs.map((sub, idx) => ({
        externalOrderId: sub.externalOrderId,
        parentExternalOrderId: extId,
        skuCode: sub.skuCode,
        qty: sub.qty,
        paidFen: sub.paidFen ?? (idx === 0 ? paidFen : 0),
        ...sharedBase,
        ...(doudianRiskTags.length > 0 ? { doudianRiskTags } : {}),
        ...(cleanBuyerNote ? { buyerNote: cleanBuyerNote } : {}),
      }));
      return { items, warnings, orderTs };
    }

    const firstSku = allSkus[0]!;
    const firstSubQty = candidateSubTexts.length >= 2 ? extractSingleQtyFromText(candidateSubTexts[0]!) : null;
    const safeQty =
      firstSubQty !== null && (totalQty === null || firstSubQty < totalQty)
        ? firstSubQty
        : 1;
    const riskTagsWithMulti = [...new Set([...doudianRiskTags, MULTI_SKU_RISK_TAG])];
    const multiNote = `${MULTI_SKU_RISK_TAG}（${allSkus.join("、")}${totalQty ? `，共${totalQty}件` : ""}）`;
    const mergedNote = cleanBuyerNote ? `${cleanBuyerNote}；${multiNote}` : multiNote;
    warnings.push(`待寄件订单 ${extId} 含多SKU合单（${allSkus.join("、")}），已标风险转人工核对，未将总件数归入首款`);
    return {
      items: [{
        externalOrderId: extId,
        skuCode: firstSku,
        qty: safeQty,
        paidFen,
        ...sharedBase,
        doudianRiskTags: riskTagsWithMulti,
        buyerNote: mergedNote,
      }],
      warnings,
      orderTs,
    };
  }

  const qty = totalQty ?? extractSingleQtyFromText(goodsCell) ?? 1;
  return {
    items: [{
      externalOrderId: extId,
      skuCode: allSkus[0] ?? "",
      qty,
      paidFen,
      ...sharedBase,
      ...(doudianRiskTags.length > 0 ? { doudianRiskTags } : {}),
      ...(cleanBuyerNote ? { buyerNote: cleanBuyerNote } : {}),
    }],
    warnings,
    orderTs,
  };
}

/**
 * Single-page `online-post -> 待寄件` full row scraper: extracts all fields needed for instant order ingest,
 * 2-hour region protection, risk triage, and state-diff reconciliation without jumping to `order/list`.
 */
export async function handleScrapeOnlinePostPending(params?: { maxPages?: number }): Promise<{
  rows: OnlinePostScrapedOrderRow[];
  warnings: string[];
  completeness: PageCompletenessSignals;
}> {
  if (isDoudianLoginRedirect()) {
    return { rows: [], warnings: ["登录已失效"], completeness: { ...readPageCompletenessSignals(), blockingAlerts: ["登录已失效"], pagesScraped: 0 } };
  }
  await handleSwitchOnlinePostTab("pending");
  const prevDrawer = findOpenOnlinePostDrawer();
  if (prevDrawer) {
    const cancelBtn = findClickableButtonByText([/^取消$/, /^关闭$/], prevDrawer);
    if (cancelBtn) { cancelBtn.click(); await domSleep(300); }
  }
  handleCloseBenignPopups();

  const orderInput = findOrderIdInput();
  if (orderInput && orderInput.value.trim().length > 0) {
    setReactInputValue(orderInput, "");
  }
  await ensureNoAftersaleFilterOnOnlinePost();
  const queryBtn = findClickableButtonByText([/^查询$/, /^搜索$/]);
  if (queryBtn) {
    queryBtn.click();
    await domSleep(350);
  }
  await collapseOnlinePostFilterIfExpanded();
  await waitForOnlinePostTableSettled(6500);
  await ensureOnlinePostColumnsVisible();

  const nowMs = Date.now();
  const collected = await collectAcrossPages<OnlinePostScrapedOrderRow>({
    expectedKind: "online_post",
    maxPages: params?.maxPages ?? 3,
    scrollVirtualRows: true,
    scrapePage: () => {
      const col = tableColumnFinder();
      const colRecv = col(["收货信息"]);
      const colNote = col(["留言/备注", "买家留言", "备注"]);
      const colTotal = col(["合计"]);
      const colGoods = col(["商品信息"]);
      const colStatus = col(["订单/售后状态", "售后状态", "订单状态"]);
      const colTime = col(["发货剩余时间/下单时间", "承诺发货"]);
      const colAmount = col(["商家收入金额", "实付金额"]);

      const items: OnlinePostScrapedOrderRow[] = [];
      const keys: string[] = [];
      const warnings: string[] = [];
      const rowTimestampsMs: number[] = [];
      const rowIndexByExtId = new Map<string, number>();

      for (const tr of visibleRows()) {
        const tdEls = [...tr.querySelectorAll<HTMLTableCellElement>("td")];
        const tds = tdEls.map((td) => normText(td));
        const fullText = tds.join(" | ");
        const rk = (tr.getAttribute("data-row-key") ?? "").trim();
        const extId = /^\d{18,22}$/.test(rk) ? rk : extractOrderIdsFromText(fullText)[0];
        if (!extId) continue;

        const statusCell = colStatus >= 0 ? (tds[colStatus] ?? "") : "";
        if (ROW_REFUND_RISK_RE.test(statusCell)) continue;

        const goodsTd = colGoods >= 0 ? tdEls[colGoods] : undefined;
        const goodsCell = colGoods >= 0 ? (tds[colGoods] ?? fullText) : fullText;
        const recvCell = colRecv >= 0 ? (tds[colRecv] ?? fullText) : fullText;
        const noteCell = colNote >= 0 ? (tds[colNote] ?? "") : "";
        const timeCell = colTime >= 0 ? (tds[colTime] ?? fullText) : fullText;
        const amountCell = colAmount >= 0 ? (tds[colAmount] ?? "") : "";
        const totalCell = colTotal >= 0 ? (tds[colTotal] ?? "") : "";

        const subItemTexts = goodsTd
          ? [...goodsTd.querySelectorAll<HTMLElement>('[class*="goods"], [class*="item"], [class*="product"], li')]
              .filter((el) => !el.parentElement?.closest('[class*="goods"], [class*="item"], [class*="product"], li') || el.parentElement === goodsTd)
              .map((el) => normText(el))
              .filter((t) => extractAllSkuCodesFromOrderRowText(t).length > 0)
          : [];

        const parsed = parseOnlinePostRowItems({
          extId,
          goodsCell,
          subItemTexts,
          totalCell,
          amountCell,
          recvCell,
          noteCell,
          timeCell,
          fullText,
          nowMs,
        });
        if (parsed.orderTs !== undefined) rowTimestampsMs.push(parsed.orderTs);
        warnings.push(...parsed.warnings);

        for (const row of parsed.items) {
          const prevIdx = rowIndexByExtId.get(row.externalOrderId);
          if (prevIdx !== undefined) {
            const existing = items[prevIdx]!;
            if (row.skuCode && existing.skuCode && row.skuCode !== existing.skuCode) {
              const skus = [existing.skuCode, row.skuCode];
              const riskTags = [...new Set([...(existing.doudianRiskTags ?? []), MULTI_SKU_RISK_TAG])];
              const multiNote = `${MULTI_SKU_RISK_TAG}（${skus.join("、")}）`;
              existing.doudianRiskTags = riskTags;
              existing.buyerNote = existing.buyerNote?.includes(MULTI_SKU_RISK_TAG)
                ? existing.buyerNote
                : (existing.buyerNote ? `${existing.buyerNote}；${multiNote}` : multiNote);
              if (existing.qty > 1) existing.qty = 1;
              warnings.push(`待寄件订单 ${row.externalOrderId} 含多行多SKU（${skus.join("、")}），已标风险转人工核对`);
            }
            continue;
          }
          rowIndexByExtId.set(row.externalOrderId, items.length);
          items.push(row);
          keys.push(row.externalOrderId);
        }
      }
      return { items, keys, rowTimestampsMs, warnings };
    },
  });

  return {
    rows: collected.items,
    warnings: collected.warnings,
    completeness: { ...collected.completeness, activeFilterLabel: "在线寄件·待寄件(无售后)" },
  };
}

/** Cancels an unpicked (`待揽收`) waybill in `已寄件` to refund the ¥3.50 pre-deduction (fail-closed if already picked up). */
export async function handleCancelUnpickedWaybill(params: {
  externalOrderId: string;
  trackingNo: string;
}): Promise<{ cancelled: boolean; alreadyCancelled?: boolean; reason: string }> {
  await handleSwitchOnlinePostTab("shipped");
  const queryInp = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].find(
    (el) => isVisible(el) && !el.disabled && !el.readOnly && /多个单号|订单号|运单号/.test((el.getAttribute("placeholder") ?? "").trim()),
  );
  if (queryInp) {
    setReactInputValue(queryInp, params.externalOrderId);
    const searchBtn = findClickableButtonByText([/^查询$/, /^搜索$/]);
    if (searchBtn) {
      searchBtn.click();
      await pollUntil(() => !hasVisibleTableLoadingSpinner(), 4000, 250, true);
      await domSleep(350);
    }
  }

  const targetRow = visibleRows().find((tr) => {
    const txt = normText(tr);
    return txt.includes(params.externalOrderId) && (!params.trackingNo || txt.includes(params.trackingNo));
  });
  if (!targetRow) return { cancelled: false, reason: `未在「已寄件」找到订单 ${params.externalOrderId}` };

  const rowTxt = normText(targetRow);
  if (isCancelledShippedWaybillText(rowTxt)) return { cancelled: true, alreadyCancelled: true, reason: "该运单已处于商家取消状态" };
  if (/已揽收|运输中|派送中|已签收/.test(rowTxt)) {
    return { cancelled: false, reason: "快递员已扫描揽收，禁止自动取消寄件" };
  }
  if (!/待揽收/.test(rowTxt)) {
    return { cancelled: false, reason: `运单非「待揽收」态，已安全拦停（${rowTxt.slice(0, 60)}）` };
  }

  const cancelBtn = findClickableButtonByText([/^取消寄件$/, /^取消取件$/], targetRow);
  if (!cancelBtn) return { cancelled: false, reason: "当前行未找到「取消寄件」按钮" };
  cancelBtn.click();
  await domSleep(600);

  const confirmModal = await pollUntil<HTMLElement>(
    () => [...document.querySelectorAll<HTMLElement>('[role="dialog"], .aurora-modal, [class*="-modal-content"]')].find(isVisible),
    2000, 200, true,
  );
  if (confirmModal) {
    const okBtn = findClickableButtonByText([/^确定$/, /^确认$/, /^确认取消$/, /^取消寄件$/], confirmModal);
    if (okBtn) okBtn.click();
  }

  const confirmed = await pollUntil(() => {
    const freshRow = visibleRows().find((tr) => normText(tr).includes(params.externalOrderId));
    return Boolean(freshRow && isCancelledShippedWaybillText(normText(freshRow)));
  }, 6000, 300, true);

  return confirmed
    ? { cancelled: true, reason: "已自动取消未揽收寄件（预扣 ¥3.50 自动退回）" }
    : { cancelled: false, reason: "点击取消寄件后 6 秒内未观察到状态转为商家取消" };
}

/** Zero-human cancel + reship on courier no-show/overdue: cancels unpicked waybill, clicks 重新寄件, skips failed carrier, submits, returns new waybill+courier. */
export async function handleCancelAndReshipOrder(
  params: DispatchGatePayload & {
    externalOrderId: string;
    trackingNo: string;
    doudianAddressAlias: string;
    armedByMode: "confirm_countdown" | "full_auto";
  },
): Promise<{
  reshipped: boolean;
  waybillPending?: boolean;
  reason: string;
  newTrackingNo?: string;
  newCarrierCode?: string;
  courierName?: string;
  courierPhone?: string;
  stationPhone?: string;
}> {
  const cancelRes = await handleCancelUnpickedWaybill({ externalOrderId: params.externalOrderId, trackingNo: params.trackingNo });
  if (!cancelRes.cancelled) return { reshipped: false, reason: `自动取消旧单失败：${cancelRes.reason}` };

  // Guard against double-reship loop: if a live non-cancelled replacement waybill already exists for this order, return it instead of clicking 重新寄件 again
  const preCheck = await handleScrapeShippedWaybills({ maxPages: 1, orderIds: [params.externalOrderId] });
  const existingReplacement = preCheck.rows.find(
    (r) => r.externalOrderIds.includes(params.externalOrderId) && r.trackingNo && r.trackingNo !== params.trackingNo,
  );
  if (existingReplacement) {
    return {
      reshipped: true,
      reason: `检测到已有新有效运单 ${existingReplacement.trackingNo}，跳过重复点击重新寄件`,
      newTrackingNo: existingReplacement.trackingNo,
      newCarrierCode: existingReplacement.carrierCode,
      courierName: existingReplacement.courierName,
      courierPhone: existingReplacement.courierPhone,
      stationPhone: existingReplacement.stationPhone,
    };
  }

  const targetRow = visibleRows().find((tr) => normText(tr).includes(params.externalOrderId));
  const reshipBtn = targetRow ? findClickableButtonByText([/^重新寄件$/], targetRow) : null;
  if (!reshipBtn) return { reshipped: false, reason: "旧单已取消，但未找到「重新寄件」按钮" };
  reshipBtn.click();

  const drawer = await pollUntil(() => findOpenOnlinePostDrawer(), 4500, 300, true);
  if (!drawer) return { reshipped: false, reason: "点击「重新寄件」后未打开寄件抽屉" };

  // Select best allowed carrier excluding the failed carrier & blocked carriers
  await pollUntil(() => { const p = readSelectedCarrierAndFreight(); return Boolean(p.carrierText && p.freightFen !== null); }, 3500, 300);
  const cards = readDrawerCarrierCards();
  const best = selectBestAllowedCarrierFromCards(cards, {
    primaryCarrier: params.primaryCarrier,
    fallbackCarrier: params.fallbackCarrier,
    blockedCarriers: params.blockedCarriers,
    excludedCarriers: params.excludedCarriers,
    preferJdUrgentRelay: params.preferJdUrgentRelay,
  });
  if (!best) {
    const closeBtn = findClickableButtonByText([/^取消$/], drawer);
    if (closeBtn) closeBtn.click();
    return { reshipped: false, reason: "无可用替代快递商（已排除爽约/拉黑快递）" };
  }
  await handleSelectCarrier(best.carrierName);
  await domSleep(450);

  const selectedAddrText = normText(findSenderAddressSelector(drawer));
  const addrMatched = matchesWeaverAddressOption(selectedAddrText, params.weaverNo);
  const submitRes = await handleVerifyAndSubmitDispatch({
    ...params,
    targetOrderIds: [params.externalOrderId],
    verifiedUniqueAddressCount: addrMatched ? 1 : 0,
    matchedAddressOptions: addrMatched ? [selectedAddrText] : [],
  });
  if (!submitRes.submitted) {
    return { reshipped: false, reason: `重约提交未通过安全门禁：${submitRes.reason}` };
  }

  // Poll 已寄件 up to 4x2.5s for async carrier waybill allocation before giving up
  let fresh: ScrapedShippedRow | undefined;
  for (let attempt = 0; attempt < 4; attempt++) {
    await domSleep(attempt === 0 ? 1500 : 2500);
    const scraped = await handleScrapeShippedWaybills({ maxPages: 1, orderIds: [params.externalOrderId] });
    fresh = scraped.rows.find((r) => r.externalOrderIds.includes(params.externalOrderId) && r.trackingNo !== params.trackingNo);
    if (fresh) break;
  }
  if (!fresh) {
    return {
      reshipped: true,
      waybillPending: true,
      newCarrierCode: best.carrierCode,
      reason: "重约已提交，新运单号将在下周期自动补回传",
    };
  }
  return {
    reshipped: true,
    reason: `已自动换发 ${fresh.carrierLabel || fresh.carrierCode || best.carrierName}`,
    newTrackingNo: fresh.trackingNo,
    newCarrierCode: fresh.carrierCode || best.carrierCode,
    courierName: fresh.courierName,
    courierPhone: fresh.courierPhone,
    stationPhone: fresh.stationPhone,
  };
}

/**
 * Applies PURE internal 4-color flags (`订单标记`) on `online-post -> 待寄件` via `批量备注`,
 * strictly leaving the buyer-printable text remark box UNTOUCHED so no internal jargon ever prints on labels.
 */
export async function handleApplyInternalFlags(params: {
  orderIds: string[];
  flagColor: "yellow" | "red" | "green";
}): Promise<{ applied: boolean; count: number; matchedOrderIds: string[]; reason: string }> {
  const ids = [...new Set(params.orderIds.map((s) => s.trim()).filter(Boolean))];
  if (ids.length === 0) return { applied: true, count: 0, matchedOrderIds: [], reason: "空列表" };

  await handleSwitchOnlinePostTab("pending");
  const orderInput = findOrderIdInput();
  if (!orderInput) return { applied: false, count: 0, matchedOrderIds: [], reason: "未找到待寄件单号框" };
  setReactInputValue(orderInput, ids.join(","));
  const searchBtn = findClickableButtonByText([/^查询$/, /^搜索$/]);
  if (searchBtn) {
    searchBtn.click();
    await pollUntil(() => !hasVisibleTableLoadingSpinner(), 4000, 250, true);
    await domSleep(300);
  }

  const targetSet = new Set(ids);
  const matchedOrderIds = new Set<string>();
  await walkWindowVirtualTable(() => {
    for (const tr of visibleRows()) {
      const rk = (tr.getAttribute("data-row-key") ?? "").trim();
      const rowIds = /^\d{18,22}$/.test(rk) ? [rk] : extractOrderIdsFromText(normText(tr));
      const matched = rowIds.filter((id) => targetSet.has(id));
      const cb = tr.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (cb && !cb.disabled) {
        if (matched.length > 0) {
          if (!cb.checked) cb.click();
          for (const id of matched) matchedOrderIds.add(id);
        } else if (cb.checked) {
          cb.click();
        }
      }
    }
    return matchedOrderIds.size >= targetSet.size;
  });
  const checked = matchedOrderIds.size;
  if (checked === 0) return { applied: false, count: 0, matchedOrderIds: [], reason: "待寄件未命中目标单号" };

  const memoBtn = findClickableButtonByText([/^批量备注$/]);
  if (!memoBtn) return { applied: false, count: 0, matchedOrderIds: [], reason: "未找到批量备注按钮" };
  memoBtn.click();
  const dlg = await pollUntil<HTMLElement>(
    () => [...document.querySelectorAll<HTMLElement>('[role="dialog"], .aurora-modal, [class*="-modal-content"]')].find(isVisible),
    2000, 200, true,
  );
  if (!dlg) return { applied: false, count: 0, matchedOrderIds: [], reason: "批量备注弹窗未打开" };

  // Order of Doudian flag colors (measured): grey/red/yellow/green/blue/purple
  const flagIndexMap: Record<"red" | "yellow" | "green", number> = { red: 1, yellow: 2, green: 3 };
  const isFlagItem = (el: HTMLElement) => {
    const holder = el.closest('[class*="form-item"], div');
    return isVisible(el) && !el.closest("textarea, button") && /订单标记/.test(normText(holder?.parentElement ?? dlg));
  };
  const nativeRadios = [...dlg.querySelectorAll<HTMLElement>('input[type="radio"], [role="radio"]')].filter(isFlagItem);
  const radios = nativeRadios.length > 0
    ? nativeRadios
    : [...dlg.querySelectorAll<HTMLElement>('[class*="flag"], [class*="star"]')].filter((el) => isFlagItem(el) && !el.parentElement?.closest('[class*="flag"], [class*="star"]'));
  const colorLabelRe = params.flagColor === "red" ? /红/ : params.flagColor === "yellow" ? /黄/ : /绿/;
  const targetFlagEl =
    radios.find((r) => colorLabelRe.test(normText(r.closest("label") ?? r))) ??
    radios[flagIndexMap[params.flagColor]] ??
    radios[0];
  if (!targetFlagEl) {
    const cancelBtn = findClickableButtonByText([/^取消$/], dlg);
    if (cancelBtn) cancelBtn.click();
    return { applied: false, count: 0, matchedOrderIds: [], reason: "未定位到旗帜颜色选项" };
  }
  targetFlagEl.click();
  await domSleep(250);

  // SAFETY: intentionally NEVER touch the textarea so buyer-visible remark stays completely clean!
  const saveBtn = findClickableButtonByText([/^保存$/, /^确定$/], dlg);
  if (!saveBtn) return { applied: false, count: 0, matchedOrderIds: [], reason: "未找到保存按钮" };
  saveBtn.click();
  await pollUntil(() => !isVisible(dlg), 3000, 200, true);
  clearUnwantedTableSelections(new Set(), true);
  return {
    applied: true,
    count: checked,
    matchedOrderIds: [...matchedOrderIds],
    reason: `已同步 ${checked} 单内部旗帜（${params.flagColor}）`,
  };
}
