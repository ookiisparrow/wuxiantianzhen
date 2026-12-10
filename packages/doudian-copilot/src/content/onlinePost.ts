import { validateDoubleSnapshotEqual } from "../core/autonomy.ts";
import {
  classifyPageUrl, detectOrderRowRiskFlags, evaluateFourDispatchGates, extractAllSkuCodesFromOrderRowText,
  extractCarrierCutoffFromCardText, extractCourierMetaFromShippedRowText, extractDoudianOrderTags,
  extractMaskedBuyerNameFromOrderRowText, extractOrderIdsFromText, isCancelledShippedWaybillText,
  matchesWeaverAddressOption, normalizeCarrierCode, normalizeProvinceName, parseCstDateTimeMs,
  parsePromisedShipDeadlineMs, parseYuanTextToFen, selectBestAllowedCarrierFromCards, type DrawerCarrierCardInfo,
} from "../core/extractors.ts";
import type { DispatchGatePayload, FourGateAssertionReport, ScrapedOrderDomRow, ScrapedShippedRow } from "../core/types.ts";
import {
  CARRIER_NAME_RE, EMPTY_STATE_RE, MODAL_SEL, PROV_CITY_RE, closeDialogModal, closeOpenOnlinePostDrawer,
  collectAcrossPages, domSleep, extractCleanTrackingNo, fillSearchAndWait, filterValidOrderIds,
  findClickableButtonByText, findOpenOnlinePostDrawer, findOrderIdInput, findVisibleInput, getVisibleBlockingModals,
  getVisibleSelectOptions, handleCloseBenignPopups, handleWaitReady, hasVisibleTableLoadingSpinner,
  isDoudianLoginRedirect, isVisible, normText, openSelectAndPick, parseCountNumber, parseMoneyFen, pollUntil,
  readListTotalCountText, readPageCompletenessSignals, rowCells, rowOrderIds, setReactInputValue, tableColumnFinder,
  visibleRows, waitForDialog, walkVirtualList, walkWindowVirtualTable,
} from "./domPrimitives.ts";

const ROW_REFUND_RISK_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|订单已关闭|已关闭|已取消/;
const SUCCESS_TOAST_RE = /寄件成功|下单成功|发货成功|预约成功/;
const SENDER_ADDR_PHONE_RE = /1[3-9]\d{9}|1[3-9]\d\*{4}\d{4}/g;
const SENDER_ADDR_ROW_RE = /(?:1[3-9]\d{9}|1[3-9]\d\*{4}\d{4}|(?:省|市|区|县|街道|镇|路|号))/;
const ONLINE_POST_QTY_RE = /(?:×\s*(\d{1,3})|共\s*(\d{1,3})\s*件|(\d{1,3})\s*件|(?:^|[\s\]】)）|])x\s*(\d{1,3}))(?!\d)/i;
const ONLINE_POST_REQUIRED_COL_LABELS = ["商家编码", "订单/售后状态", "发货剩余时间/下单时间", "商家收入金额"] as const;
const MULTI_SKU_RISK_TAG = "多SKU合单需核对";

let lastSenderScanState: { weaverNo: string; duplicateAddressDetected: boolean; verifiedUniqueAddressCount: number; matchedAddressOptions: string[] } | null = null;
let onlinePostColumnsConfigured = false;

function findSenderAddressSelector(scope: ParentNode = document): HTMLElement | null {
  const drawer = scope === document ? findOpenOnlinePostDrawer() : null;
  const auroraInput = drawer?.querySelector<HTMLInputElement>("input.aurora-select-input");
  if (auroraInput && isVisible(auroraInput)) {
    const holder = auroraInput.closest<HTMLElement>('.aurora-select, [class*="-select-selector"], [class*="-select-view"], [class*="form-item"]') ?? auroraInput.parentElement;
    if (holder && isVisible(holder)) return holder;
  }
  for (const sel of (drawer ?? scope).querySelectorAll<HTMLElement>('.aurora-select, [class*="-select-selector"], [role="combobox"]')) {
    if (!isVisible(sel)) continue;
    const holder = sel.parentElement?.closest('.aurora-form-item, [class*="form-item-control"], [class*="label-wrapper"], [class*="sender"], [class*="address"]') ?? sel.parentElement;
    const ctx = `${holder?.textContent ?? ""} ${sel.textContent ?? ""} ${sel.querySelector("input")?.getAttribute("placeholder") ?? ""}`;
    if (!/商品名称|商家编码|订单备注|物流服务/.test(ctx) && /寄件地址|发货地址|发件人|上次使用|联系人\/联系电话\/详细地址|ZJ\d{5}|WV-/.test(ctx)) return sel;
  }
  return null;
}

function findOpenSenderAddressPopover(): HTMLElement | null {
  const drawer = findOpenOnlinePostDrawer();
  const inp = [...document.querySelectorAll<HTMLInputElement>("input")].find(
    (el) => isVisible(el) && !el.disabled && /联系人\/联系电话\/详细地址|请输入联系人/.test((el.getAttribute("placeholder") ?? "").trim()) && !el.closest("table, tbody"),
  );
  for (let cur = inp?.parentElement ?? null; cur && cur !== document.body && cur !== drawer; cur = cur.parentElement) {
    const txt = normText(cur), r = cur.getBoundingClientRect();
    if (r.height >= 80 && r.height <= 760 && r.width >= 260 && (txt.includes("新建地址") || (txt.match(SENDER_ADDR_PHONE_RE)?.length ?? 0) >= 1)) return cur;
  }
  return [...document.querySelectorAll<HTMLElement>('[class*="popover"], [class*="popup"], [class*="dropdown"], [class*="overlay"]')]
    .filter((el) => isVisible(el) && el !== drawer && !el.contains(drawer) && normText(el).includes("新建地址") && (normText(el).match(SENDER_ADDR_PHONE_RE)?.length ?? 0) >= 1)
    .sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height)[0] ?? null;
}

function getVisibleSenderAddressOptions(): HTMLElement[] {
  const std = getVisibleSelectOptions().filter((o) => { const t = normText(o); return t.length >= 8 && SENDER_ADDR_ROW_RE.test(t); });
  if (std.length > 0) return std;
  const popover = findOpenSenderAddressPopover();
  if (!popover) return [];
  const cands = [...popover.querySelectorAll<HTMLElement>("li, div")].filter((el) => {
    if (!isVisible(el) || el.querySelector("input, textarea")) return false;
    const t = normText(el), r = el.getBoundingClientRect();
    return t.length >= 10 && t.length <= 260 && !t.includes("新建地址") && SENDER_ADDR_ROW_RE.test(t) && (t.match(SENDER_ADDR_PHONE_RE)?.length ?? 0) <= 1 && r.height >= 20 && r.height <= 120 && r.width >= 200;
  });
  const set = new Set(cands);
  return cands.filter((el) => { for (let p = el.parentElement; p && p !== popover; p = p.parentElement) if (set.has(p)) return false; return true; });
}

function findSenderAddressScrollHolder(popover: HTMLElement | null): HTMLElement | null {
  const rc = [...document.querySelectorAll<HTMLElement>(".rc-virtual-list-holder")].find((el) => isVisible(el) && el.getBoundingClientRect().height >= 80 && SENDER_ADDR_ROW_RE.test(normText(el)));
  if (rc || !popover) return rc ?? null;
  return [...popover.querySelectorAll<HTMLElement>("div, ul")].filter((el) => isVisible(el) && el.scrollHeight > el.clientHeight + 8 && el.clientHeight >= 80).sort((a, b) => b.clientHeight - a.clientHeight)[0] ?? null;
}

