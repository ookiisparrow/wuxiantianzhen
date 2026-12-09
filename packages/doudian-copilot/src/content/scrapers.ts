import {
  classifyAftersaleStatusText, classifyPageUrl, extractActiveParcelAnomalies,
  extractAftersaleOrderIdsFromRowText, extractMaskedBuyerNameFromOrderRowText,
  extractOrderIdsFromText, extractSkuCodeFromOrderRowText, extractWeaverShortCode,
  isCancelledShippedWaybillText, matchesWeaverAddressOption, normalizeCarrierCode, normalizeProvinceName, parseCstDateTimeMs,
  parseYuanTextToFen, validateNewAddressForm,
} from "../core/extractors.ts";
import type {
  PageCompletenessSignals, ScrapedAddressRow, ScrapedAftersaleDomRow, ScrapedBillDomRow,
  ScrapedGoodsStockRow, ScrapedOrderDomRow, ScrapedShippedRow, ShopSwitchSnapshot,
} from "../core/types.ts";
import {
  clickTabElement, collectAcrossPages, domSleep, extractCleanTrackingNo, extractNewestTimestampMs,
  findClickableButtonByText, findEnabledNextPageButton, handleWaitReady, hasVisibleTableLoadingSpinner, isDoudianLoginRedirect,
  isTabElementActive, isVisible, normText, parseCountNumber, pollUntil, readActivePaginationNumber, readListTotalCountText,
  readPageCompletenessSignals, rowCells, setReactInputValue, tableColumnFinder, visibleRows,
} from "./domPrimitives.ts";

const NON_SHIPPABLE_ORDER_STATUS_RE = /已关闭|交易关闭|已完成|交易成功|待支付|等待买家付款|已取消|已发货|部分发货|退款成功|退款中|售后中|售后处理中|退货中/;
const ORDER_QTY_RE = /(?:×\s*(\d{1,3})|共\s*(\d{1,3})\s*件|数量[：:\s]*(\d{1,3})|(?:^|[\s\]】)）|])x\s*(\d{1,3}))(?!\d)/i;
const PROV_CITY_RE = /(北京|天津|上海|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆)(?:省|市|自治区|壮族自治区|回族自治区|维吾尔自治区)?\s*([^\s,，]{2,8}(?:市|州|盟|区))?/;
const FIRST_TS_RE = /20\d{2}[-/]\d{1,2}[-/]\d{1,2}(?:\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)?/;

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

export async function switchOrderListFilterTab(target: "pending_ship" | "all"): Promise<{ switched: boolean; confirmed: boolean; label: string }> {
  const found = await pollUntil<HTMLElement | "auth">(() => {
    if (isDoudianLoginRedirect()) return "auth";
    const el = findOrderListTabElement(target);
    return el && (!hasVisibleTableLoadingSpinner() || readListTotalCountText()) ? el : null;
  }, 5000, 300);
  if (found === "auth") return { switched: false, confirmed: false, label: "登录已失效" };
  if (!found) return { switched: false, confirmed: false, label: target === "pending_ship" ? "待发货" : "全部订单" };

  await domSleep(600);
  const matched = findOrderListTabElement(target) ?? found;
  const label = normText(matched, true);
  const expectedCount = parseCountNumber(label);
  const startTotal = readListTotalCountText();
  const startNum = parseCountNumber(startTotal);
  if (isTabElementActive(matched) && (expectedCount === null || startNum === null || startNum <= expectedCount + 5)) {
    return { switched: true, confirmed: true, label: startTotal ? `${label}·${startTotal}` : label };
  }

  const prevFirstIds = extractOrderIdsFromText(document.body?.innerText ?? "").slice(0, 6).join(",");
  clickTabElement(matched);
  let retryCount = 0;
  let becameActiveAt = 0;
  const waitStart = Date.now();
  const confirmed = Boolean(
    await pollUntil(() => {
      const fresh = findOrderListTabElement(target) ?? matched;
      const spinning = hasVisibleTableLoadingSpinner();
      if (!isTabElementActive(fresh)) {
        if (retryCount < 2 && Date.now() - waitStart >= (retryCount + 1) * 1400) { retryCount++; clickTabElement(fresh); }
        return false;
      }
      becameActiveAt ||= Date.now();
      const curTotal = readListTotalCountText();
      const curNum = parseCountNumber(curTotal);
      const bodyText = document.body?.innerText ?? "";
      const emptyVisible = /暂无数据|暂无订单|没有找到|无记录/.test(bodyText);
      const countAligned = expectedCount === null || (expectedCount === 0 && (emptyVisible || curNum === 0)) || (curNum !== null && curNum <= expectedCount + 5);
      const changed = (startTotal && curTotal && curTotal !== startTotal) || (prevFirstIds && extractOrderIdsFromText(bodyText).slice(0, 6).join(",") !== prevFirstIds) || emptyVisible;
      if (!spinning && countAligned && (changed || Date.now() - becameActiveAt >= 1200)) return true;
      if (!spinning && !countAligned && retryCount < 2 && Date.now() - becameActiveAt >= 1500) {
        retryCount++;
        const qBtn = findClickableButtonByText([/^查询$/]);
        if (qBtn) qBtn.click(); else clickTabElement(fresh);
      }
      return false;
    }, 8000, 350, true),
  );

  await domSleep(350);
  await handleWaitReady({ expectedKind: "order_list", timeoutMs: 3000 });
  const finalTab = findOrderListTabElement(target) ?? matched;
  const finalText = normText(finalTab, true) || label;
  const finalTotal = readListTotalCountText();
  const ok = isTabElementActive(finalTab) && confirmed;
  return { switched: ok, confirmed: ok, label: finalTotal ? `${finalText}·${finalTotal}` : finalText };
}

