import {
  classifyAftersaleStatusText, classifyPageUrl, extractActiveParcelAnomalies, extractAftersaleOrderIdsFromRowText,
  extractMaskedBuyerNameFromOrderRowText, extractOrderIdsFromText, extractSkuCodeFromOrderRowText, extractWeaverShortCode,
  isCancelledShippedWaybillText, matchesWeaverAddressOption, normalizeCarrierCode, normalizeProvinceName, parseCstDateTimeMs,
  parseYuanTextToFen, validateNewAddressForm,
} from "../core/extractors.ts";
import type {
  ScrapedAddressRow, ScrapedAftersaleDomRow, ScrapedBillDomRow, ScrapedGoodsStockRow,
  ScrapedOrderDomRow, ScrapedShippedRow, ShopSwitchSnapshot,
} from "../core/types.ts";
import {
  PROV_CITY_RE, advanceToNextPage, clickTabElement, closeDialogModal, collectAcrossPages, domSleep,
  extractCleanTrackingNo, extractNewestTimestampMs, fillSearchAndWait, filterValidOrderIds, findClickableButtonByText,
  findVisibleDialog, findVisibleInput, handleWaitReady, hasVisibleTableLoadingSpinner, isDoudianLoginRedirect,
  isEditableInput, isTabElementActive, isVisible, normText, parseCountNumber, parseMoneyFen, pollUntil,
  readActivePaginationNumber, readListTotalCountText, readPageCompletenessSignals, rowCells, setReactInputValue,
  tableColumnFinder, visibleRows, waitForDialog,
} from "./domPrimitives.ts";

const NON_SHIPPABLE_ORDER_STATUS_RE = /已关闭|交易关闭|已完成|交易成功|待支付|等待买家付款|已取消|已发货|部分发货|退款成功|退款中|售后中|售后处理中|退货中/;
const ORDER_QTY_RE = /(?:×\s*(\d{1,3})|共\s*(\d{1,3})\s*件|数量[：:\s]*(\d{1,3})|(?:^|[\s\]】)）|])x\s*(\d{1,3}))(?!\d)/i;
const FIRST_TS_RE = /20\d{2}[-/]\d{1,2}[-/]\d{1,2}(?:\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)?/;
const AFTERSALE_CONFIRMED_STAGE_RE = /(待平台处理|待平台介入|平台介入中|客服介入中|仲裁中|待买家退货|待买家寄回|等待买家退货|退货中|待退货|待收货|待商家收货|等待商家收货|换货中|补发中|退款中)/;
const STOCK_COL_PATS = ["总库存", "库存", "可售"];

function findOrderListTabElement(target: "pending_ship" | "all"): HTMLElement | null {
  const key = target === "pending_ship" ? "stock_up" : "all";
  const direct = document.querySelector<HTMLElement>(`[data-node-key="${key}"], [id$="-tab-${key}"]`);
  if (direct && isVisible(direct)) return direct.closest<HTMLElement>('[data-node-key], [class*="-tabs-tab"]') ?? direct;
  const pattern = target === "pending_ship" ? /^待发货(?:[\(（]?[\d,]+[\)）]?)?$/ : /^全部(?:订单)?(?:[\(（]?[\d,]+[\)）]?)?$/;
  let fallback: HTMLElement | null = null;
  for (const el of document.querySelectorAll<HTMLElement>('[role="tab"], [class*="-tabs-tab"], [class*="tabs-tab"], [class*="tab-item"], [class*="tabItem"], button, a, li, div, span')) {
    if (!isVisible(el) || el.closest("tbody, table") || el.children.length > 4) continue;
    const r = el.getBoundingClientRect();
    if (r.top < 80 || r.top > 520 || r.height > 70 || r.width > 240 || r.width < 28 || !pattern.test(normText(el, true))) continue;
    const host = el.closest<HTMLElement>('[class*="-tabs-tab"], [role="tab"], [class*="tab-item"], [class*="tabItem"], button, a');
    if (host && isVisible(host) && !host.closest("tbody, table") && pattern.test(normText(host, true))) return host;
    fallback ??= el;
  }
  return fallback;
}