function readSelectedOrderIdsFromOnlinePost(): string[] {
  const drawer = findOpenOnlinePostDrawer();
  if (drawer) {
    const ids = extractOrderIdsFromText((drawer.textContent ?? "").replace(/商品单ID[:：\s]*\d+/g, "").replace(/\d+天(?:极速退|无理由)/g, ""));
    if (ids.length > 0) return ids;
  }
  return [...new Set(visibleRows().filter((tr) => tr.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked || tr.getAttribute("aria-selected") === "true" || /selected/i.test(tr.className)).flatMap((tr) => extractOrderIdsFromText(tr.textContent ?? "")))];
}

function readSelectedCarrierAndFreight(): { carrierText: string; freightFen: number | null; perPackageFreightFen: number[] } {
  const drawer = findOpenOnlinePostDrawer(), scope: ParentNode = drawer ?? document;
  const pickCarrier = (sel: string, maxLen: number): string => {
    for (const el of scope.querySelectorAll<HTMLElement>(sel)) { const t = isVisible(el) ? normText(el) : ""; const hit = t && t.length <= maxLen ? CARRIER_NAME_RE.exec(t)?.[1] : undefined; if (hit) return hit; }
    return "";
  };
  const carrierText = pickCarrier('[class*="expressCardActive" i]', 400) || pickCarrier('[class*="checked" i], [class*="selected" i], [class*="active" i], [aria-checked="true"]', 120);
  const readFreight = (root: ParentNode, re: RegExp): number | null => {
    for (const el of root.querySelectorAll<HTMLElement>("span, div, strong, p")) {
      if (!isVisible(el) || el.children.length > 5) continue;
      const t = normText(el), m = t.length <= 140 ? re.exec(t) : null, fen = m?.[1] ? parseYuanTextToFen(m[1]) : null;
      if (fen !== null) return fen;
    }
    return null;
  };
  const primaryRe = /(?:预估总报价|物流费共计|运费合计)[^¥￥\d]{0,12}[¥￥]?\s*(\d+(?:\.\d{1,2})?)\s*元?/, secondaryRe = /(?:物流费|预估运费|预计运费|实付运费)[^¥￥\d]{0,12}[¥￥]?\s*(\d+(?:\.\d{1,2})?)\s*元?/;
  const footer = drawer?.querySelector<HTMLElement>('[class*="drawer-footer"], footer') ?? null;
  const freightFen = (footer && readFreight(footer, primaryRe)) ?? readFreight(scope, primaryRe) ?? (footer && readFreight(footer, secondaryRe)) ?? readFreight(scope, secondaryRe);
  const perPackageFreightFen: number[] = [];
  if (drawer) for (const tr of visibleRows(drawer, "tbody tr")) { const t = normText(tr), m = extractOrderIdsFromText(t).length ? /物流费[：:\s]*[¥￥]?\s*(\d+(?:\.\d{1,2})?)/.exec(t) : null, fen = m?.[1] ? parseYuanTextToFen(m[1]) : null; if (fen !== null) perPackageFreightFen.push(fen); }
  return { carrierText, freightFen, perPackageFreightFen };
}
async function ensureNoAftersaleFilterOnOnlinePost(): Promise<boolean> {
  const label = [...document.querySelectorAll<HTMLElement>("label, span, div")].find((e) => isVisible(e) && e.children.length === 0 && normText(e, true) === "售后状态");
  const sel = label?.closest('[class*="form-item"], [class*="col"], div')?.parentElement?.querySelector<HTMLElement>('.aurora-select, [class*="-select-selector"], [role="combobox"]');
  return !sel || !isVisible(sel) ? false : normText(sel).includes("无售后或售后关闭") ? true : openSelectAndPick(sel, /^无售后或售后关闭$/);
}
function readRowRefundedOrderIdsFromOnlinePost(): string[] {
  const flagged = new Set<string>();
  for (const tr of visibleRows(findOpenOnlinePostDrawer() ?? document)) { const t = normText(tr); if (ROW_REFUND_RISK_RE.test(t)) extractOrderIdsFromText(t).forEach((id) => flagged.add(id)); }
  return [...flagged];
}
export async function handleSelectCarrier(carrierName: string): Promise<{ selected: boolean; matchedText: string }> {
  const targetCode = normalizeCarrierCode(carrierName), cleanName = carrierName.trim();
  if (!cleanName) return { selected: false, matchedText: "" };
  for (const el of (findOpenOnlinePostDrawer() ?? document).querySelectorAll<HTMLElement>('[class*="expressCard__"], [role="radio"], [role="option"], label, button, [class*="carrier"], [class*="company"], [class*="express"]')) {
    const t = isVisible(el) ? normText(el) : "";
    if (t && t.length <= 90 && (t.includes(cleanName) || (Boolean(targetCode) && normalizeCarrierCode(t) === targetCode))) { el.click(); await domSleep(700); return { selected: true, matchedText: t.slice(0, 40) }; }
  }
  return { selected: false, matchedText: "" };
}
function readDrawerCarrierCards(): DrawerCarrierCardInfo[] {
  const drawer = findOpenOnlinePostDrawer();
  if (!drawer) return [];
  const cards: DrawerCarrierCardInfo[] = [], seen = new Set<string>();
  for (const el of drawer.querySelectorAll<HTMLElement>('[class*="expressCard__"], [role="radio"], [class*="carrier"], [class*="express"]')) {
    const t = isVisible(el) ? normText(el) : "", name = t && t.length <= 140 ? CARRIER_NAME_RE.exec(t)?.[1] : undefined, code = normalizeCarrierCode(name);
    if (!name || !code || seen.has(code)) continue;
    const cutoff = extractCarrierCutoffFromCardText(t); seen.add(code);
    cards.push({ carrierName: name, carrierCode: code, priceFen: parseMoneyFen(t), ...(cutoff ? { cutoff } : {}) });
  }
  return cards;
}
async function waitAndPickBestCarrier(params: DispatchGatePayload, timeoutMs = 3000) {
  await pollUntil(() => { const p = readSelectedCarrierAndFreight(); return Boolean(p.carrierText && p.freightFen !== null); }, timeoutMs, 300);
  return { pre: readSelectedCarrierAndFreight(), best: selectBestAllowedCarrierFromCards(readDrawerCarrierCards(), { primaryCarrier: params.primaryCarrier, fallbackCarrier: params.fallbackCarrier, blockedCarriers: params.blockedCarriers, excludedCarriers: params.excludedCarriers, preferJdUrgentRelay: params.preferJdUrgentRelay }) };
}