export async function handleScrapeOrdersDom(params?: { filterTab?: "pending_ship" | "all"; maxPages?: number }): Promise<{
  rows: ScrapedOrderDomRow[]; warnings: string[]; completeness: PageCompletenessSignals;
}> {
  const filterTab = params?.filterTab ?? "pending_ship";
  const tabRes = await switchOrderListFilterTab(filterTab);
  const collected = await collectAcrossPages<ScrapedOrderDomRow>({
    expectedKind: "order_list",
    maxPages: filterTab === "pending_ship" && !tabRes.confirmed ? 1 : (params?.maxPages ?? 15),
    scrapePage: () => {
      const items: ScrapedOrderDomRow[] = [];
      const keys: string[] = [];
      const warnings: string[] = [];
      const rowTimestampsMs: number[] = [];
      const grouped = new Map<string, string[]>();
      const cleanId = (raw: string) => raw.replace(/商品单ID[:：\s]*\d+/g, "").replace(/\d+天(?:极速退|无理由)/g, "");
      const addRow = (id: string | undefined, txt: string) => { if (id) grouped.set(id, [...(grouped.get(id) ?? []), txt]); };

      for (const tr of visibleRows(document, "tbody tr[data-row-key]")) {
        const txt = normText(tr);
        if (!txt) continue;
        const rkId = /^(?:child)?(\d{18,22})$/.exec((tr.getAttribute("data-row-key") ?? "").trim())?.[1];
        addRow(rkId ?? extractOrderIdsFromText(cleanId(txt))[0], txt);
      }
      if (grouped.size === 0) {
        for (const n of document.querySelectorAll<HTMLElement>('[class*="order-card"], [class*="table-row"], tbody tr')) {
          if (isVisible(n)) { const txt = normText(n); addRow(extractOrderIdsFromText(cleanId(txt))[0], txt); }
        }
      }

      for (const [extId, parts] of grouped.entries()) {
        const text = parts.join(" | ");
        if (filterTab === "pending_ship" && NON_SHIPPABLE_ORDER_STATUS_RE.test(text) && !/待发货/.test(text)) continue;
        const ts = extractNewestTimestampMs(text);
        if (ts !== null) rowTimestampsMs.push(ts);
        const skuCode = extractSkuCodeFromOrderRowText(text);
        const qm = ORDER_QTY_RE.exec(text);
        const rawQty = qm?.[1] ?? qm?.[2] ?? qm?.[3] ?? qm?.[4];
        const qty = rawQty ? Number.parseInt(rawQty, 10) : 1;
        const money = /[¥￥]\s*(\d+(?:\.\d{1,2})?)/.exec(text)?.[1];
        const pc = PROV_CITY_RE.exec(text);
        if (!skuCode) warnings.push(`订单 ${extId} 页面未露出商家编码，请展开商品明细或在预览 JSON 中核对 skuCode`);
        items.push({
          externalOrderId: extId, skuCode, qty: Number.isSafeInteger(qty) && qty > 0 ? qty : 1,
          paidFen: money ? (parseYuanTextToFen(money) ?? 0) : 0,
          province: pc?.[1] ? normalizeProvinceName(pc[1]) : "", city: pc?.[2] ?? "",
          maskedName: extractMaskedBuyerNameFromOrderRowText(text, extId),
          maskedPhone: /(1\d{2}\*{4}\d{4}|1\*{6,10})/.exec(text)?.[1] ?? `000****${extId.slice(-4)}`,
          rawText: text.slice(0, 140),
        });
        keys.push(extId);
      }
      return { items, keys, rowTimestampsMs, warnings };
    },
  });
  return {
    rows: collected.items, warnings: collected.warnings,
    completeness: { ...collected.completeness, activeFilterLabel: tabRes.confirmed ? tabRes.label : `未确认切换（${tabRes.label}）` },
  };
}

function readRowTextWithoutActionButtons(tr: HTMLTableRowElement, excludeColIdx: number): string {
  const tds = [...tr.querySelectorAll<HTMLTableCellElement>("td")];
  if (tds.length === 0) return normText(tr);
  const parts: string[] = [];
  for (let i = 0; i < tds.length; i++) {
    if (i === excludeColIdx) continue;
    const clone = tds[i]!.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('button, [role="button"]').forEach((b) => b.remove());
    const t = normText(clone);
    if (t) parts.push(t);
  }
  return parts.join(" | ");
}

export type CopilotAftersaleDomRow = ScrapedAftersaleDomRow & { stage: "pending_review" | "confirmed" };

const AFTERSALE_CONFIRMED_STAGE_RE =
  /(待平台处理|待平台介入|平台介入中|客服介入中|仲裁中|待买家退货|待买家寄回|等待买家退货|退货中|待退货|待收货|待商家收货|等待商家收货|换货中|补发中|退款中)/;

export function classifyAftersaleStage(
  refundStatus: "refunding" | "refunded",
  rawStatusText: string,
): "pending_review" | "confirmed" {
  if (refundStatus === "refunded") return "confirmed";
  if (AFTERSALE_CONFIRMED_STAGE_RE.test(String(rawStatusText ?? ""))) return "confirmed";
  return "pending_review";
}