export async function switchOrderListFilterTab(target: "pending_ship" | "all") {
  const found = await pollUntil<HTMLElement | "auth">(() => {
    if (isDoudianLoginRedirect()) return "auth";
    const el = findOrderListTabElement(target);
    return el && (!hasVisibleTableLoadingSpinner() || readListTotalCountText()) ? el : null;
  }, 5000, 300);
  if (found === "auth") return { switched: false, confirmed: false, label: "登录已失效" };
  if (!found) return { switched: false, confirmed: false, label: target === "pending_ship" ? "待发货" : "全部订单" };
  await domSleep(600);
  const matched = findOrderListTabElement(target) ?? found, label = normText(matched, true);
  const expectedCount = parseCountNumber(label), startTotal = readListTotalCountText(), startNum = parseCountNumber(startTotal);
  if (isTabElementActive(matched) && (expectedCount === null || startNum === null || startNum <= expectedCount + 5)) return { switched: true, confirmed: true, label: startTotal ? `${label}·${startTotal}` : label };
  const prevFirstIds = extractOrderIdsFromText(document.body?.innerText ?? "").slice(0, 6).join(","), waitStart = Date.now();
  clickTabElement(matched);
  let retryCount = 0, becameActiveAt = 0;
  const confirmed = Boolean(await pollUntil(() => {
    const fresh = findOrderListTabElement(target) ?? matched, spinning = hasVisibleTableLoadingSpinner();
    if (!isTabElementActive(fresh)) {
      if (retryCount < 2 && Date.now() - waitStart >= (retryCount + 1) * 1400) { retryCount++; clickTabElement(fresh); }
      return false;
    }
    becameActiveAt ||= Date.now();
    const curTotal = readListTotalCountText(), curNum = parseCountNumber(curTotal), body = document.body?.innerText ?? "";
    const empty = /暂无数据|暂无订单|没有找到|无记录/.test(body);
    const aligned = expectedCount === null || (expectedCount === 0 && (empty || curNum === 0)) || (curNum !== null && curNum <= expectedCount + 5);
    const changed = (startTotal && curTotal && curTotal !== startTotal) || (prevFirstIds && extractOrderIdsFromText(body).slice(0, 6).join(",") !== prevFirstIds) || empty;
    if (!spinning && aligned && (changed || Date.now() - becameActiveAt >= 1200)) return true;
    if (!spinning && !aligned && retryCount < 2 && Date.now() - becameActiveAt >= 1500) {
      retryCount++; (findClickableButtonByText([/^查询$/]) ?? { click: () => clickTabElement(fresh) }).click();
    }
    return false;
  }, 8000, 350, true));
  await domSleep(350); await handleWaitReady({ expectedKind: "order_list", timeoutMs: 3000 });
  const finalTab = findOrderListTabElement(target) ?? matched, finalTotal = readListTotalCountText(), ok = isTabElementActive(finalTab) && confirmed;
  return { switched: ok, confirmed: ok, label: finalTotal ? `${normText(finalTab, true) || label}·${finalTotal}` : (normText(finalTab, true) || label) };
}

export async function handleScrapeOrdersDom(params?: { filterTab?: "pending_ship" | "all"; maxPages?: number }) {
  const filterTab = params?.filterTab ?? "pending_ship", tabRes = await switchOrderListFilterTab(filterTab);
  const collected = await collectAcrossPages<ScrapedOrderDomRow>({
    expectedKind: "order_list", maxPages: filterTab === "pending_ship" && !tabRes.confirmed ? 1 : (params?.maxPages ?? 15),
    scrapePage: () => {
      const items: ScrapedOrderDomRow[] = [], keys: string[] = [], warnings: string[] = [], rowTimestampsMs: number[] = [], grouped = new Map<string, string[]>();
      const cleanId = (raw: string) => raw.replace(/商品单ID[:：\s]*\d+/g, "").replace(/\d+天(?:极速退|无理由)/g, "");
      const addRow = (id: string | undefined, txt: string) => { if (id) grouped.set(id, [...(grouped.get(id) ?? []), txt]); };
      for (const tr of visibleRows(document, "tbody tr[data-row-key]")) {
        const txt = normText(tr);
        if (txt) addRow(/^(?:child)?(\d{18,22})$/.exec((tr.getAttribute("data-row-key") ?? "").trim())?.[1] ?? extractOrderIdsFromText(cleanId(txt))[0], txt);
      }
      if (!grouped.size) for (const n of document.querySelectorAll<HTMLElement>('[class*="order-card"], [class*="table-row"], tbody tr')) if (isVisible(n)) addRow(extractOrderIdsFromText(cleanId(normText(n)))[0], normText(n));
      for (const [extId, parts] of grouped.entries()) {
        const text = parts.join(" | ");
        if (filterTab === "pending_ship" && NON_SHIPPABLE_ORDER_STATUS_RE.test(text) && !/待发货/.test(text)) continue;
        const ts = extractNewestTimestampMs(text);
        if (ts !== null) rowTimestampsMs.push(ts);
        const skuCode = extractSkuCodeFromOrderRowText(text), qm = ORDER_QTY_RE.exec(text), qty = Number.parseInt(qm?.[1] ?? qm?.[2] ?? qm?.[3] ?? qm?.[4] ?? "1", 10), pc = PROV_CITY_RE.exec(text);
        if (!skuCode) warnings.push(`订单 ${extId} 页面未露出商家编码，请展开商品明细或在预览 JSON 中核对 skuCode`);
        items.push({
          externalOrderId: extId, skuCode, qty: Number.isSafeInteger(qty) && qty > 0 ? qty : 1,
          paidFen: parseMoneyFen(text) ?? 0, province: pc?.[1] ? normalizeProvinceName(pc[1]) : "", city: pc?.[2] ?? "",
          maskedName: extractMaskedBuyerNameFromOrderRowText(text, extId), maskedPhone: /(1\d{2}\*{4}\d{4}|1\*{6,10})/.exec(text)?.[1] ?? `000****${extId.slice(-4)}`, rawText: text.slice(0, 140),
        });
        keys.push(extId);
      }
      return { items, keys, rowTimestampsMs, warnings };
    },
  });
  return { rows: collected.items, warnings: collected.warnings, completeness: { ...collected.completeness, activeFilterLabel: tabRes.confirmed ? tabRes.label : `未确认切换（${tabRes.label}）` } };
}

function readRowTextWithoutActionButtons(tr: HTMLTableRowElement, excludeColIdx: number): string {
  const tds = [...tr.querySelectorAll<HTMLTableCellElement>("td")];
  if (!tds.length) return normText(tr);
  return tds.flatMap((td, i) => {
    if (i === excludeColIdx) return [];
    const clone = td.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('button, [role="button"]').forEach((b) => b.remove());
    const t = normText(clone);
    return t ? [t] : [];
  }).join(" | ");
}