export async function runFourGatesSnapshot(params: DispatchGatePayload): Promise<FourGateAssertionReport> {
  const cleanNo = params.weaverNo.trim().toUpperCase(), cached = lastSenderScanState?.weaverNo === cleanNo ? lastSenderScanState : null;
  const { carrierText, freightFen, perPackageFreightFen } = readSelectedCarrierAndFreight();
  return evaluateFourDispatchGates({
    targetOrderIds: params.targetOrderIds, selectedOrderIds: readSelectedOrderIdsFromOnlinePost(), weaverNo: params.weaverNo,
    matchedAddressOptions: params.matchedAddressOptions ?? (cached?.matchedAddressOptions.length ? cached.matchedAddressOptions : getVisibleSenderAddressOptions().map((o) => normText(o))),
    selectedAddressText: normText(findSenderAddressSelector()),
    duplicateAddressDetected: Boolean(params.duplicateAddressDetected || cached?.duplicateAddressDetected),
    verifiedUniqueCount: params.verifiedUniqueAddressCount ?? cached?.verifiedUniqueAddressCount,
    selectedCarrierText: carrierText, primaryCarrier: params.primaryCarrier, fallbackCarrier: params.fallbackCarrier,
    blockedCarriers: params.blockedCarriers, excludedCarriers: params.excludedCarriers, preferJdUrgentRelay: params.preferJdUrgentRelay,
    estimatedFreightFen: freightFen, perPackageFreightFen: perPackageFreightFen.length ? perPackageFreightFen : undefined,
    maxFreightFen: params.maxFreightFen, blockingAlerts: getVisibleBlockingModals(),
    knownRefundedOrderIds: params.knownRefundedOrderIds, rowRefundedOrderIds: readRowRefundedOrderIdsFromOnlinePost(),
  });
}

function clearUnwantedTableSelections(targetSet: Set<string>, clearAll = false): void {
  for (const tr of visibleRows()) {
    const cb = tr.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (cb?.checked && !cb.disabled && (clearAll || !extractOrderIdsFromText(tr.textContent ?? "").some((id) => targetSet.has(id)))) cb.click();
  }
}
async function selectOrderRowsInTable(targetSet: Set<string>, onRow: (tr: HTMLTableRowElement, rowText: string, matchedIds: string[], cb: HTMLInputElement | null) => void, isDone: () => boolean): Promise<void> {
  await walkWindowVirtualTable(() => {
    for (const tr of visibleRows()) {
      const rowText = normText(tr), matchedIds = rowOrderIds(tr, rowText).filter((id) => targetSet.has(id)), cb = tr.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!matchedIds.length) { if (cb?.checked && !cb.disabled) cb.click(); continue; }
      onRow(tr, rowText, matchedIds, cb);
    }
    return isDone();
  });
}