function scrapeAftersaleRowsOnCurrentPage(closedCollector?: Set<string>) {
  const col = tableColumnFinder();
  const colStatus = col(["售后状态", "退款状态", "维权状态", "状态"]);
  const colAction = col(["操作"]);
  const items: CopilotAftersaleDomRow[] = [];
  const keys: string[] = [];
  const fpParts: string[] = [];
  const rowTimestampsMs: number[] = [];
  const itemIdxByOrderId = new Map<string, number>();
  let skippedClosedCount = 0;
  let unrecognizedStatusCount = 0;

  interface PairedAftersaleGroup {
    parentRow?: HTMLTableRowElement;
    childRows: HTMLTableRowElement[];
    orderIdsFromKeys: Set<string>;
  }
  const pairedGroups = new Map<string, PairedAftersaleGroup>();
  const standaloneRows: HTMLTableRowElement[] = [];

  for (const tr of visibleRows()) {
    const cls = tr.className ?? "";
    if (/empty-row|measure-row|placeholder/i.test(cls)) continue;
    if (normText(tr, true).length === 0) continue;
    const rk = (tr.getAttribute("data-row-key") ?? "").trim();
    const mParent = /^parent_(\d+)$/.exec(rk);
    const mChild = /^child_(\d+)_(\d{18,22})$/.exec(rk);
    if (mParent) {
      const gid = mParent[1]!;
      const g = pairedGroups.get(gid) ?? { childRows: [], orderIdsFromKeys: new Set<string>() };
      g.parentRow = tr;
      pairedGroups.set(gid, g);
    } else if (mChild) {
      const gid = mChild[1]!;
      const g = pairedGroups.get(gid) ?? { childRows: [], orderIdsFromKeys: new Set<string>() };
      g.childRows.push(tr);
      g.orderIdsFromKeys.add(mChild[2]!);
      pairedGroups.set(gid, g);
    } else {
      standaloneRows.push(tr);
    }
  }

  const processRecord = (orderIds: readonly string[], detailRow: HTMLTableRowElement, combinedText: string) => {
    if (orderIds.length === 0) return;
    const ts = extractNewestTimestampMs(combinedText);
    if (ts !== null) rowTimestampsMs.push(ts);
    for (const extId of orderIds) {
      if (fpParts.length < 12) fpParts.push(extId);
    }
    const tds = rowCells(detailRow);
    const dedicatedStatus = colStatus >= 0 ? (tds[colStatus] ?? "").trim() : "";
    const classified = dedicatedStatus
      ? classifyAftersaleStatusText(dedicatedStatus, { isFullRowText: false })
      : classifyAftersaleStatusText(readRowTextWithoutActionButtons(detailRow, colAction), { isFullRowText: true });
    if (classified.status === "closed") {
      skippedClosedCount += orderIds.length;
      if (closedCollector) {
        for (const extId of orderIds) closedCollector.add(extId);
      }
      return;
    }
    if (classified.status === "unknown") {
      unrecognizedStatusCount += orderIds.length;
      return;
    }
    const stage = classifyAftersaleStage(classified.status, classified.rawStatusText);
    const reason = /(?:申请原因|原因|理由)[：:\s]*([^|，,\s申请]{2,24})/.exec(combinedText)?.[1];
    for (const extId of orderIds) {
      const existingIdx = itemIdxByOrderId.get(extId);
      if (existingIdx !== undefined) {
        const prev = items[existingIdx]!;
        const shouldUpgrade =
          (prev.refundStatus !== "refunded" && classified.status === "refunded") ||
          (prev.stage !== "confirmed" && stage === "confirmed");
        if (shouldUpgrade) {
          items[existingIdx] = {
            externalOrderId: extId,
            refundStatus: classified.status === "refunded" ? "refunded" : prev.refundStatus,
            stage: stage === "confirmed" ? "confirmed" : prev.stage,
            rawStatusText: classified.rawStatusText,
            ...(reason ? { reason } : prev.reason ? { reason: prev.reason } : {}),
          };
        }
        continue;
      }
      itemIdxByOrderId.set(extId, items.length);
      items.push({
        externalOrderId: extId,
        refundStatus: classified.status,
        stage,
        rawStatusText: classified.rawStatusText,
        ...(reason ? { reason } : {}),
      });
      keys.push(extId);
    }
  };

  for (const g of pairedGroups.values()) {
    const parentText = g.parentRow ? normText(g.parentRow) : "";
    const parentIds = extractAftersaleOrderIdsFromRowText(parentText);
    const allIds = [...new Set([...g.orderIdsFromKeys, ...parentIds])];
    if (g.childRows.length > 0) {
      for (const child of g.childRows) {
        const childRkId = /^child_\d+_(\d{18,22})$/.exec((child.getAttribute("data-row-key") ?? "").trim())?.[1];
        const rowIds = childRkId ? [childRkId] : allIds;
        processRecord(rowIds, child, `${parentText} | ${normText(child)}`);
      }
    } else if (g.parentRow) {
      processRecord(allIds, g.parentRow, parentText);
    }
  }

  for (const tr of standaloneRows) {
    const text = normText(tr);
    processRecord(extractAftersaleOrderIdsFromRowText(text), tr, text);
  }

  return {
    items,
    keys,
    fingerprint: fpParts.join("|"),
    rowTimestampsMs,
    skippedClosedCount,
    unrecognizedStatusCount,
  };
}

export async function handleScrapeAftersalesDom(params?: { maxPages?: number; lookbackDays?: number }): Promise<{
  rows: CopilotAftersaleDomRow[]; closedOrderIds: string[]; completeness: PageCompletenessSignals;
}> {
  const findAllTab = () =>
    [...document.querySelectorAll<HTMLElement>('[role="tab"], [class*="-tabs-tab"], [class*="tab-item"], [class*="tabItem"]')].find(
      (el) => isVisible(el) && !el.closest("tbody, table") && /^全部(?:售后|订单)?(?:[\(（]?[\d,]+[\)）]?)?$/.test(normText(el, true)),
    ) ?? null;
  const tab = await pollUntil(findAllTab, 1200, 250);
  if (tab && !isTabElementActive(tab)) {
    clickTabElement(tab);
    await pollUntil(() => isTabElementActive(findAllTab() ?? tab) && !hasVisibleTableLoadingSpinner(), 4500, 300, true);
    await domSleep(250);
  }
  const allClosedIds = new Set<string>();
  const collected = await collectAcrossPages<CopilotAftersaleDomRow>({
    expectedKind: "aftersale_list",
    maxPages: params?.maxPages ?? 15,
    lookbackDays: params?.lookbackDays ?? 21,
    scrollVirtualRows: true,
    scrapePage: () => scrapeAftersaleRowsOnCurrentPage(allClosedIds),
  });
  const activeIdSet = new Set(collected.items.map((r) => r.externalOrderId));
  const closedOrderIds = [...allClosedIds].filter((id) => !activeIdSet.has(id));
  return { rows: collected.items, closedOrderIds, completeness: collected.completeness };
}

export async function handleQueryAftersalesByOrders(params: { orderIds: string[]; maxPages?: number }): Promise<{
  rows: CopilotAftersaleDomRow[];
  closedOrderIds: string[];
  queried: boolean;
  completeness: PageCompletenessSignals;
}> {
  const ids = [...new Set((params.orderIds ?? []).map((s) => s.trim()).filter(Boolean))];
  if (ids.length === 0) {
    return { rows: [], closedOrderIds: [], queried: true, completeness: { ...readPageCompletenessSignals(), pagesScraped: 0, truncatedByMaxPages: false } };
  }

  const batchInputs = [...document.querySelectorAll<HTMLInputElement>("input")].filter(
    (el) => isVisible(el) && !el.disabled && !el.readOnly && /批量查询|订单编号|订单号/.test((el.getAttribute("placeholder") ?? "").trim()),
  );
  const orderInput =
    batchInputs.find((el) => /订单/.test(normText(el.closest('[class*="form-item"], [class*="col"], label') ?? el.parentElement))) ??
    (batchInputs.length >= 2 ? batchInputs[1] : batchInputs[0]);

  let queried = false;
  if (orderInput) {
    const resetBtn = findClickableButtonByText([/^重置$/]);
    if (resetBtn) {
      resetBtn.click();
      await domSleep(300);
    }
    const sep = (orderInput.getAttribute("placeholder") ?? "").includes("，") ? "，" : ",";
    setReactInputValue(orderInput, ids.join(sep));
    const searchBtn = findClickableButtonByText([/^查询$/, /^搜索$/]);
    if (searchBtn) {
      searchBtn.click();
      queried = true;
      await pollUntil(() => !hasVisibleTableLoadingSpinner(), 4500, 250, true);
      await domSleep(450);
    }
  }

  const preSignals = readPageCompletenessSignals();
  if (preSignals.blockingAlerts.length > 0) {
    return { rows: [], closedOrderIds: [], queried, completeness: { ...preSignals, pagesScraped: 1, truncatedByMaxPages: false } };
  }

  const allClosedIds = new Set<string>();
  const collected = await collectAcrossPages<CopilotAftersaleDomRow>({
    expectedKind: "aftersale_list",
    maxPages: params.maxPages ?? 3,
    scrollVirtualRows: true,
    scrapePage: () => scrapeAftersaleRowsOnCurrentPage(allClosedIds),
  });
  const idSet = new Set(ids);
  const matchedRows = collected.items.filter((r) => idSet.has(r.externalOrderId));
  const activeMatchedSet = new Set(matchedRows.map((r) => r.externalOrderId));
  const closedOrderIds = [...allClosedIds].filter((id) => idSet.has(id) && !activeMatchedSet.has(id));
  return {
    rows: matchedRows,
    closedOrderIds,
    queried,
    completeness: collected.completeness,
  };
}