export type CopilotAftersaleDomRow = ScrapedAftersaleDomRow & { stage: "pending_review" | "confirmed" };
export const classifyAftersaleStage = (refundStatus: "refunding" | "refunded", rawStatusText: string): "pending_review" | "confirmed" =>
  refundStatus === "refunded" || AFTERSALE_CONFIRMED_STAGE_RE.test(String(rawStatusText ?? "")) ? "confirmed" : "pending_review";

function scrapeAftersaleRowsOnCurrentPage(closedCollector?: Set<string>) {
  const col = tableColumnFinder(), [colStatus, colAction] = [col(["售后状态", "退款状态", "维权状态", "状态"]), col(["操作"])];
  const items: CopilotAftersaleDomRow[] = [], keys: string[] = [], fpParts: string[] = [], rowTimestampsMs: number[] = [];
  const itemIdxByOrderId = new Map<string, number>(), standaloneRows: HTMLTableRowElement[] = [];
  const pairedGroups = new Map<string, { parentRow?: HTMLTableRowElement; childRows: HTMLTableRowElement[]; orderIdsFromKeys: Set<string> }>();
  let skippedClosedCount = 0, unrecognizedStatusCount = 0;

  for (const tr of visibleRows()) {
    if (/empty-row|measure-row|placeholder/i.test(tr.className ?? "") || !normText(tr, true)) continue;
    const rk = (tr.getAttribute("data-row-key") ?? "").trim(), mParent = /^parent_(\d+)$/.exec(rk), mChild = /^child_(\d+)_(\d{18,22})$/.exec(rk);
    if (mParent || mChild) {
      const gid = (mParent ?? mChild)![1]!, g = pairedGroups.get(gid) ?? { childRows: [], orderIdsFromKeys: new Set<string>() };
      if (mParent) g.parentRow = tr; else { g.childRows.push(tr); g.orderIdsFromKeys.add(mChild![2]!); }
      pairedGroups.set(gid, g);
    } else standaloneRows.push(tr);
  }
  const processRecord = (orderIds: readonly string[], detailRow: HTMLTableRowElement, combinedText: string) => {
    if (!orderIds.length) return;
    const ts = extractNewestTimestampMs(combinedText);
    if (ts !== null) rowTimestampsMs.push(ts);
    for (const id of orderIds) if (fpParts.length < 12) fpParts.push(id);
    const dedicated = colStatus >= 0 ? (rowCells(detailRow)[colStatus] ?? "").trim() : "";
    const cls = dedicated ? classifyAftersaleStatusText(dedicated, { isFullRowText: false }) : classifyAftersaleStatusText(readRowTextWithoutActionButtons(detailRow, colAction), { isFullRowText: true });
    if (cls.status === "closed") { skippedClosedCount += orderIds.length; orderIds.forEach((id) => closedCollector?.add(id)); return; }
    if (cls.status === "unknown") { unrecognizedStatusCount += orderIds.length; return; }
    const stage = classifyAftersaleStage(cls.status, cls.rawStatusText), reason = /(?:申请原因|原因|理由)[：:\s]*([^|，,\s申请]{2,24})/.exec(combinedText)?.[1];
    for (const extId of orderIds) {
      const idx = itemIdxByOrderId.get(extId);
      if (idx !== undefined) {
        const prev = items[idx]!;
        if ((prev.refundStatus !== "refunded" && cls.status === "refunded") || (prev.stage !== "confirmed" && stage === "confirmed")) {
          items[idx] = { externalOrderId: extId, refundStatus: cls.status === "refunded" ? "refunded" : prev.refundStatus, stage: stage === "confirmed" ? "confirmed" : prev.stage, rawStatusText: cls.rawStatusText, ...(reason ? { reason } : prev.reason ? { reason: prev.reason } : {}) };
        }
        continue;
      }
      itemIdxByOrderId.set(extId, items.length);
      items.push({ externalOrderId: extId, refundStatus: cls.status, stage, rawStatusText: cls.rawStatusText, ...(reason ? { reason } : {}) });
      keys.push(extId);
    }
  };
  for (const g of pairedGroups.values()) {
    const pTxt = g.parentRow ? normText(g.parentRow) : "", allIds = [...new Set([...g.orderIdsFromKeys, ...extractAftersaleOrderIdsFromRowText(pTxt)])];
    if (g.childRows.length) for (const c of g.childRows) processRecord((/^child_\d+_(\d{18,22})$/.exec((c.getAttribute("data-row-key") ?? "").trim())?.[1] ? [/^child_\d+_(\d{18,22})$/.exec((c.getAttribute("data-row-key") ?? "").trim())![1]!] : allIds), c, `${pTxt} | ${normText(c)}`);
    else if (g.parentRow) processRecord(allIds, g.parentRow, pTxt);
  }
  for (const tr of standaloneRows) { const t = normText(tr); processRecord(extractAftersaleOrderIdsFromRowText(t), tr, t); }
  return { items, keys, fingerprint: fpParts.join("|"), rowTimestampsMs, skippedClosedCount, unrecognizedStatusCount };
}