export async function handlePrepareDispatchGroup(params: DispatchGatePayload & { commaOrderIds: string; doudianAddressAlias: string }) {
  if (isDoudianLoginRedirect()) throw new Error("AUTH_EXPIRED: 检测到抖店登录已失效，请重新登录抖店后台");
  const steps: string[] = [], cleanNo = params.weaverNo.trim().toUpperCase();
  lastSenderScanState = { weaverNo: cleanNo, duplicateAddressDetected: false, verifiedUniqueAddressCount: 0, matchedAddressOptions: [] };
  await closeOpenOnlinePostDrawer(350);
  const closed = handleCloseBenignPopups();
  if (closed.closedCount > 0) steps.push(`已自动关闭 ${closed.closedCount} 个普通公告弹窗`);
  const targetSet = new Set(params.targetOrderIds.map((s) => s.trim()).filter(Boolean));
  clearUnwantedTableSelections(targetSet, true);

  if (!(await ensureNoAftersaleFilterOnOnlinePost())) throw new Error("AFTER_SALE_FILTER_FAILED: 未能确认「无售后或售后关闭」筛选已生效，Fail-Closed 中止勾单");
  steps.push("已套用抖店原生「无售后或售后关闭」筛选");

  const orderInput = findOrderIdInput();
  if (orderInput) {
    const prevTotal = readListTotalCountText();
    setReactInputValue(orderInput, params.commaOrderIds);
    steps.push(`已填入 ${targetSet.size} 笔逗号订单号串`);
    const searchBtn = findClickableButtonByText([/^查询$/, /^搜索$/, /^筛选$/]);
    if (searchBtn) {
      searchBtn.click(); steps.push("已触发列表查询");
      const searchStart = Date.now();
      await pollUntil(() => {
        if (hasVisibleTableLoadingSpinner()) return false;
        const curTotal = readListTotalCountText(), visibleIds = new Set(visibleRows().flatMap((tr) => extractOrderIdsFromText(tr.textContent ?? "")));
        return (targetSet.size > 0 && [...targetSet].every((id) => visibleIds.has(id))) || (Boolean(curTotal) && curTotal !== prevTotal && Date.now() - searchStart >= 450)
          || (parseCountNumber(curTotal) === 0 && Date.now() - searchStart >= 700) || (Date.now() - searchStart >= 2800 && !hasVisibleTableLoadingSpinner());
      }, 5500, 250, true);
      await domSleep(250);
    }
  } else steps.push("未找到 #order_id 输入框（请确认位于「在线寄件 → 待寄件」页）");

  const col = tableColumnFinder(), [colNote, colStatus] = [col(["留言/备注", "买家留言", "备注"]), col(["订单/售后状态", "售后状态", "订单状态"])];
  const knownRefundSet = new Set(params.knownRefundedOrderIds ?? []), foundSet = new Set<string>(), rowRefundedSet = new Set<string>(), checkedSet = new Set<string>(), riskMap = new Map<string, string[]>();
  await selectOrderRowsInTable(targetSet, (tr, rowText, matchedIds, cb) => {
    const tds = rowCells(tr);
    const hasRefund = ROW_REFUND_RISK_RE.test(colStatus >= 0 ? (tds[colStatus] ?? "") : "") || ROW_REFUND_RISK_RE.test(rowText) || matchedIds.some((id) => knownRefundSet.has(id));
    const riskFlags = detectOrderRowRiskFlags(rowText, colNote >= 0 ? (tds[colNote] ?? "") : "");
    for (const id of matchedIds) { foundSet.add(id); if (hasRefund) rowRefundedSet.add(id); else if (riskFlags.length) riskMap.set(id, riskFlags); }
    if (hasRefund || riskFlags.length) { if (cb?.checked && !cb.disabled) cb.click(); }
    else if (cb && !cb.disabled) { if (!cb.checked) cb.click(); matchedIds.forEach((id) => checkedSet.add(id)); }
  }, () => foundSet.size >= targetSet.size && checkedSet.size + rowRefundedSet.size + riskMap.size >= targetSet.size);

  const foundOrderIds = [...foundSet], missingOrderIds = [...targetSet].filter((id) => !foundSet.has(id));
  const rowRefundedOrderIds = [...rowRefundedSet], riskFlaggedOrders = [...riskMap.entries()].map(([orderId, reasons]) => ({ orderId, reasons }));
  if (checkedSet.size) steps.push(`已勾选 ${checkedSet.size} 行目标订单`);
  if (missingOrderIds.length) steps.push(`⚠️ 待寄件列表未找到 ${missingOrderIds.length} 笔订单：${missingOrderIds.join("、")}`);
  if (rowRefundedOrderIds.length) steps.push(`⛔ 检测到 ${rowRefundedOrderIds.length} 笔含退款/售后标记，已拒绝勾选！`);
  if (riskFlaggedOrders.length) steps.push(`⚠️ 检测到 ${riskFlaggedOrders.length} 笔含买家留言或改址/风控标签，已拦下转人工确认`);

  if (missingOrderIds.length || riskFlaggedOrders.length || rowRefundedOrderIds.length) {
    const report = await runFourGatesSnapshot({ ...params, knownRefundedOrderIds: [...new Set([...(params.knownRefundedOrderIds ?? []), ...rowRefundedOrderIds])], matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0 });
    return { report, steps, duplicateAddressDetected: false, verifiedUniqueAddressCount: 0, matchedAddressOptions: [], foundOrderIds, missingOrderIds, riskFlaggedOrders, rowRefundedOrderIds };
  }

  let drawer = findOpenOnlinePostDrawer();
  if (!drawer && checkedSet.size) {
    const openBtn = findClickableButtonByText([/^发起寄件$/]);
    if (openBtn) { openBtn.click(); steps.push("已打开「发起寄件」核对抽屉（仅预览填单，不触发下单）"); drawer = await pollUntil(() => findOpenOnlinePostDrawer(), 5000, 350, true); }
  }

  let matchedOptionsText: string[] = [], duplicateAddressDetected = false, verifiedUniqueAddressCount = 0;
  const addrSelector = findSenderAddressSelector(drawer ?? document) ?? (drawer ? await pollUntil(() => findSenderAddressSelector(drawer!), 3000, 200) : null);
  if (addrSelector && cleanNo) {
    await pollUntil(() => normText(addrSelector).length >= 6, 2000, 150);
    const openOpts = (t: HTMLElement) => { t.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); t.click(); return pollUntil(() => { const l = getVisibleSenderAddressOptions(); return l.length ? l : null; }, 2400, 200, true); };
    if (!(await openOpts(addrSelector.querySelector<HTMLElement>('[class*="-select-selector"]') ?? addrSelector))) await openOpts(addrSelector);
    const popover = findOpenSenderAddressPopover();
    const searchInput = popover?.querySelector<HTMLInputElement>("input") ?? addrSelector.querySelector<HTMLInputElement>("input:not([readonly])") ?? (drawer ?? document).querySelector<HTMLInputElement>("input.aurora-select-input:not([readonly])");
    const scanOpts = async () => {
      const holder = findSenderAddressScrollHolder(findOpenSenderAddressPopover()), uniqueMatches = new Map<string, number>();
      let initialOptionCount = 0;
      await walkVirtualList(holder, (top) => {
        const opts = getVisibleSenderAddressOptions();
        if (!initialOptionCount) initialOptionCount = opts.length;
        for (const o of opts) { const t = normText(o); if (matchesWeaverAddressOption(t, cleanNo) && !uniqueMatches.has(t)) uniqueMatches.set(t, top); }
      });
      return { uniqueMatches, holder, initialOptionCount };
    };
    let scanRes = await scanOpts();
    if (!scanRes.uniqueMatches.size && searchInput && !searchInput.readOnly) {
      setReactInputValue(searchInput, params.weaverNo); steps.push(`已在寄件地址框检索短码 ${params.weaverNo}`);
      const popBtn = popover?.querySelector<HTMLElement>('button, [role="button"], [class*="search"]');
      if (popBtn && isVisible(popBtn) && !/新建地址/.test(normText(popBtn))) popBtn.click();
      else searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await domSleep(550); scanRes = await scanOpts();
    }
    const { uniqueMatches, holder, initialOptionCount } = scanRes;
    matchedOptionsText = [...uniqueMatches.keys()]; verifiedUniqueAddressCount = matchedOptionsText.length; duplicateAddressDetected = verifiedUniqueAddressCount > 1;
    const closeDd = () => { (searchInput ?? addrSelector).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); (searchInput ?? addrSelector).blur(); if (findOpenSenderAddressPopover()) addrSelector.click(); };

    if (verifiedUniqueAddressCount === 1) {
      const targetText = matchedOptionsText[0]!, queryLive = () => getVisibleSenderAddressOptions().find((o) => o.isConnected && isVisible(o) && normText(o) === targetText);
      if (holder && holder.scrollHeight > holder.clientHeight + 4) { holder.scrollTop = uniqueMatches.get(targetText) ?? 0; holder.dispatchEvent(new Event("scroll", { bubbles: true })); await domSleep(180); }
      let liveTarget = queryLive();
      if (!liveTarget) await walkVirtualList(holder, () => Boolean((liveTarget = queryLive())), 160);
      if (liveTarget?.isConnected && isVisible(liveTarget)) {
        liveTarget.scrollIntoView({ block: "nearest" }); liveTarget.click(); await domSleep(300);
        if (getVisibleSenderAddressOptions().length || findOpenSenderAddressPopover()) { closeDd(); await domSleep(200); }
        const ok = await pollUntil(() => matchesWeaverAddressOption(normText(findSenderAddressSelector(drawer ?? document)), cleanNo), 1500, 200);
        steps.push(ok ? `唯一命中并已选中确认地址：${targetText.slice(0, 42)}` : `⚠️ 已点击唯一选项但地址框未更新为 ${cleanNo}（待 Gate 2 拦截）`);
        await domSleep(400);
        await pollUntil(() => { const p = readSelectedCarrierAndFreight(); return Boolean(p.carrierText && p.freightFen !== null && p.freightFen > 0); }, 4000, 300);
      } else steps.push(`⚠️ 虚拟列表未能重新定位到活 DOM 选项 ${cleanNo}，已拒绝盲点`);
    } else {
      closeDd();
      steps.push(duplicateAddressDetected ? `⛔ 短码 ${cleanNo} 命中 ${verifiedUniqueAddressCount} 条重复地址，已中止自动选址！` : `未在当前地址下拉（共 ${initialOptionCount} 条）中看到严格匹配 ${params.weaverNo} 的唯一选项`);
    }
  } else steps.push("未定位到发件地址下拉框（请先点进「发起寄件」表单区或切至待寄件）");

  lastSenderScanState = { weaverNo: cleanNo, duplicateAddressDetected, verifiedUniqueAddressCount, matchedAddressOptions: matchedOptionsText };
  const { pre, best } = await waitAndPickBestCarrier(params, 3000), currentCode = normalizeCarrierCode(pre.carrierText);
  if (best && currentCode !== best.carrierCode) {
    const sel = await handleSelectCarrier(best.carrierName);
    if (sel.selected) steps.push(`已智能点选最优允许快递商：${sel.matchedText}${best.cutoff ? `（当日截单 ${best.cutoff.hour}:${String(best.cutoff.minute).padStart(2, "0")}）` : ""}`);
  } else if (!best) {
    const allowed = [params.primaryCarrier, params.fallbackCarrier].map(normalizeCarrierCode).filter((c): c is string => Boolean(c));
    if ((!currentCode || !allowed.includes(currentCode)) && params.primaryCarrier) {
      const sel = await handleSelectCarrier(params.primaryCarrier);
      if (sel.selected) steps.push(`已自动点选主快递商：${sel.matchedText}`);
    }
  } else if (pre.carrierText) steps.push(`当前已选快递商：${pre.carrierText}`);

  const report = await runFourGatesSnapshot({ ...params, matchedAddressOptions: matchedOptionsText, duplicateAddressDetected, verifiedUniqueAddressCount });
  return { report, steps, duplicateAddressDetected, verifiedUniqueAddressCount, matchedAddressOptions: matchedOptionsText, foundOrderIds, missingOrderIds, riskFlaggedOrders, rowRefundedOrderIds };
}

function hasVisibleSubmitSuccessToast(): boolean {
  return [...document.querySelectorAll<HTMLElement>('[class*="-message-success"], [class*="-notification"], [role="status"]')].some((el) => isVisible(el) && SUCCESS_TOAST_RE.test(el.textContent ?? ""));
}