export async function handleScrapeParcelCenterDom(params?: {
  maxPages?: number;
  lookbackDays?: number;
  orderIds?: string[];
}): Promise<{
  rows: ScrapedShippedRow[]; completeness: PageCompletenessSignals;
}> {
  const filterIds = [...new Set((params?.orderIds ?? []).map((s) => s.trim()).filter((s) => /^\d{15,22}$/.test(s)))];
  if (filterIds.length > 0) {
    const orderInputs = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].filter(
      (el) => isVisible(el) && !el.disabled && !el.readOnly && /订单号|订单编号|多个|批量/.test((el.getAttribute("placeholder") ?? "").trim()),
    );
    const inp =
      orderInputs.find((el) => /订单/.test(normText(el.closest('[class*="form-item"], [class*="col"], label') ?? el.parentElement))) ??
      orderInputs[0];
    if (inp) {
      setReactInputValue(inp, filterIds.join(","));
      const searchBtn = findClickableButtonByText([/^查询$/, /^搜索$/]);
      if (searchBtn) {
        searchBtn.click();
        await domSleep(300);
        await pollUntil(() => !hasVisibleTableLoadingSpinner(), 4500, 250, true);
        await domSleep(350);
      }
    }
  }
  const collected = await collectAcrossPages<ScrapedShippedRow>({
    expectedKind: "parcel_center",
    maxPages: filterIds.length > 0 ? 2 : (params?.maxPages ?? 10),
    lookbackDays: filterIds.length > 0 ? undefined : (params?.lookbackDays ?? 21),
    scrollVirtualRows: true,
    scrapePage: () => {
      const col = tableColumnFinder();
      const [colTrack, colOrder, colCarrier, colStatus, colAnomaly, colDesc, colPickup, colSigned] = [
        col(["运单信息", "运单号"]), col(["订单/售后信息", "订单编号", "订单号"]), col(["物流商", "快递公司"]),
        col(["包裹状态"]), col(["异常信息", "异常类型", "当前异常"]), col(["异常说明"]), col(["揽件时间", "揽收时间"]), col(["签收时间"]),
      ] as const;
      const items: ScrapedShippedRow[] = [];
      const keys: string[] = [];
      const fpParts: string[] = [];
      const rowTimestampsMs: number[] = [];

      for (const tr of visibleRows(document, "tbody tr")) {
        const tds = rowCells(tr);
        if (tds.length === 0) continue;
        const fullText = tds.join(" | ");
        const orderIds = extractOrderIdsFromText(colOrder >= 0 ? (tds[colOrder] ?? fullText) : fullText);
        if (orderIds.length === 0) continue;
        const ts = extractNewestTimestampMs(fullText);
        if (ts !== null) rowTimestampsMs.push(ts);

        const rk = (tr.getAttribute("data-row-key") ?? "").trim();
        const rkComp = /^([a-z0-9]+)_([A-Z0-9-]{8,24})_\d+$/i.exec(rk);
        const trackCell = colTrack >= 0 ? (tds[colTrack] ?? "") : "";
        const trackingNo =
          (rkComp?.[2] && !/^1[3-9]\d{9}$/.test(rkComp[2]) ? rkComp[2] : "") ||
          extractCleanTrackingNo(/^([A-Z]{0,4}\d{9,20})/i.exec(trackCell.trim())?.[1] ?? "", orderIds) ||
          extractCleanTrackingNo(trackCell || rk || fullText, orderIds);
        if (!trackingNo) continue;

        const carrierLabel = (colCarrier >= 0 ? tds[colCarrier] : undefined) ?? /(中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)[^\s|已]*/.exec(trackCell || fullText)?.[0];
        const carrierCode = normalizeCarrierCode(carrierLabel) ?? normalizeCarrierCode(rkComp?.[1]);
        const statusText = (colStatus >= 0 ? tds[colStatus] : undefined) ?? /(已签收|已揽收|已发货|待揽收|派送中|运输中)/.exec(trackCell)?.[1];
        const pickedUpAtText = (colPickup >= 0 ? tds[colPickup] : undefined) || /揽[件收]时间[：:\s]*(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)/.exec(fullText)?.[1];
        const signedAtText = (colSigned >= 0 ? tds[colSigned] : undefined) || /签收时间[：:\s]*(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)/.exec(fullText)?.[1];
        const rawAnomaly = colAnomaly >= 0 ? (tds[colAnomaly] ?? "") : "";
        const anomalyDesc = colDesc >= 0 ? tds[colDesc] : undefined;
        if (isCancelledShippedWaybillText(fullText)) continue;
        const detected = extractActiveParcelAnomalies(rawAnomaly, fullText);

        items.push({
          trackingNo, externalOrderIds: orderIds,
          ...(carrierLabel ? { carrierLabel } : {}), ...(carrierCode ? { carrierCode } : {}), ...(statusText ? { statusText } : {}),
          ...(pickedUpAtText ? { pickedUpAtText, pickedUpAtMs: parseCstDateTimeMs(pickedUpAtText) } : {}),
          ...(signedAtText ? { signedAtText, signedAtMs: parseCstDateTimeMs(signedAtText) } : {}),
          ...(detected.length > 0 ? { anomalyTypes: detected } : {}),
          ...(anomalyDesc && anomalyDesc !== "-" ? { anomalyDesc } : {}),
        });
        keys.push([rk || trackingNo, orderIds.join(","), [...detected].sort().join("+"), pickedUpAtText ?? "", signedAtText ?? ""].join("|"));
        if (fpParts.length < 10) fpParts.push(rk || `${trackingNo}:${orderIds[0]}`);
      }
      return { items, keys, fingerprint: fpParts.join("|"), rowTimestampsMs };
    },
  });
  return { rows: collected.items, completeness: collected.completeness };
}