async function collectAftersalesPageRange(maxPages: number, lookbackDays?: number, filterIdSet?: Set<string>) {
  const allClosedIds = new Set<string>();
  const collected = await collectAcrossPages<CopilotAftersaleDomRow>({ expectedKind: "aftersale_list", maxPages, ...(lookbackDays ? { lookbackDays } : {}), scrollVirtualRows: true, scrapePage: () => scrapeAftersaleRowsOnCurrentPage(allClosedIds) });
  const rows = filterIdSet ? collected.items.filter((r) => filterIdSet.has(r.externalOrderId)) : collected.items;
  const active = new Set(rows.map((r) => r.externalOrderId));
  return { rows, closedOrderIds: [...allClosedIds].filter((id) => (!filterIdSet || filterIdSet.has(id)) && !active.has(id)), completeness: collected.completeness };
}
export async function handleScrapeAftersalesDom(params?: { maxPages?: number; lookbackDays?: number }) {
  const findAllTab = () => [...document.querySelectorAll<HTMLElement>('[role="tab"], [class*="-tabs-tab"], [class*="tab-item"], [class*="tabItem"]')]
    .find((el) => isVisible(el) && !el.closest("tbody, table") && /^全部(?:售后|订单)?(?:[\(（]?[\d,]+[\)）]?)?$/.test(normText(el, true))) ?? null;
  const tab = await pollUntil(findAllTab, 1200, 250);
  if (tab && !isTabElementActive(tab)) { clickTabElement(tab); await pollUntil(() => isTabElementActive(findAllTab() ?? tab) && !hasVisibleTableLoadingSpinner(), 4500, 300, true); await domSleep(250); }
  return collectAftersalesPageRange(params?.maxPages ?? 15, params?.lookbackDays ?? 21);
}
export async function handleQueryAftersalesByOrders(params: { orderIds: string[]; maxPages?: number }) {
  const ids = [...new Set((params.orderIds ?? []).map((s) => s.trim()).filter(Boolean))];
  if (!ids.length) return { rows: [], closedOrderIds: [], queried: true, completeness: { ...readPageCompletenessSignals(), pagesScraped: 0, truncatedByMaxPages: false } };
  const orderInput = findVisibleInput(/批量查询|订单编号|订单号/, { preferContextRe: /订单/, fallbackIdx: 1 });
  const queried = orderInput ? await fillSearchAndWait(orderInput, ids.join((orderInput.getAttribute("placeholder") ?? "").includes("，") ? "，" : ","), { resetFirst: true, spinnerTimeoutMs: 4500, postWaitMs: 450 }) : false;
  const preSignals = readPageCompletenessSignals();
  if (preSignals.blockingAlerts.length > 0) return { rows: [], closedOrderIds: [], queried, completeness: { ...preSignals, pagesScraped: 1, truncatedByMaxPages: false } };
  return { ...(await collectAftersalesPageRange(params.maxPages ?? 3, undefined, new Set(ids))), queried };
}

export async function handleScrapeParcelCenterDom(params?: { maxPages?: number; lookbackDays?: number; orderIds?: string[] }) {
  const filterIds = filterValidOrderIds(params?.orderIds);
  if (filterIds.length) {
    const inp = findVisibleInput(/订单号|订单编号|多个|批量/, { includeTextarea: true, preferContextRe: /订单/ });
    if (inp) await fillSearchAndWait(inp, filterIds.join(","), { preWaitMs: 300, spinnerTimeoutMs: 4500, postWaitMs: 350 });
  }
  const collected = await collectAcrossPages<ScrapedShippedRow>({
    expectedKind: "parcel_center", maxPages: filterIds.length ? 2 : (params?.maxPages ?? 10), lookbackDays: filterIds.length ? undefined : (params?.lookbackDays ?? 21), scrollVirtualRows: true,
    scrapePage: () => {
      const col = tableColumnFinder();
      const [colTrack, colOrder, colCarrier, colStatus, colAnomaly, colDesc, colPickup, colSigned] = [
        col(["运单信息", "运单号"]), col(["订单/售后信息", "订单编号", "订单号"]), col(["物流商", "快递公司"]),
        col(["包裹状态"]), col(["异常信息", "异常类型", "当前异常"]), col(["异常说明"]), col(["揽件时间", "揽收时间"]), col(["签收时间"]),
      ] as const;
      const items: ScrapedShippedRow[] = [], keys: string[] = [], fpParts: string[] = [], rowTimestampsMs: number[] = [];
      for (const tr of visibleRows(document, "tbody tr")) {
        const tds = rowCells(tr);
        if (!tds.length) continue;
        const fullText = tds.join(" | "), orderIds = extractOrderIdsFromText(colOrder >= 0 ? (tds[colOrder] ?? fullText) : fullText);
        if (!orderIds.length) continue;
        const ts = extractNewestTimestampMs(fullText);
        if (ts !== null) rowTimestampsMs.push(ts);
        const rk = (tr.getAttribute("data-row-key") ?? "").trim(), rkComp = /^([a-z0-9]+)_([A-Z0-9-]{8,24})_\d+$/i.exec(rk), trackCell = colTrack >= 0 ? (tds[colTrack] ?? "") : "";
        const trackingNo = (rkComp?.[2] && !/^1[3-9]\d{9}$/.test(rkComp[2]) ? rkComp[2] : "") || extractCleanTrackingNo(/^([A-Z]{0,4}\d{9,20})/i.exec(trackCell.trim())?.[1] ?? "", orderIds) || extractCleanTrackingNo(trackCell || rk || fullText, orderIds);
        if (!trackingNo || isCancelledShippedWaybillText(fullText)) continue;
        const carrierLabel = (colCarrier >= 0 ? tds[colCarrier] : undefined) ?? /(中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)[^\s|已]*/.exec(trackCell || fullText)?.[0];
        const carrierCode = normalizeCarrierCode(carrierLabel) ?? normalizeCarrierCode(rkComp?.[1]);
        const statusText = (colStatus >= 0 ? tds[colStatus] : undefined) ?? /(已签收|已揽收|已发货|待揽收|派送中|运输中)/.exec(trackCell)?.[1];
        const pickedUpAtText = (colPickup >= 0 ? tds[colPickup] : undefined) || /揽[件收]时间[：:\s]*(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)/.exec(fullText)?.[1];
        const signedAtText = (colSigned >= 0 ? tds[colSigned] : undefined) || /签收时间[：:\s]*(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)/.exec(fullText)?.[1];
        const anomalyDesc = colDesc >= 0 ? tds[colDesc] : undefined, detected = extractActiveParcelAnomalies(colAnomaly >= 0 ? (tds[colAnomaly] ?? "") : "", fullText);
        items.push({
          trackingNo, externalOrderIds: orderIds, ...(carrierLabel ? { carrierLabel } : {}), ...(carrierCode ? { carrierCode } : {}), ...(statusText ? { statusText } : {}),
          ...(pickedUpAtText ? { pickedUpAtText, pickedUpAtMs: parseCstDateTimeMs(pickedUpAtText) } : {}), ...(signedAtText ? { signedAtText, signedAtMs: parseCstDateTimeMs(signedAtText) } : {}),
          ...(detected.length ? { anomalyTypes: detected } : {}), ...(anomalyDesc && anomalyDesc !== "-" ? { anomalyDesc } : {}),
        });
        keys.push([rk || trackingNo, orderIds.join(","), [...detected].sort().join("+"), pickedUpAtText ?? "", signedAtText ?? ""].join("|"));
        if (fpParts.length < 10) fpParts.push(rk || `${trackingNo}:${orderIds[0]}`);
      }
      return { items, keys, fingerprint: fpParts.join("|"), rowTimestampsMs };
    },
  });
  return { rows: collected.items, completeness: collected.completeness };
}