export async function handleVerifyAndSubmitDispatch(
  params: DispatchGatePayload & { armedByMode: "confirm_countdown" | "full_auto" },
): Promise<{ submitted: boolean; ambiguous?: boolean; reason: string; report: FourGateAssertionReport }> {
  if (params.armedByMode !== "confirm_countdown" && params.armedByMode !== "full_auto") throw new Error("未授权自动提交模式");
  const snap1 = await runFourGatesSnapshot(params);
  if (!snap1.allGreen) return { submitted: false, reason: "第一次 5 锁复核未全绿，已阻止提交", report: snap1 };
  await domSleep(500);
  const snap2 = await runFourGatesSnapshot(params), doubleCheck = validateDoubleSnapshotEqual(snap1, snap2);
  if (!doubleCheck.valid) return { submitted: false, reason: doubleCheck.reason, report: snap2 };

  const drawerScope = findOpenOnlinePostDrawer();
  const submitBtn = drawerScope ? findClickableButtonByText([/^寄件并发货(?:[（(]\d+[）)])?$/, /^确认寄件并发货(?:[（(]\d+[）)])?$/, /^立即下单(?:[（(]\d+[）)])?$/], drawerScope) : null;
  if (!submitBtn) return { submitted: false, reason: "未找到可点击的抽屉最终下单按钮「寄件并发货」（按钮可能已禁用或抽屉未打开）", report: snap2 };

  const targetIds = params.targetOrderIds.map((s) => s.trim()).filter(Boolean);
  submitBtn.click();
  let drawerClosedAt: number | null = null;
  const outcome = await pollUntil<{ submitted: boolean; ambiguous?: boolean; reason: string }>(() => {
    const postAlerts = getVisibleBlockingModals();
    if (postAlerts.length > 0) return { submitted: false, ambiguous: true, reason: `点击下单后抖店返回异常提示（结果未确认，请人工核验是否已生成运单防重发）：${postAlerts[0]}` };
    if (hasVisibleSubmitSuccessToast()) return { submitted: true, reason: "双快照 5 重数学锁全绿，已观察到抖店下单成功提示" };
    if (!findOpenOnlinePostDrawer()) {
      drawerClosedAt ??= Date.now();
      if (isDoudianLoginRedirect() || classifyPageUrl(location.href) !== "online_post") return { submitted: false, ambiguous: true, reason: "点击下单后页面发生跳转或登录失效，提交结果待人工核验防重发" };
      if (Date.now() - drawerClosedAt < 600 || hasVisibleTableLoadingSpinner()) return null;
      const remainingIds = new Set(visibleRows().flatMap((tr) => extractOrderIdsFromText(tr.textContent ?? "")));
      if (targetIds.length > 0 && targetIds.every((id) => !remainingIds.has(id))) return { submitted: true, reason: "双快照 5 重数学锁全绿，抽屉已关闭且目标单已移出待寄件列表" };
    }
    return null;
  }, 5500, 250, true);
  if (outcome) return { ...outcome, report: snap2 };
  return { submitted: false, ambiguous: true, report: snap2, reason: drawerClosedAt !== null ? "抽屉已关闭但 5.5 秒内未观察到成功提示且目标单仍在待寄件列表，提交结果待人工核验防重发" : "点击下单后 5.5 秒内未观察到抽屉关闭或成功提示，提交结果待人工核验（未标已发）" };
}

export async function handleSwitchOnlinePostTab(target: "pending" | "shipped") {
  const pattern = target === "shipped" ? /^已寄件/ : /^待寄件/;
  for (const el of document.querySelectorAll<HTMLElement>('[role="tab"], [class*="-tabs-tab"], button')) {
    if (!isVisible(el)) continue;
    const text = normText(el, true);
    if (!pattern.test(text)) continue;
    if (el.getAttribute("aria-selected") !== "true" && !/active/.test(el.className)) { el.click(); await domSleep(900); await handleWaitReady({ expectedKind: "online_post", timeoutMs: 2500 }); }
    return { switched: true, label: text };
  }
  return { switched: false, label: target === "shipped" ? "已寄件" : "待寄件" };
}
async function collapseOnlinePostFilterIfExpanded(): Promise<void> {
  const btn = [...document.querySelectorAll<HTMLElement>("button, a, span, div")].find((el) => isVisible(el) && !el.closest("tbody, table, [role='dialog'], [class*='-modal'], [class*='drawer']") && el.children.length <= 2 && /^收起$/.test(normText(el, true)));
  if (btn) { btn.click(); await domSleep(200); }
}
async function waitForOnlinePostTableSettled(timeoutMs = 6500): Promise<void> {
  const settled = (): boolean => !hasVisibleTableLoadingSpinner() && (
    visibleRows().some((tr) => extractOrderIdsFromText(normText(tr)).length > 0) ||
    (!/共\s*([1-9]\d*)\s*条/.test(document.body?.innerText ?? "") && (EMPTY_STATE_RE.test(document.body?.innerText ?? "") || /共\s*0\s*条/.test(document.body?.innerText ?? "")))
  );
  if (!(await pollUntil(settled, timeoutMs, 250, true))) { document.querySelector<HTMLElement>("table, .arco-table, .ant-table, [class*='table-body']")?.scrollIntoView({ block: "center" }); await pollUntil(settled, 2500, 250, true); }
}