export async function handleScrapeShippingBillsDom(params?: { maxPages?: number; lookbackDays?: number }): Promise<{
  rows: ScrapedBillDomRow[]; completeness: PageCompletenessSignals;
}> {
  const collected = await collectAcrossPages<ScrapedBillDomRow>({
    expectedKind: "shipping_bill", maxPages: params?.maxPages ?? 10, lookbackDays: params?.lookbackDays ?? 21,
    scrapePage: () => {
      const col = tableColumnFinder();
      const [colTrack, colOrder, colAmount, colFeeType, colTime, colBillId] = [
        col(["运单号", "物流单号"]), col(["订单号", "订单编号"]), col(["结算金额", "实付金额", "金额"]),
        col(["费用类型", "业务类型", "费用名称", "费用项"]), col(["结算时间", "计费时间", "账单时间", "创建时间", "发生时间"]),
        col(["流水号", "账单号", "明细编号", "结算单号"]),
      ] as const;
      const items: ScrapedBillDomRow[] = [];
      const keys: string[] = [];
      const fpParts: string[] = [];
      const rowTimestampsMs: number[] = [];

      for (const tr of visibleRows(document, "tbody tr")) {
        const tds = rowCells(tr);
        if (tds.length === 0) continue;
        const fullText = tds.join(" | ");
        const ts = extractNewestTimestampMs(fullText);
        if (ts !== null) rowTimestampsMs.push(ts);
        const orderIds = extractOrderIdsFromText(colOrder >= 0 ? (tds[colOrder] ?? "") : fullText);
        const trackingNo = extractCleanTrackingNo(colTrack >= 0 ? (tds[colTrack] ?? "") : fullText, orderIds);
        const amountFen = parseYuanTextToFen(colAmount >= 0 ? tds[colAmount] : "");
        if (!trackingNo || amountFen === null) continue;

        const feeType = colFeeType >= 0 && tds[colFeeType] ? tds[colFeeType] : undefined;
        const settlementTimestamp = (colTime >= 0 && tds[colTime] ? tds[colTime] : "") || (FIRST_TS_RE.exec(fullText)?.[0] ?? "");
        const billId = (colBillId >= 0 && tds[colBillId] ? tds[colBillId] : "") || (tr.getAttribute("data-row-key") ?? "").trim();
        items.push({
          trackingNo, ...(orderIds[0] ? { externalOrderId: orderIds[0] } : {}), amountFen,
          ...(feeType ? { feeType } : {}), ...(settlementTimestamp ? { settlementTimestamp } : {}), ...(billId ? { billId } : {}),
        });
        keys.push(`${trackingNo}|${feeType ?? ""}|${amountFen}|${settlementTimestamp}|${billId}`);
        if (fpParts.length < 10) fpParts.push(billId || `${trackingNo}|${feeType ?? ""}|${amountFen}|${fullText.slice(0, 40)}`);
      }
      return { items, keys, fingerprint: fpParts.join("|"), rowTimestampsMs };
    },
  });
  return { rows: collected.items, completeness: collected.completeness };
}

async function probeModalSwitchState(buttonPattern: RegExp): Promise<{ visible: boolean; enabled: boolean | null }> {
  const openBtn = findClickableButtonByText([buttonPattern]);
  if (!openBtn) return { visible: false, enabled: null };
  openBtn.click();
  const modal = await pollUntil<HTMLElement>(
    () => [...document.querySelectorAll<HTMLElement>('[role="dialog"], [class*="-modal-content"], .aurora-modal')].find((d) => isVisible(d) && d.querySelector('[role="switch"]')),
    1600, 150, true,
  );
  if (!modal) return { visible: false, enabled: null };
  const sw = modal.querySelector<HTMLElement>('[role="switch"]');
  const enabled = sw ? sw.getAttribute("aria-checked") === "true" : null;
  const cancelBtn = findClickableButtonByText([/^取消$/, /^关闭$/], modal) ?? modal.querySelector<HTMLElement>('button[aria-label="Close"], button[aria-label="关闭"]');
  if (cancelBtn) cancelBtn.click();
  else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await domSleep(300);
  return { visible: Boolean(sw), enabled };
}

/** Automatically aligns `合并寄件设置` (= OFF) and `自动发货设置` (= ON) on `online_post` (never touches addresses/refunds). */
export async function handleAutoFixShopSwitches(): Promise<{ fixed: string[] }> {
  if (classifyPageUrl(location.href) !== "online_post") return { fixed: [] };
  const fixed: string[] = [];
  for (const [label, btnPattern, desiredChecked] of [
    ["合并寄件设置(已关)", /^合并寄件设置$/, false],
    ["自动发货设置(已开)", /^自动发货设置$/, true],
  ] as const) {
    const openBtn = findClickableButtonByText([btnPattern]);
    if (!openBtn) continue;
    openBtn.click();
    const modal = await pollUntil<HTMLElement>(
      () => [...document.querySelectorAll<HTMLElement>('[role="dialog"], [class*="-modal-content"], .aurora-modal')].find((d) => isVisible(d) && d.querySelector('[role="switch"]')),
      1800,
      150,
      true,
    );
    if (!modal) continue;
    const sw = modal.querySelector<HTMLElement>('[role="switch"]');
    const currentlyChecked = sw?.getAttribute("aria-checked") === "true";
    if (sw && currentlyChecked !== desiredChecked) {
      sw.click();
      await domSleep(250);
      const saveBtn = findClickableButtonByText([/^确定$/, /^保存$/], modal);
      if (saveBtn && (sw.getAttribute("aria-checked") === "true") === desiredChecked) {
        saveBtn.click();
        await pollUntil(() => !isVisible(modal), 2500, 200, true);
        fixed.push(label);
        await domSleep(300);
        continue;
      }
    }
    const cancelBtn = findClickableButtonByText([/^取消$/, /^关闭$/], modal) ?? modal.querySelector<HTMLElement>('button[aria-label="Close"], button[aria-label="关闭"]');
    if (cancelBtn) cancelBtn.click();
    else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await domSleep(250);
  }
  return { fixed };
}

/** Focuses a sub-tab (`发货地配置` / `地址列表`) on Doudian `address_list` so deep-links land directly on the setting. */
export async function handleFocusAddressSubtab(tabLabel: "发货地配置" | "地址列表"): Promise<{ focused: boolean }> {
  const findSubTab = () =>
    [...document.querySelectorAll<HTMLElement>('[role="tab"], [class*="-tabs-tab"], button, a, div, span')].find(
      (el) => isVisible(el) && !el.closest("tbody") && normText(el, true) === tabLabel && el.children.length <= 2,
    ) ?? null;
  const tab = await pollUntil(findSubTab, 3000, 200);
  if (!tab) return { focused: false };
  clickTabElement(tab);
  await domSleep(300);
  return { focused: true };
}