export async function handleScrapeShippingBillsDom(params?: { maxPages?: number; lookbackDays?: number }) {
  const collected = await collectAcrossPages<ScrapedBillDomRow>({
    expectedKind: "shipping_bill", maxPages: params?.maxPages ?? 10, lookbackDays: params?.lookbackDays ?? 21,
    scrapePage: () => {
      const col = tableColumnFinder();
      const [colTrack, colOrder, colAmount, colFeeType, colTime, colBillId] = [
        col(["运单号", "物流单号"]), col(["订单号", "订单编号"]), col(["结算金额", "实付金额", "金额"]),
        col(["费用类型", "业务类型", "费用名称", "费用项"]), col(["结算时间", "计费时间", "账单时间", "创建时间", "发生时间"]), col(["流水号", "账单号", "明细编号", "结算单号"]),
      ] as const;
      const items: ScrapedBillDomRow[] = [], keys: string[] = [], fpParts: string[] = [], rowTimestampsMs: number[] = [];
      for (const tr of visibleRows(document, "tbody tr")) {
        const tds = rowCells(tr);
        if (!tds.length) continue;
        const fullText = tds.join(" | "), ts = extractNewestTimestampMs(fullText);
        if (ts !== null) rowTimestampsMs.push(ts);
        const orderIds = extractOrderIdsFromText(colOrder >= 0 ? (tds[colOrder] ?? "") : fullText);
        const trackingNo = extractCleanTrackingNo(colTrack >= 0 ? (tds[colTrack] ?? "") : fullText, orderIds), amountFen = parseYuanTextToFen(colAmount >= 0 ? tds[colAmount] : "");
        if (!trackingNo || amountFen === null) continue;
        const feeType = colFeeType >= 0 && tds[colFeeType] ? tds[colFeeType] : undefined;
        const settlementTimestamp = (colTime >= 0 && tds[colTime] ? tds[colTime] : "") || (FIRST_TS_RE.exec(fullText)?.[0] ?? "");
        const billId = (colBillId >= 0 && tds[colBillId] ? tds[colBillId] : "") || (tr.getAttribute("data-row-key") ?? "").trim();
        items.push({ trackingNo, ...(orderIds[0] ? { externalOrderId: orderIds[0] } : {}), amountFen, ...(feeType ? { feeType } : {}), ...(settlementTimestamp ? { settlementTimestamp } : {}), ...(billId ? { billId } : {}) });
        keys.push(`${trackingNo}|${feeType ?? ""}|${amountFen}|${settlementTimestamp}|${billId}`);
        if (fpParts.length < 10) fpParts.push(billId || `${trackingNo}|${feeType ?? ""}|${amountFen}|${fullText.slice(0, 40)}`);
      }
      return { items, keys, fingerprint: fpParts.join("|"), rowTimestampsMs };
    },
  });
  return { rows: collected.items, completeness: collected.completeness };
}