export async function handleScrapeShippedWaybills(params?: { maxPages?: number; orderIds?: string[] }) {
  const filterIds = filterValidOrderIds(params?.orderIds), nextVal = filterIds.join(",");
  const inp = findVisibleInput(/多个单号|订单号|运单号/, { includeTextarea: true });
  if (inp && (inp.value.trim() !== nextVal || filterIds.length > 0)) setReactInputValue(inp, nextVal);
  const searchBtn = findClickableButtonByText([/^查询$/, /^搜索$/]);
  if (searchBtn) { searchBtn.click(); await domSleep(300); await pollUntil(() => !hasVisibleTableLoadingSpinner(), 4500, 250, true); await waitForOnlinePostTableSettled(4500); await domSleep(250); }
  await collapseOnlinePostFilterIfExpanded();
  const collected = await collectAcrossPages<ScrapedShippedRow>({
    expectedKind: "online_post", maxPages: filterIds.length > 0 ? 1 : (params?.maxPages ?? 5), scrollVirtualRows: true,
    scrapePage: () => {
      const colAction = tableColumnFinder()(["操作"]);
      const items: ScrapedShippedRow[] = [], keys: string[] = [], fpParts: string[] = [], rowTimestampsMs: number[] = [];
      for (const tr of visibleRows()) {
        const tds = rowCells(tr), fullText = tds.join(" | "), orderIds = extractOrderIdsFromText(fullText);
        if (!orderIds.length) continue;
        const rk = (tr.getAttribute("data-row-key") ?? "").trim();
        if (fpParts.length < 12) fpParts.push(rk || orderIds[0]!);
        const statusTextNoActions = colAction >= 0 ? tds.filter((_, idx) => idx !== colAction).join(" | ") : fullText;
        if (isCancelledShippedWaybillText(statusTextNoActions)) continue;
        const trackingNo = extractCleanTrackingNo(rk || fullText, orderIds) || extractCleanTrackingNo(fullText, orderIds);
        if (!trackingNo) continue;
        const carrierLabel = /(中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)[^\s|（(]*/.exec(fullText)?.[0], statusText = /(已签收|已揽收|运输中|派送中|待揽收)/.exec(fullText)?.[1];
        const pickedUpAtText = /揽[件收]时间[：:\s]*(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)/.exec(fullText)?.[1];
        const pickedUpAtMs = parseCstDateTimeMs(pickedUpAtText) ?? (statusText && /^(已揽收|运输中|派送中|已签收)$/.test(statusText) ? Date.now() : undefined);
        if (pickedUpAtMs !== undefined) rowTimestampsMs.push(pickedUpAtMs);
        items.push({ trackingNo, externalOrderIds: orderIds, carrierLabel, carrierCode: normalizeCarrierCode(carrierLabel), ...extractCourierMetaFromShippedRowText(fullText), ...(statusText ? { statusText } : {}), ...(pickedUpAtText ? { pickedUpAtText } : {}), ...(pickedUpAtMs !== undefined ? { pickedUpAtMs } : {}), ...(statusText === "已签收" ? { signedAtMs: Date.now() } : {}) });
        keys.push(`${trackingNo}|${orderIds.join(",")}`);
      }
      return { items, keys, fingerprint: fpParts.join("|"), rowTimestampsMs };
    },
  });
  return { rows: collected.items, pageKind: classifyPageUrl(location.href) };
}

async function ensureOnlinePostColumnsVisible(): Promise<void> {
  if (onlinePostColumnsConfigured) return;
  const col = tableColumnFinder(), sample = visibleRows().slice(0, 3);
  const missingSku = sample.length > 0 && sample.every((tr) => extractAllSkuCodesFromOrderRowText(normText(tr)).length === 0);
  onlinePostColumnsConfigured = true;
  if (col(["订单/售后状态", "售后状态", "订单状态"]) >= 0 && col(["发货剩余时间/下单时间", "承诺发货"]) >= 0 && col(["商家收入金额", "实付金额"]) >= 0 && !missingSku) return;
  const cfgBtn = findClickableButtonByText([/^表格配置$/, /^自定义列$/, /^列配置$/])
    ?? [...document.querySelectorAll<HTMLElement>("button, a, span, div")].find((el) => isVisible(el) && el.children.length <= 2 && /^(表格配置|自定义列)$/.test(normText(el, true)));
  if (!cfgBtn) return;
  cfgBtn.click();
  const panel = await waitForDialog((el) => /商家编码|表格配置|订单\/售后状态|发货剩余时间/.test(normText(el)), 2000, `${MODAL_SEL}, [class*="popover"], [class*="drawer"]`);
  if (!panel) return;
  let toggled = 0;
  for (const label of panel.querySelectorAll<HTMLElement>('label, [class*="checkbox-wrapper"], [role="checkbox"]')) {
    if (!isVisible(label) || !ONLINE_POST_REQUIRED_COL_LABELS.some((req) => normText(label, true).includes(req))) continue;
    const cb = label.matches('input[type="checkbox"]') ? (label as HTMLInputElement) : label.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!(cb ? cb.checked : label.getAttribute("aria-checked") === "true" || /checked/.test(label.className)) && !cb?.disabled) { (cb ?? label).click(); toggled++; await domSleep(100); }
  }
  const saveBtn = toggled > 0 ? findClickableButtonByText([/^确定$/, /^保存$/, /^应用$/], panel) : null;
  if (saveBtn) { saveBtn.click(); await pollUntil(() => !isVisible(panel), 2500, 200, true); await pollUntil(() => !hasVisibleTableLoadingSpinner(), 3500, 200, true); await domSleep(300); }
  else await closeDialogModal(panel, 200);
}

export type OnlinePostScrapedOrderRow = ScrapedOrderDomRow & { parentExternalOrderId?: string };