export async function handleAuditShopSwitches(): Promise<ShopSwitchSnapshot> {
  const snap: ShopSwitchSnapshot = {
    autoMergeVisible: false, autoMergeEnabled: null, shipOriginText: "",
    autoShipVisible: false, autoShipEnabled: null, defaultReturnAddressText: "",
  };
  const pageKind = classifyPageUrl(location.href);

  if (pageKind === "online_post") {
    const mergeRes = await probeModalSwitchState(/^合并寄件设置$/);
    snap.autoMergeVisible = mergeRes.visible;
    snap.autoMergeEnabled = mergeRes.enabled;
    const autoShipRes = await probeModalSwitchState(/^自动发货设置$/);
    snap.autoShipVisible = autoShipRes.visible;
    snap.autoShipEnabled = autoShipRes.enabled;
  } else {
    for (const sw of document.querySelectorAll<HTMLElement>('[role="switch"]')) {
      if (!isVisible(sw)) continue;
      const ctx = normText(sw.closest('[class*="modal"], [class*="form-item"], [class*="setting"], div') ?? sw.parentElement);
      const checked = sw.getAttribute("aria-checked") === "true";
      if (/自动合并|合并寄件/.test(ctx)) { snap.autoMergeVisible = true; snap.autoMergeEnabled = checked; }
      else if (/自动发货/.test(ctx)) { snap.autoShipVisible = true; snap.autoShipEnabled = checked; }
    }
  }

  for (const tr of visibleRows(document, "tbody tr")) {
    const first5 = rowCells(tr).slice(0, 5).join(" ");
    if (/默认退货/.test(first5)) { snap.defaultReturnAddressText = first5; break; }
  }

  const readShipOriginFromBody = () =>
    /店铺发货地规则[\s：:]*?(系统计算发货地|单一发货地|多发货地)/.exec((document.body?.innerText ?? "").replace(/\s+/g, " "))?.[1] ?? "";
  snap.shipOriginText = readShipOriginFromBody();
  if (!snap.shipOriginText && pageKind === "address_list") {
    const originTab = [...document.querySelectorAll<HTMLElement>('[role="tab"], [class*="-tabs-tab"], button, a, div, span')].find(
      (el) => isVisible(el) && !el.closest("tbody") && normText(el, true) === "发货地配置" && el.children.length <= 2,
    );
    if (originTab) {
      clickTabElement(originTab);
      await pollUntil(() => Boolean(readShipOriginFromBody()), 4500, 200, true);
      snap.shipOriginText = readShipOriginFromBody();
      const addrListTab = [...document.querySelectorAll<HTMLElement>('[role="tab"], [class*="-tabs-tab"], button, a, div, span')].find(
        (el) => isVisible(el) && !el.closest("tbody") && normText(el, true) === "地址列表" && el.children.length <= 2,
      );
      if (addrListTab) { clickTabElement(addrListTab); await domSleep(300); }
    }
  }
  return snap;
}

export async function handleScrapeGoodsStock(params?: { maxPages?: number }): Promise<{ rows: ScrapedGoodsStockRow[]; completeness: PageCompletenessSignals }> {
  const collected = await collectAcrossPages<ScrapedGoodsStockRow>({
    expectedKind: "goods_list", maxPages: params?.maxPages ?? 10,
    scrapePage: () => {
      const col = tableColumnFinder();
      const colStock = col(["总库存", "库存", "可售"]);
      const items: ScrapedGoodsStockRow[] = [];
      const keys: string[] = [];
      for (const tr of visibleRows()) {
        const text = normText(tr);
        const skuCode =
          (/(?:商家编码|货号|编码)[：:\s]*([A-Za-z0-9_-]{3,40})/.exec(text) ?? /\b(TZ-[A-Z0-9-]+)\b/i.exec(text))?.[1] ||
          extractSkuCodeFromOrderRowText(text);
        if (!skuCode) continue;
        const tds = rowCells(tr);
        const stockCell = colStock >= 0 ? (tds[colStock] ?? "") : "";
        const rawStock =
          /^(\d{1,6})(?!\d)/.exec(stockCell.trim())?.[1] ??
          /(?:总?库存|可售)[：:\s]*(\d{1,6})/.exec(text)?.[1] ??
          tds.find((c) => /^\d{1,5}$/.test(c));
        if (!rawStock) continue;
        const shelfStock = Number.parseInt(rawStock, 10);
        items.push({ skuCode, title: (tds[1] || tds[0] || text).slice(0, 40), shelfStock });
        keys.push(`${skuCode.toUpperCase()}|${shelfStock}`);
      }
      return { items, keys, rowTimestampsMs: [] };
    },
  });
  return { rows: collected.items, completeness: collected.completeness };
}

function findGoodsRowBySkuOnCurrentPage(cleanSku: string): {
  matchedRow: HTMLTableRowElement;
  currentStock: number | null;
  colStock: number;
} | null {
  const col = tableColumnFinder();
  const colStock = col(["总库存", "库存", "可售"]);
  for (const tr of visibleRows()) {
    const text = normText(tr);
    const rowSku = (
      (/(?:商家编码|货号|编码)[：:\s]*([A-Za-z0-9_-]{3,40})/.exec(text) ?? /\b(TZ-[A-Z0-9-]+)\b/i.exec(text))?.[1] ||
      extractSkuCodeFromOrderRowText(text)
    ).toUpperCase();
    if (rowSku !== cleanSku) continue;
    const tds = rowCells(tr);
    const stockCell = colStock >= 0 ? (tds[colStock] ?? "") : "";
    const rawStock = /^(\d{1,6})(?!\d)/.exec(stockCell.trim())?.[1] ?? /(?:总?库存|可售)[：:\s]*(\d{1,6})/.exec(text)?.[1];
    const currentStock = rawStock ? Number.parseInt(rawStock, 10) : null;
    return { matchedRow: tr, currentStock, colStock };
  }
  return null;
}