async function openSwitchModal(btnPattern: RegExp) {
  const btn = findClickableButtonByText([btnPattern]);
  if (!btn) return null;
  btn.click();
  const modal = await waitForDialog((d) => Boolean(d.querySelector('[role="switch"]')), 1800), sw = modal?.querySelector<HTMLElement>('[role="switch"]') ?? null;
  return modal && sw ? { modal, sw } : null;
}
export async function handleAutoFixShopSwitches(): Promise<{ fixed: string[] }> {
  if (classifyPageUrl(location.href) !== "online_post") return { fixed: [] };
  const fixed: string[] = [];
  for (const [label, pat, desired] of [["合并寄件设置(已关)", /^合并寄件设置$/, false], ["自动发货设置(已开)", /^自动发货设置$/, true]] as const) {
    const opened = await openSwitchModal(pat);
    if (!opened) continue;
    const { modal, sw } = opened;
    if ((sw.getAttribute("aria-checked") === "true") !== desired) {
      sw.click(); await domSleep(250);
      const saveBtn = findClickableButtonByText([/^确定$/, /^保存$/], modal);
      if (saveBtn && (sw.getAttribute("aria-checked") === "true") === desired) { saveBtn.click(); await pollUntil(() => !isVisible(modal), 2500, 200, true); fixed.push(label); await domSleep(300); continue; }
    }
    await closeDialogModal(modal, 250);
  }
  return { fixed };
}
const findAddressSubtab = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="tab"], [class*="-tabs-tab"], button, a, div, span')].find((el) => isVisible(el) && !el.closest("tbody") && normText(el, true) === label && el.children.length <= 2) ?? null;
export async function handleFocusAddressSubtab(tabLabel: "发货地配置" | "地址列表") {
  const tab = await pollUntil(() => findAddressSubtab(tabLabel), 3000, 200);
  if (!tab) return { focused: false };
  clickTabElement(tab); await domSleep(300); return { focused: true };
}

export async function handleAuditShopSwitches(): Promise<ShopSwitchSnapshot> {
  const snap: ShopSwitchSnapshot = { autoMergeVisible: false, autoMergeEnabled: null, shipOriginText: "", autoShipVisible: false, autoShipEnabled: null, defaultReturnAddressText: "" };
  const pageKind = classifyPageUrl(location.href);
  if (pageKind === "online_post") {
    for (const [pat, isMerge] of [[/^合并寄件设置$/, true], [/^自动发货设置$/, false]] as const) {
      const opened = await openSwitchModal(pat);
      if (!opened) continue;
      const on = opened.sw.getAttribute("aria-checked") === "true";
      await closeDialogModal(opened.modal, 300);
      if (isMerge) { snap.autoMergeVisible = true; snap.autoMergeEnabled = on; } else { snap.autoShipVisible = true; snap.autoShipEnabled = on; }
    }
  } else {
    for (const sw of document.querySelectorAll<HTMLElement>('[role="switch"]')) {
      if (!isVisible(sw)) continue;
      const ctx = normText(sw.closest('[class*="modal"], [class*="form-item"], [class*="setting"], div') ?? sw.parentElement), on = sw.getAttribute("aria-checked") === "true";
      if (/自动合并|合并寄件/.test(ctx)) { snap.autoMergeVisible = true; snap.autoMergeEnabled = on; }
      else if (/自动发货/.test(ctx)) { snap.autoShipVisible = true; snap.autoShipEnabled = on; }
    }
  }
  for (const tr of visibleRows(document, "tbody tr")) { const f5 = rowCells(tr).slice(0, 5).join(" "); if (/默认退货/.test(f5)) { snap.defaultReturnAddressText = f5; break; } }
  const readOrigin = () => /店铺发货地规则[\s：:]*?(系统计算发货地|单一发货地|多发货地)/.exec((document.body?.innerText ?? "").replace(/\s+/g, " "))?.[1] ?? "";
  snap.shipOriginText = readOrigin();
  if (!snap.shipOriginText && pageKind === "address_list") {
    const originTab = findAddressSubtab("发货地配置");
    if (originTab) {
      clickTabElement(originTab); await pollUntil(() => Boolean(readOrigin()), 4500, 200, true); snap.shipOriginText = readOrigin();
      const addrTab = findAddressSubtab("地址列表"); if (addrTab) { clickTabElement(addrTab); await domSleep(300); }
    }
  }
  return snap;
}

const extractGoodsSku = (text: string): string => (/(?:商家编码|货号|编码)[：:\s]*([A-Za-z0-9_-]{3,40})/.exec(text) ?? /\b(TZ-[A-Z0-9-]+)\b/i.exec(text))?.[1] || extractSkuCodeFromOrderRowText(text);
const extractRowStockRaw = (tds: string[], colStock: number, text: string, allowAnyDigitCell = false): string | undefined =>
  /^(\d{1,6})(?!\d)/.exec((colStock >= 0 ? (tds[colStock] ?? "") : "").trim())?.[1] ?? /(?:总?库存|可售)[：:\s]*(\d{1,6})/.exec(text)?.[1] ?? (allowAnyDigitCell ? tds.find((c) => /^\d{1,5}$/.test(c)) : undefined);

export async function handleScrapeGoodsStock(params?: { maxPages?: number }) {
  const collected = await collectAcrossPages<ScrapedGoodsStockRow>({
    expectedKind: "goods_list", maxPages: params?.maxPages ?? 10,
    scrapePage: () => {
      const colStock = tableColumnFinder()(STOCK_COL_PATS), items: ScrapedGoodsStockRow[] = [], keys: string[] = [];
      for (const tr of visibleRows()) {
        const text = normText(tr), skuCode = extractGoodsSku(text);
        if (!skuCode) continue;
        const tds = rowCells(tr), raw = extractRowStockRaw(tds, colStock, text, true);
        if (!raw) continue;
        const shelfStock = Number.parseInt(raw, 10);
        items.push({ skuCode, title: (tds[1] || tds[0] || text).slice(0, 40), shelfStock });
        keys.push(`${skuCode.toUpperCase()}|${shelfStock}`);
      }
      return { items, keys, rowTimestampsMs: [] };
    },
  });
  return { rows: collected.items, completeness: collected.completeness };
}