const extractQty = (raw: string): number | null => {
  const m = ONLINE_POST_QTY_RE.exec(raw), n = Number.parseInt(m?.[1] ?? m?.[2] ?? m?.[3] ?? m?.[4] ?? "", 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

function tryParseMultiSkuSubs(extId: string, allSkus: readonly string[], subItemTexts: readonly string[], totalQty: number | null) {
  if (subItemTexts.length < 2) return null;
  const parsed: Array<{ externalOrderId: string; skuCode: string; qty: number; paidFen?: number }> = [], seenSubIds = new Set<string>(), coveredSkus = new Set<string>();
  for (const seg of subItemTexts) {
    const skus = extractAllSkuCodesFromOrderRowText(seg);
    if (skus.length !== 1) continue;
    const subId = /商品单ID[：:\s]*(\d{18,22})(?!\d)/.exec(seg)?.[1] ?? extractOrderIdsFromText(seg).find((id) => id !== extId), qty = extractQty(seg);
    if (!subId || seenSubIds.has(subId) || qty === null) return null;
    const paidFen = parseMoneyFen(seg) ?? undefined;
    seenSubIds.add(subId); coveredSkus.add(skus[0]!);
    parsed.push({ externalOrderId: subId, skuCode: skus[0]!, qty, ...(paidFen !== undefined ? { paidFen } : {}) });
  }
  return parsed.length >= 2 && allSkus.every((s) => coveredSkus.has(s)) && (totalQty === null || parsed.reduce((acc, it) => acc + it.qty, 0) === totalQty) ? parsed : null;
}

export function parseOnlinePostRowItems(input: {
  extId: string; goodsCell: string; subItemTexts?: readonly string[]; totalCell: string; amountCell: string;
  recvCell: string; noteCell: string; timeCell: string; fullText: string; nowMs: number;
}): { items: OnlinePostScrapedOrderRow[]; warnings: string[]; orderTs?: number } {
  const { extId, goodsCell, totalCell, amountCell, recvCell, noteCell, timeCell, fullText, nowMs } = input;
  const warnings: string[] = [], goodsSkus = extractAllSkuCodesFromOrderRowText(goodsCell);
  const allSkus = goodsSkus.length ? goodsSkus : extractAllSkuCodesFromOrderRowText(fullText);
  if (!allSkus.length) warnings.push(`待寄件订单 ${extId} 未露出商家编码（建议在「表格配置」勾选商家编码）`);

  const totalQty = extractQty(totalCell), paidFen = parseMoneyFen(amountCell || totalCell || fullText) ?? 0;
  const pc = PROV_CITY_RE.exec(recvCell) ?? PROV_CITY_RE.exec(fullText), riskTags = extractDoudianOrderTags(fullText);
  const cleanNote = noteCell.replace(/暂无备注|暂无留言|添加备注|编辑备注|备注|留言|暂无|—|--|-/g, "").replace(/^\s*无\s*$/, "").replace(/\s+/g, " ").trim() || undefined;
  const promisedShipDeadlineAt = parsePromisedShipDeadlineMs(timeCell, nowMs), orderTs = parseCstDateTimeMs(timeCell);
  const mkRow = (over: Partial<OnlinePostScrapedOrderRow> & Pick<OnlinePostScrapedOrderRow, "externalOrderId" | "skuCode" | "qty">): OnlinePostScrapedOrderRow => ({
    paidFen, province: pc?.[1] ? normalizeProvinceName(pc[1]) : "", city: pc?.[2] ?? "",
    maskedName: extractMaskedBuyerNameFromOrderRowText(recvCell, extId), maskedPhone: /(1\d{2}\*{4}\d{4}|1\*{6,10})/.exec(recvCell)?.[1] ?? `000****${extId.slice(-4)}`,
    ...(promisedShipDeadlineAt !== undefined ? { promisedShipDeadlineAt } : {}), rawText: fullText.slice(0, 160),
    ...(riskTags.length ? { doudianRiskTags: riskTags } : {}), ...(cleanNote ? { buyerNote: cleanNote } : {}), ...over,
  });

  if (allSkus.length > 1) {
    const cands = input.subItemTexts && input.subItemTexts.length >= 2 ? input.subItemTexts : goodsCell.split(/\n+|\s*[|｜;；]\s*/).map((s) => s.trim()).filter((s) => extractAllSkuCodesFromOrderRowText(s).length > 0);
    const subs = tryParseMultiSkuSubs(extId, allSkus, cands, totalQty);
    if (subs) return { items: subs.map((s, i) => mkRow({ externalOrderId: s.externalOrderId, parentExternalOrderId: extId, skuCode: s.skuCode, qty: s.qty, paidFen: s.paidFen ?? (i === 0 ? paidFen : 0) })), warnings, orderTs };
    const firstSubQty = cands.length >= 2 ? extractQty(cands[0]!) : null, safeQty = firstSubQty !== null && (totalQty === null || firstSubQty < totalQty) ? firstSubQty : 1;
    const multiNote = `${MULTI_SKU_RISK_TAG}（${allSkus.join("、")}${totalQty ? `，共${totalQty}件` : ""}）`;
    warnings.push(`待寄件订单 ${extId} 含多SKU合单（${allSkus.join("、")}），已标风险转人工核对，未将总件数归入首款`);
    return { items: [mkRow({ externalOrderId: extId, skuCode: allSkus[0]!, qty: safeQty, doudianRiskTags: [...new Set([...riskTags, MULTI_SKU_RISK_TAG])], buyerNote: cleanNote ? `${cleanNote}；${multiNote}` : multiNote })], warnings, orderTs };
  }
  return { items: [mkRow({ externalOrderId: extId, skuCode: allSkus[0] ?? "", qty: totalQty ?? extractQty(goodsCell) ?? 1 })], warnings, orderTs };
}

export async function handleScrapeOnlinePostPending(params?: { maxPages?: number }) {
  if (isDoudianLoginRedirect()) return { rows: [], warnings: ["登录已失效"], completeness: { ...readPageCompletenessSignals(), blockingAlerts: ["登录已失效"], pagesScraped: 0 } };
  await handleSwitchOnlinePostTab("pending"); await closeOpenOnlinePostDrawer(300); handleCloseBenignPopups();
  const orderInput = findOrderIdInput();
  if (orderInput?.value.trim()) setReactInputValue(orderInput, "");
  await ensureNoAftersaleFilterOnOnlinePost();
  const qBtn = findClickableButtonByText([/^查询$/, /^搜索$/]);
  if (qBtn) { qBtn.click(); await domSleep(350); }
  await collapseOnlinePostFilterIfExpanded(); await waitForOnlinePostTableSettled(6500); await ensureOnlinePostColumnsVisible();

  const nowMs = Date.now();
  const collected = await collectAcrossPages<OnlinePostScrapedOrderRow>({
    expectedKind: "online_post", maxPages: params?.maxPages ?? 3, scrollVirtualRows: true,
    scrapePage: () => {
      const col = tableColumnFinder();
      const [colRecv, colNote, colTotal, colGoods, colStatus, colTime, colAmount] = [
        col(["收货信息"]), col(["留言/备注", "买家留言", "备注"]), col(["合计"]), col(["商品信息"]),
        col(["订单/售后状态", "售后状态", "订单状态"]), col(["发货剩余时间/下单时间", "承诺发货"]), col(["商家收入金额", "实付金额"]),
      ] as const;
      const items: OnlinePostScrapedOrderRow[] = [], keys: string[] = [], warnings: string[] = [], rowTimestampsMs: number[] = [], rowIndexByExtId = new Map<string, number>();
      for (const tr of visibleRows()) {
        const tdEls = [...tr.querySelectorAll<HTMLTableCellElement>("td")], tds = tdEls.map((td) => normText(td)), fullText = tds.join(" | ");
        const extId = rowOrderIds(tr, fullText)[0];
        if (!extId || ROW_REFUND_RISK_RE.test(colStatus >= 0 ? (tds[colStatus] ?? "") : "")) continue;
        const goodsTd = colGoods >= 0 ? tdEls[colGoods] : undefined;
        const subItemTexts = goodsTd ? [...goodsTd.querySelectorAll<HTMLElement>('[class*="goods"], [class*="item"], [class*="product"], li')]
          .filter((el) => !el.parentElement?.closest('[class*="goods"], [class*="item"], [class*="product"], li') || el.parentElement === goodsTd)
          .map((el) => normText(el)).filter((t) => extractAllSkuCodesFromOrderRowText(t).length > 0) : [];
        const parsed = parseOnlinePostRowItems({
          extId, subItemTexts, fullText, nowMs,
          goodsCell: colGoods >= 0 ? (tds[colGoods] ?? fullText) : fullText, recvCell: colRecv >= 0 ? (tds[colRecv] ?? fullText) : fullText,
          noteCell: colNote >= 0 ? (tds[colNote] ?? "") : "", timeCell: colTime >= 0 ? (tds[colTime] ?? fullText) : fullText,
          amountCell: colAmount >= 0 ? (tds[colAmount] ?? "") : "", totalCell: colTotal >= 0 ? (tds[colTotal] ?? "") : "",
        });
        if (parsed.orderTs !== undefined) rowTimestampsMs.push(parsed.orderTs);
        warnings.push(...parsed.warnings);
        for (const row of parsed.items) {
          const prevIdx = rowIndexByExtId.get(row.externalOrderId);
          if (prevIdx !== undefined) {
            const ex = items[prevIdx]!;
            if (row.skuCode && ex.skuCode && row.skuCode !== ex.skuCode) {
              const skus = [ex.skuCode, row.skuCode], mn = `${MULTI_SKU_RISK_TAG}（${skus.join("、")}）`;
              ex.doudianRiskTags = [...new Set([...(ex.doudianRiskTags ?? []), MULTI_SKU_RISK_TAG])];
              ex.buyerNote = ex.buyerNote?.includes(MULTI_SKU_RISK_TAG) ? ex.buyerNote : (ex.buyerNote ? `${ex.buyerNote}；${mn}` : mn);
              if (ex.qty > 1) ex.qty = 1;
              warnings.push(`待寄件订单 ${row.externalOrderId} 含多行多SKU（${skus.join("、")}），已标风险转人工核对`);
            }
            continue;
          }
          rowIndexByExtId.set(row.externalOrderId, items.length); items.push(row); keys.push(row.externalOrderId);
        }
      }
      return { items, keys, rowTimestampsMs, warnings };
    },
  });
  return { rows: collected.items, warnings: collected.warnings, completeness: { ...collected.completeness, activeFilterLabel: "在线寄件·待寄件(无售后)" } };
}

export async function handleCancelUnpickedWaybill(params: { externalOrderId: string; trackingNo: string }) {
  await handleSwitchOnlinePostTab("shipped");
  const inp = findVisibleInput(/多个单号|订单号|运单号/, { includeTextarea: true });
  if (inp) await fillSearchAndWait(inp, params.externalOrderId, { spinnerTimeoutMs: 4000, postWaitMs: 350 });
  const targetRow = visibleRows().find((tr) => { const t = normText(tr); return t.includes(params.externalOrderId) && (!params.trackingNo || t.includes(params.trackingNo)); });
  if (!targetRow) return { cancelled: false, reason: `未在「已寄件」找到订单 ${params.externalOrderId}` };
  const rowTxt = normText(targetRow);
  if (isCancelledShippedWaybillText(rowTxt)) return { cancelled: true, alreadyCancelled: true, reason: "该运单已处于商家取消状态" };
  if (/已揽收|运输中|派送中|已签收/.test(rowTxt)) return { cancelled: false, reason: "快递员已扫描揽收，禁止自动取消寄件" };
  if (!/待揽收/.test(rowTxt)) return { cancelled: false, reason: `运单非「待揽收」态，已安全拦停（${rowTxt.slice(0, 60)}）` };
  const cancelBtn = findClickableButtonByText([/^取消寄件$/, /^取消取件$/], targetRow);
  if (!cancelBtn) return { cancelled: false, reason: "当前行未找到「取消寄件」按钮" };
  cancelBtn.click(); await domSleep(600);
  const modal = await waitForDialog(undefined, 2000);
  if (modal) findClickableButtonByText([/^确定$/, /^确认$/, /^确认取消$/, /^取消寄件$/], modal)?.click();
  const confirmed = await pollUntil(() => { const r = visibleRows().find((tr) => normText(tr).includes(params.externalOrderId)); return Boolean(r && isCancelledShippedWaybillText(normText(r))); }, 6000, 300, true);
  return confirmed ? { cancelled: true, reason: "已自动取消未揽收寄件（预扣 ¥3.50 自动退回）" } : { cancelled: false, reason: "点击取消寄件后 6 秒内未观察到状态转为商家取消" };
}

export async function handleCancelAndReshipOrder(params: DispatchGatePayload & { externalOrderId: string; trackingNo: string; doudianAddressAlias: string; armedByMode: "confirm_countdown" | "full_auto" }) {
  const cancelRes = await handleCancelUnpickedWaybill({ externalOrderId: params.externalOrderId, trackingNo: params.trackingNo });
  if (!cancelRes.cancelled) return { reshipped: false, reason: `自动取消旧单失败：${cancelRes.reason}` };
  const fromRow = (r: ScrapedShippedRow, reason: string, fbCode?: string) => ({ reshipped: true, reason, newTrackingNo: r.trackingNo, newCarrierCode: r.carrierCode || fbCode, courierName: r.courierName, courierPhone: r.courierPhone, stationPhone: r.stationPhone });
  const findNewWaybill = async () => (await handleScrapeShippedWaybills({ maxPages: 1, orderIds: [params.externalOrderId] })).rows.find((r) => r.externalOrderIds.includes(params.externalOrderId) && r.trackingNo && r.trackingNo !== params.trackingNo);
  const existing = await findNewWaybill();
  if (existing) return fromRow(existing, `检测到已有新有效运单 ${existing.trackingNo}，跳过重复点击重新寄件`);

  const targetRow = visibleRows().find((tr) => normText(tr).includes(params.externalOrderId)), reshipBtn = targetRow ? findClickableButtonByText([/^重新寄件$/], targetRow) : null;
  if (!reshipBtn) return { reshipped: false, reason: "旧单已取消，但未找到「重新寄件」按钮" };
  reshipBtn.click();
  const drawer = await pollUntil(() => findOpenOnlinePostDrawer(), 4500, 300, true);
  if (!drawer) return { reshipped: false, reason: "点击「重新寄件」后未打开寄件抽屉" };

  const { best } = await waitAndPickBestCarrier(params, 3500);
  if (!best) { findClickableButtonByText([/^取消$/], drawer)?.click(); return { reshipped: false, reason: "无可用替代快递商（已排除爽约/拉黑快递）" }; }
  await handleSelectCarrier(best.carrierName); await domSleep(450);

  const selectedAddr = normText(findSenderAddressSelector(drawer)), matched = matchesWeaverAddressOption(selectedAddr, params.weaverNo);
  const submitRes = await handleVerifyAndSubmitDispatch({ ...params, targetOrderIds: [params.externalOrderId], verifiedUniqueAddressCount: matched ? 1 : 0, matchedAddressOptions: matched ? [selectedAddr] : [] });
  if (!submitRes.submitted) return { reshipped: false, reason: `重约提交未通过安全门禁：${submitRes.reason}` };

  for (let i = 0; i < 4; i++) {
    await domSleep(i === 0 ? 1500 : 2500);
    const fresh = await findNewWaybill();
    if (fresh) return fromRow(fresh, `已自动换发 ${fresh.carrierLabel || fresh.carrierCode || best.carrierName}`, best.carrierCode);
  }
  return { reshipped: true, waybillPending: true, newCarrierCode: best.carrierCode, reason: "重约已提交，新运单号将在下周期自动补回传" };
}

export async function handleApplyInternalFlags(params: { orderIds: string[]; flagColor: "yellow" | "red" | "green" }) {
  const ids = [...new Set(params.orderIds.map((s) => s.trim()).filter(Boolean))];
  if (!ids.length) return { applied: true, count: 0, matchedOrderIds: [], reason: "空列表" };
  const fail = (reason: string) => ({ applied: false, count: 0, matchedOrderIds: [] as string[], reason });
  await handleSwitchOnlinePostTab("pending");
  const orderInput = findOrderIdInput();
  if (!orderInput) return fail("未找到待寄件单号框");
  await fillSearchAndWait(orderInput, ids.join(","), { spinnerTimeoutMs: 4000, postWaitMs: 300 });

  const targetSet = new Set(ids), matchedOrderIds = new Set<string>();
  await selectOrderRowsInTable(targetSet, (_tr, _txt, matched, cb) => {
    if (cb && !cb.disabled) { if (!cb.checked) cb.click(); matched.forEach((id) => matchedOrderIds.add(id)); }
  }, () => matchedOrderIds.size >= targetSet.size);
  if (!matchedOrderIds.size) return fail("待寄件未命中目标单号");
  const memoBtn = findClickableButtonByText([/^批量备注$/]);
  if (!memoBtn) return fail("未找到批量备注按钮");
  memoBtn.click();
  const dlg = await waitForDialog(undefined, 2000);
  if (!dlg) return fail("批量备注弹窗未打开");

  const idxMap = { red: 1, yellow: 2, green: 3 }, labelRe = params.flagColor === "red" ? /红/ : params.flagColor === "yellow" ? /黄/ : /绿/;
  const isFlag = (el: HTMLElement) => isVisible(el) && !el.closest("textarea, button") && /订单标记/.test(normText(el.closest('[class*="form-item"], div')?.parentElement ?? dlg));
  const native = [...dlg.querySelectorAll<HTMLElement>('input[type="radio"], [role="radio"]')].filter(isFlag);
  const radios = native.length ? native : [...dlg.querySelectorAll<HTMLElement>('[class*="flag"], [class*="star"]')].filter((el) => isFlag(el) && !el.parentElement?.closest('[class*="flag"], [class*="star"]'));
  const target = radios.find((r) => labelRe.test(normText(r.closest("label") ?? r))) ?? radios[idxMap[params.flagColor]] ?? radios[0];
  if (!target) { findClickableButtonByText([/^取消$/], dlg)?.click(); return fail("未定位到旗帜颜色选项"); }
  target.click(); await domSleep(250);
  const saveBtn = findClickableButtonByText([/^保存$/, /^确定$/], dlg);
  if (!saveBtn) return fail("未找到保存按钮");
  saveBtn.click();
  await pollUntil(() => !isVisible(dlg), 3000, 200, true);
  clearUnwantedTableSelections(new Set(), true);
  return { applied: true, count: matchedOrderIds.size, matchedOrderIds: [...matchedOrderIds], reason: `已同步 ${matchedOrderIds.size} 单内部旗帜（${params.flagColor}）` };
}