function findGoodsSkuSearchInput(): HTMLInputElement | null {
  const inputs = [...document.querySelectorAll<HTMLInputElement>("input")].filter(
    (el) =>
      isVisible(el) &&
      !el.disabled &&
      !el.readOnly &&
      el.type !== "checkbox" &&
      el.type !== "radio" &&
      !el.closest("tbody, table, [role='dialog'], [class*='-modal-content']"),
  );
  const scoreInput = (el: HTMLInputElement): number => {
    const ph = (el.getAttribute("placeholder") ?? "").trim();
    const ctx = `${ph} ${normText(el.closest('[class*="form-item"], [class*="col"], label') ?? el.parentElement)}`;
    if (/商家编码|货号|SKU编码/.test(ctx)) return 3;
    if (/编码|商品名称|商品ID|商品关键词/.test(ctx)) return 2;
    if (/搜索|关键词|请输入/.test(ph)) return 1;
    return 0;
  };
  return inputs
    .map((el) => ({ el, score: scoreInput(el) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)[0]?.el ?? null;
}

async function resetGoodsListToPageOne(): Promise<boolean> {
  const curPage = readActivePaginationNumber();
  if (curPage === 1) return false;
  const pageOneEl = [...document.querySelectorAll<HTMLElement>(
    'li[class*="pagination-item-1"], li[title="1"], [class*="pagination-item"][title="1"], button[aria-label="1"]',
  )].find((el) => isVisible(el));
  if (!pageOneEl) return false;
  const clickTarget = pageOneEl.querySelector<HTMLElement>("a, button") ?? pageOneEl;
  clickTarget.click();
  await pollUntil(() => !hasVisibleTableLoadingSpinner() && readActivePaginationNumber() === 1, 3500, 200, true);
  await domSleep(200);
  return true;
}

/**
 * Strictly ONE-WAY downward stock cap brake on `goods/list` via the measured inline `编辑库存` modal.
 * Searches by `skuCode` (and falls back to page-1 reset + pagination) so SKUs on earlier pages are never missed.
 * Refuses to increase stock under any circumstance (`targetSafeStock >= currentShelfStock` -> hard abort).
 */
export async function handleCapGoodsStockDownward(params: {
  skuCode: string;
  targetSafeStock: number;
}): Promise<{ capped: boolean; previousStock: number | null; targetSafeStock: number; reason: string }> {
  const cleanSku = params.skuCode.trim().toUpperCase();
  const target = Math.max(0, Math.floor(params.targetSafeStock));
  if (!cleanSku || !Number.isSafeInteger(target)) {
    return { capped: false, previousStock: null, targetSafeStock: target, reason: "参数非法" };
  }

  let found = findGoodsRowBySkuOnCurrentPage(cleanSku);

  // Step 1: Search directly by SKU code in goods list filter input
  if (!found) {
    const searchInput = findGoodsSkuSearchInput();
    if (searchInput) {
      setReactInputValue(searchInput, cleanSku);
      const searchBtn = findClickableButtonByText([/^查询$/, /^搜索$/, /^筛选$/]);
      if (searchBtn) {
        searchBtn.click();
      } else {
        searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      }
      await pollUntil(() => !hasVisibleTableLoadingSpinner(), 3500, 200, true);
      await domSleep(250);
      found = findGoodsRowBySkuOnCurrentPage(cleanSku);
    }
  }

  // Step 2: Reset to page 1 and iterate pages so SKUs on pages 1..N-1 are never missed after P1_SCRAPE_GOODS_STOCK
  if (!found) {
    await resetGoodsListToPageOne();
    found = findGoodsRowBySkuOnCurrentPage(cleanSku);
    for (let page = 1; !found && page < 10; page++) {
      const nextBtn = findEnabledNextPageButton();
      if (!nextBtn) break;
      const prevPageNo = readActivePaginationNumber();
      const prevFp = visibleRows().slice(0, 4).map((tr) => normText(tr)).join("|");
      nextBtn.click();
      const changed = await pollUntil(() => {
        if (hasVisibleTableLoadingSpinner()) return false;
        const curNo = readActivePaginationNumber();
        const curFp = visibleRows().slice(0, 4).map((tr) => normText(tr)).join("|");
        return (prevPageNo !== null && curNo !== null && curNo !== prevPageNo) || (Boolean(curFp) && curFp !== prevFp);
      }, 3500, 200, true);
      if (!changed) break;
      await domSleep(200);
      found = findGoodsRowBySkuOnCurrentPage(cleanSku);
    }
  }

  const matchedRow = found?.matchedRow ?? null;
  const currentStock = found?.currentStock ?? null;
  const colStock = found?.colStock ?? -1;

  if (!matchedRow || currentStock === null) {
    return { capped: false, previousStock: currentStock, targetSafeStock: target, reason: `商品列表未找到款号 ${cleanSku} 或未读到库存` };
  }
  if (target >= currentStock) {
    return { capped: false, previousStock: currentStock, targetSafeStock: target, reason: `安全硬锁：仅允许向下削顶（当前 ${currentStock} <= 目标 ${target}），已跳过` };
  }

  const tds = [...matchedRow.querySelectorAll<HTMLTableCellElement>("td")];
  const stockTd = colStock >= 0 ? tds[colStock] : tds[3];
  const trigger =
    stockTd?.querySelector<HTMLElement>("button, a, [role='button'], [class*='edit'], [class*='icon'], span") ??
    stockTd?.querySelector<SVGElement>("svg")?.closest<HTMLElement>("span, a, button, div");
  if (!trigger) return { capped: false, previousStock: currentStock, targetSafeStock: target, reason: "未找到行内编辑库存触发器" };

  trigger.click();
  const dlg = await pollUntil<HTMLElement>(
    () => [...document.querySelectorAll<HTMLElement>('[role="dialog"], .aurora-modal, [class*="-modal-content"]')].find((d) => isVisible(d) && /编辑库存/.test(normText(d))),
    2500, 200, true,
  );
  if (!dlg) return { capped: false, previousStock: currentStock, targetSafeStock: target, reason: "未弹出「编辑库存」行内小窗" };

  const dlgRows = [...dlg.querySelectorAll<HTMLTableRowElement>("tbody tr")];
  const escSku = cleanSku.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactSkuRe = new RegExp(`(?<![A-Z0-9_-])${escSku}(?![A-Z0-9_-])`);
  const matchedDlgRows = dlgRows.filter((tr) => exactSkuRe.test(normText(tr).toUpperCase()));
  if (dlgRows.length > 1 && matchedDlgRows.length !== 1) {
    const cancelBtn = findClickableButtonByText([/^取\s*消$/, /^取消$/], dlg);
    if (cancelBtn) cancelBtn.click();
    return {
      capped: false,
      previousStock: currentStock,
      targetSafeStock: target,
      reason: `多规格编辑库存弹窗未唯一命中款号 ${cleanSku}（命中 ${matchedDlgRows.length} 行），拒绝盲改`,
    };
  }
  const inputScope: ParentNode = matchedDlgRows[0] ?? dlgRows[0] ?? dlg;
  const numInputs = [...inputScope.querySelectorAll<HTMLInputElement>("input")].filter((i) => isVisible(i) && !i.disabled && !i.readOnly && i.type !== "checkbox" && i.type !== "radio");
  const targetInput =
    numInputs.find((i) => /改后|库存改为/.test(normText(i.closest("td, [class*='form-item'], div") ?? i.parentElement))) ??
    numInputs[numInputs.length - 1];
  if (!targetInput) {
    const cancelBtn = findClickableButtonByText([/^取\s*消$/, /^取消$/], dlg);
    if (cancelBtn) cancelBtn.click();
    return { capped: false, previousStock: currentStock, targetSafeStock: target, reason: "未找到改后库存输入框" };
  }

  setReactInputValue(targetInput, String(target));
  await domSleep(300);
  const preSaveVal = Number.parseInt(String(targetInput.value ?? "").replace(/[^\d-]/g, ""), 10);
  if (preSaveVal !== target) {
    const cancelBtn = findClickableButtonByText([/^取\s*消$/, /^取消$/], dlg);
    if (cancelBtn) cancelBtn.click();
    return { capped: false, previousStock: currentStock, targetSafeStock: target, reason: `改后库存读回校验未通过（期望 ${target}，实际 ${targetInput.value}）` };
  }

  const saveBtn = findClickableButtonByText([/^保\s*存$/, /^保存$/, /^确定$/], dlg);
  if (!saveBtn) return { capped: false, previousStock: currentStock, targetSafeStock: target, reason: "未找到保存按钮" };
  saveBtn.click();
  const closed = await pollUntil(() => !isVisible(dlg), 3500, 200, true);
  if (!closed) {
    return { capped: false, previousStock: currentStock, targetSafeStock: target, reason: "点击保存后库存弹窗未关闭" };
  }
  const errToast = [...document.querySelectorAll<HTMLElement>("[role='alert'], [class*='-message-error']")]
    .filter((el) => isVisible(el))
    .map((el) => normText(el))
    .find(Boolean);
  if (errToast) {
    return { capped: false, previousStock: currentStock, targetSafeStock: target, reason: `保存库存返回错误提示：${errToast}` };
  }
  const verifiedRow = findGoodsRowBySkuOnCurrentPage(cleanSku);
  if (
    verifiedRow &&
    verifiedRow.currentStock !== null &&
    verifiedRow.currentStock !== currentStock &&
    verifiedRow.currentStock !== target
  ) {
    return {
      capped: false,
      previousStock: currentStock,
      targetSafeStock: target,
      reason: `保存后商品列表读回库存为 ${verifiedRow.currentStock}（期望 ${target}）`,
    };
  }
  return { capped: true, previousStock: currentStock, targetSafeStock: target, reason: `已单向削顶 ${cleanSku}：${currentStock} -> ${target}` };
}

export async function handleScrapeAddressBook(params?: { targetWeaverNo?: string; maxPages?: number }): Promise<{ rows: ScrapedAddressRow[]; completeness: PageCompletenessSignals }> {
  const searchNo = params?.targetWeaverNo?.trim().toUpperCase();
  if (searchNo) {
    const inp = [...document.querySelectorAll<HTMLInputElement>("input")].find(
      (el) => isVisible(el) && !el.disabled && !el.readOnly && /联系人|手机号|地址|关键词|搜索|请输入/.test((el.getAttribute("placeholder") ?? "").trim()),
    );
    if (inp) {
      setReactInputValue(inp, searchNo);
      const searchBtn = findClickableButtonByText([/^查询$/, /^搜索$/]);
      if (searchBtn) { searchBtn.click(); await pollUntil(() => !hasVisibleTableLoadingSpinner(), 3500, 250, true); await domSleep(250); }
    }
  }
  const collected = await collectAcrossPages<ScrapedAddressRow>({
    expectedKind: "address_list", maxPages: params?.maxPages ?? 10,
    scrapePage: () => {
      const items: ScrapedAddressRow[] = [];
      const keys: string[] = [];
      for (const tr of visibleRows()) {
        const tds = rowCells(tr);
        if (tds.length < 3) continue;
        const first5ColsText = tds.slice(0, 5).join(" | ");
        const fullRowText = tds.join(" | ");
        const rowKey = (tr.getAttribute("data-row-key") ?? "").trim() || `addr_${first5ColsText.slice(0, 48)}`;
        const weaverNo =
          extractWeaverShortCode(fullRowText) ??
          (searchNo && matchesWeaverAddressOption(first5ColsText, searchNo) ? searchNo : undefined);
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

export async function handleFillNewAddressModal(params: {
  alias: string; contactPhone: string; province: string; city: string; district: string; detail: string; smartFillLine: string; autoOpenModal?: boolean;
}): Promise<{ filledFields: string[]; validationErrors: string[]; openedModal: boolean }> {
  const validation = validateNewAddressForm({ ...params, aftersaleRemark: "" });
  if (!validation.valid) return { filledFields: [], validationErrors: validation.errors, openedModal: false };

  let openedModal = false;
  const findDialog = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"], [class*="-modal-content"]')].find(isVisible);
  if (params.autoOpenModal && !findDialog()) {
    const btn = findClickableButtonByText([/^新建地址$/, /^新增地址$/, /^添加地址$/, /新建.*地址/, /新增.*地址/]);
    if (btn) { btn.click(); openedModal = true; await pollUntil(findDialog, 1600, 200, true); await domSleep(250); }
  }

  const filledFields: string[] = [];
  const scope = () => findDialog() ?? document.body;

  // Step 1: Fill smart-parse textarea and auto-click「识别」so 3-level province/city/district cascade populates automatically
  const smartInput = [...scope().querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].find(
    (el) => isVisible(el) && !el.disabled && !el.readOnly && /智能填写|粘贴|识别/.test((el.getAttribute("placeholder") ?? "").trim()),
  );
  if (smartInput) {
    setReactInputValue(smartInput, params.smartFillLine);
    filledFields.push("智能填写框");
    await domSleep(150);
    const parseBtn = findClickableButtonByText([/^识别$/, /^智能识别$/, /^自动识别$/, /^解析$/], scope());
    if (parseBtn) {
      parseBtn.click();
      filledFields.push("已自动识别省市区");
      await domSleep(450);
    }
  }

  // Step 2: Re-apply canonical alias (preserving short code), phone, detail, and blank aftersale remark
  const rules: Array<[RegExp, string, string, RegExp?]> = [
    [/联系人|姓名/, params.alias, "联系人"],
    [/手机号|联系电话|手机/, params.contactPhone, "手机号", /验证码/],
    [/详细地址|街道|门牌/, params.detail, "详细地址"],
    [/售后备注|备注/, "", "售后备注(已清空)"],
  ];
  for (const el of scope().querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
    if (!isVisible(el) || el.disabled || el.readOnly) continue;
    const ph = (el.getAttribute("placeholder") ?? "").trim();
    const rule = rules.find(([re, , , ex]) => re.test(ph) && (!ex || !ex.test(ph)));
    if (rule) { setReactInputValue(el, rule[1]); filledFields.push(rule[2]); }
  }
  return { filledFields: [...new Set(filledFields)], validationErrors: [], openedModal };
}

export function handleFillPriceInquiry(params: { province: string; city: string; district: string }): { filled: boolean; queryText: string } {
  const queryText = [params.province, params.city, params.district].filter(Boolean).join("/");
  const el = [...document.querySelectorAll<HTMLInputElement>("input")].find(
    (inp) => isVisible(inp) && !inp.disabled && /省|市|区|始发|寄件|发件/.test((inp.getAttribute("placeholder") ?? "").trim()),
  );
  if (el) { setReactInputValue(el, queryText); return { filled: true, queryText }; }
  return { filled: false, queryText };
}