function findGoodsRowBySku(cleanSku: string) {
  const colStock = tableColumnFinder()(STOCK_COL_PATS);
  for (const tr of visibleRows()) {
    const text = normText(tr);
    if (extractGoodsSku(text).toUpperCase() !== cleanSku) continue;
    const raw = extractRowStockRaw(rowCells(tr), colStock, text);
    return { matchedRow: tr, currentStock: raw ? Number.parseInt(raw, 10) : null, colStock };
  }
  return null;
}

export async function handleCapGoodsStockDownward(params: { skuCode: string; targetSafeStock: number }) {
  const cleanSku = params.skuCode.trim().toUpperCase(), target = Math.max(0, Math.floor(params.targetSafeStock));
  const fail = (reason: string, previousStock: number | null = null) => ({ capped: false, previousStock, targetSafeStock: target, reason });
  if (!cleanSku || !Number.isSafeInteger(target)) return fail("参数非法");

  let found = findGoodsRowBySku(cleanSku);
  if (!found) {
    const score = (el: HTMLInputElement) => {
      const ph = (el.getAttribute("placeholder") ?? "").trim(), ctx = `${ph} ${normText(el.closest('[class*="form-item"], [class*="col"], label') ?? el.parentElement)}`;
      return /商家编码|货号|SKU编码/.test(ctx) ? 3 : /编码|商品名称|商品ID|商品关键词/.test(ctx) ? 2 : /搜索|关键词|请输入/.test(ph) ? 1 : 0;
    };
    const searchInput = [...document.querySelectorAll<HTMLInputElement>("input")].filter((el) => isEditableInput(el) && !el.closest("tbody, table, [role='dialog'], [class*='-modal-content']"))
      .map((el) => ({ el, s: score(el) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s)[0]?.el ?? null;
    if (searchInput) { await fillSearchAndWait(searchInput, cleanSku, { buttons: [/^查询$/, /^搜索$/, /^筛选$/], enterFallback: true, spinnerTimeoutMs: 3500, postWaitMs: 250 }); found = findGoodsRowBySku(cleanSku); }
  }
  if (!found) {
    if (readActivePaginationNumber() !== 1) {
      const p1 = [...document.querySelectorAll<HTMLElement>('li[class*="pagination-item-1"], li[title="1"], [class*="pagination-item"][title="1"], button[aria-label="1"]')].find(isVisible);
      if (p1) { (p1.querySelector<HTMLElement>("a, button") ?? p1).click(); await pollUntil(() => !hasVisibleTableLoadingSpinner() && readActivePaginationNumber() === 1, 3500, 200, true); await domSleep(200); }
    }
    found = findGoodsRowBySku(cleanSku);
    const pageFp = () => visibleRows().slice(0, 4).map((tr) => normText(tr)).join("|");
    for (let page = 1; !found && page < 10; page++) { if (!(await advanceToNextPage(pageFp, pageFp(), 3500, 200))) break; await domSleep(200); found = findGoodsRowBySku(cleanSku); }
  }

  const matchedRow = found?.matchedRow ?? null, currentStock = found?.currentStock ?? null, colStock = found?.colStock ?? -1;
  if (!matchedRow || currentStock === null) return fail(`商品列表未找到款号 ${cleanSku} 或未读到库存`, currentStock);
  if (target >= currentStock) return fail(`安全硬锁：仅允许向下削顶（当前 ${currentStock} <= 目标 ${target}），已跳过`, currentStock);

  const tds = [...matchedRow.querySelectorAll<HTMLTableCellElement>("td")], stockTd = colStock >= 0 ? tds[colStock] : tds[3];
  const trigger = stockTd?.querySelector<HTMLElement>("button, a, [role='button'], [class*='edit'], [class*='icon'], span") ?? stockTd?.querySelector<SVGElement>("svg")?.closest<HTMLElement>("span, a, button, div");
  if (!trigger) return fail("未找到行内编辑库存触发器", currentStock);
  trigger.click();
  const dlg = await waitForDialog((d) => /编辑库存/.test(normText(d)), 2500);
  if (!dlg) return fail("未弹出「编辑库存」行内小窗", currentStock);

  const dlgRows = [...dlg.querySelectorAll<HTMLTableRowElement>("tbody tr")];
  const exactRe = new RegExp(`(?<![A-Z0-9_-])${cleanSku.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Z0-9_-])`);
  const matchedDlg = dlgRows.filter((tr) => exactRe.test(normText(tr).toUpperCase()));
  if (dlgRows.length > 1 && matchedDlg.length !== 1) { await closeDialogModal(dlg, 0); return fail(`多规格编辑库存弹窗未唯一命中款号 ${cleanSku}（命中 ${matchedDlg.length} 行），拒绝盲改`, currentStock); }
  const numInputs = [...(matchedDlg[0] ?? dlgRows[0] ?? dlg).querySelectorAll<HTMLInputElement>("input")].filter(isEditableInput);
  const targetInput = numInputs.find((i) => /改后|库存改为/.test(normText(i.closest("td, [class*='form-item'], div") ?? i.parentElement))) ?? numInputs[numInputs.length - 1];
  if (!targetInput) { await closeDialogModal(dlg, 0); return fail("未找到改后库存输入框", currentStock); }

  setReactInputValue(targetInput, String(target)); await domSleep(300);
  if (Number.parseInt(String(targetInput.value ?? "").replace(/[^\d-]/g, ""), 10) !== target) { await closeDialogModal(dlg, 0); return fail(`改后库存读回校验未通过（期望 ${target}，实际 ${targetInput.value}）`, currentStock); }
  const saveBtn = findClickableButtonByText([/^保\s*存$/, /^保存$/, /^确定$/], dlg);
  if (!saveBtn) return fail("未找到保存按钮", currentStock);
  saveBtn.click();
  if (!(await pollUntil(() => !isVisible(dlg), 3500, 200, true))) return fail("点击保存后库存弹窗未关闭", currentStock);
  const errToast = [...document.querySelectorAll<HTMLElement>("[role='alert'], [class*='-message-error']")].filter(isVisible).map((el) => normText(el)).find(Boolean);
  if (errToast) return fail(`保存库存返回错误提示：${errToast}`, currentStock);
  const verified = findGoodsRowBySku(cleanSku);
  if (verified && verified.currentStock !== null && verified.currentStock !== currentStock && verified.currentStock !== target) return fail(`保存后商品列表读回库存为 ${verified.currentStock}（期望 ${target}）`, currentStock);
  return { capped: true, previousStock: currentStock, targetSafeStock: target, reason: `已单向削顶 ${cleanSku}：${currentStock} -> ${target}` };
}

export async function handleScrapeAddressBook(params?: { targetWeaverNo?: string; maxPages?: number }) {
  const searchNo = params?.targetWeaverNo?.trim().toUpperCase();
  if (searchNo) { const inp = findVisibleInput(/联系人|手机号|地址|关键词|搜索|请输入/); if (inp) await fillSearchAndWait(inp, searchNo, { spinnerTimeoutMs: 3500, postWaitMs: 250 }); }
  const collected = await collectAcrossPages<ScrapedAddressRow>({
    expectedKind: "address_list", maxPages: params?.maxPages ?? 10,
    scrapePage: () => {
      const items: ScrapedAddressRow[] = [], keys: string[] = [];
      for (const tr of visibleRows()) {
        const tds = rowCells(tr);
        if (tds.length < 3) continue;
        const first5ColsText = tds.slice(0, 5).join(" | "), fullRowText = tds.join(" | ");
        const rowKey = (tr.getAttribute("data-row-key") ?? "").trim() || `addr_${first5ColsText.slice(0, 48)}`;
        const weaverNo = extractWeaverShortCode(fullRowText) ?? (searchNo && matchesWeaverAddressOption(first5ColsText, searchNo) ? searchNo : undefined);
        items.push({
          rowKey, first5ColsText, fullRowText, ...(weaverNo ? { weaverNo } : {}),
          isDefaultAddress: /默认/.test(first5ColsText), isRemoteNoRecord: /偏远无记录/.test(fullRowText),
          hasDeleteButton: [...tr.querySelectorAll('button, a, [role="button"]')].some((b) => isVisible(b) && /删除/.test(b.textContent ?? "")),
        });
        keys.push(`${rowKey}|${first5ColsText}`);
      }
      return { items, keys, rowTimestampsMs: [] };
    },
  });
  return { rows: collected.items, completeness: collected.completeness };
}

export async function handleFillNewAddressModal(params: { alias: string; contactPhone: string; province: string; city: string; district: string; detail: string; smartFillLine: string; autoOpenModal?: boolean }) {
  const validation = validateNewAddressForm({ ...params, aftersaleRemark: "" });
  if (!validation.valid) return { filledFields: [], validationErrors: validation.errors, openedModal: false };
  let openedModal = false;
  const findDialog = () => findVisibleDialog(undefined, '[role="dialog"], [class*="-modal-content"]');
  if (params.autoOpenModal && !findDialog()) {
    const btn = findClickableButtonByText([/^新建地址$/, /^新增地址$/, /^添加地址$/, /新建.*地址/, /新增.*地址/]);
    if (btn) { btn.click(); openedModal = true; await pollUntil(findDialog, 1600, 200, true); await domSleep(250); }
  }
  const filledFields: string[] = [], scope = () => findDialog() ?? document.body;
  const smartInput = [...scope().querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].find((el) => isEditableInput(el) && /智能填写|粘贴|识别/.test((el.getAttribute("placeholder") ?? "").trim()));
  if (smartInput) {
    setReactInputValue(smartInput, params.smartFillLine); filledFields.push("智能填写框"); await domSleep(150);
    const parseBtn = findClickableButtonByText([/^识别$/, /^智能识别$/, /^自动识别$/, /^解析$/], scope());
    if (parseBtn) { parseBtn.click(); filledFields.push("已自动识别省市区"); await domSleep(450); }
  }
  const rules: Array<[RegExp, string, string, RegExp?]> = [
    [/联系人|姓名/, params.alias, "联系人"], [/手机号|联系电话|手机/, params.contactPhone, "手机号", /验证码/],
    [/详细地址|街道|门牌/, params.detail, "详细地址"], [/售后备注|备注/, "", "售后备注(已清空)"],
  ];
  for (const el of scope().querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
    if (!isEditableInput(el)) continue;
    const ph = (el.getAttribute("placeholder") ?? "").trim(), rule = rules.find(([re, , , ex]) => re.test(ph) && (!ex || !ex.test(ph)));
    if (rule) { setReactInputValue(el, rule[1]); filledFields.push(rule[2]); }
  }
  return { filledFields: [...new Set(filledFields)], validationErrors: [], openedModal };
}

export function handleFillPriceInquiry(params: { province: string; city: string; district: string }) {
  const queryText = [params.province, params.city, params.district].filter(Boolean).join("/"), el = findVisibleInput(/省|市|区|始发|寄件|发件/);
  return el ? (setReactInputValue(el, queryText), { filled: true, queryText }) : { filled: false, queryText };
}
