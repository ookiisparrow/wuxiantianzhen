import { mapDouyinOrderRows, mapDouyinParcelCenterRows, mapDouyinRefundRows, mapDouyinShippingBillRows, parseSpreadsheetBytes } from "../sharedDoudianCsvParse.js";
import {
  STATE, addLog, calcProductEconomics, callAdmin, captureEnvGuard, computeSafeStockShareAllocation,
  isAdminAuthed, loadCatalogStudio, loadStyleIntoStudio, parseBoundedInt, refreshOverview,
} from "../f3b3Core.js";
import { renderAll, renderSafeStockModalBody } from "../f3b3Views.js";
import { getSelectedCsvShopId, setSelectedCsvShopId } from "../views/settingsViews.js";
import { setDictEntry } from "../safeHtml.js";
import {
  CSV_UPLOAD_CHUNK_SIZE, buildMatchingRefundSubset, chunkBillsByTrackingNo,
  chunkOrdersByParent, chunkRows, indexRefundsByOrderKeys, partitionRefundsForFirstChunk,
} from "./csvChunking.js";
import { buildProductXlsxSpec, buildStockXlsxTargets, buildUnifiedCatalogPayload, clearProductDraftLocally } from "./productDraft.js";
import {
  $, closeDialog, downloadClientXlsx, generateProductImportXlsxBytes, generateStockUpdateXlsxBytes,
  handleActionError, openModal, runAction, safeRenderAll, showToast,
} from "./uiFeedback.js";
import { createWorkstationProduct, pushWorkstationSafeStock } from "./workstationBridgeController.js";

let csvShopListenerBound = false;
function ensureCsvShopChangeListener() {
  if (csvShopListenerBound || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  csvShopListenerBound = true;
  document.addEventListener("change", (ev) => {
    const t = ev?.target;
    if (t && typeof t === "object" && "id" in t && t.id === "selCsvShop" && "value" in t) {
      setSelectedCsvShopId(t.value);
    }
  });
}
ensureCsvShopChangeListener();

/** @param {readonly string[] | undefined} base @param {readonly string[] | undefined} inc @returns {string[]} */
function mergeUniqueStrings(base, inc) {
  const out = new Set(Array.isArray(base) ? base : []);
  if (Array.isArray(inc)) for (const item of inc) if (typeof item === "string" && item) out.add(item);
  return [...out];
}

/** @param {HTMLInputElement} inputEl */
export async function handleCsvFileSelection(inputEl) {
  const file = inputEl.files?.[0];
  if (!file) return;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const ok = (/** @type {{ errors: string[] }} */ p) => { if (p.errors.length) throw new Error(p.errors.slice(0, 2).join("；")); };
    /** @type {Record<string, () => Promise<string>>} */
    const handlers = {
      csvOrderFile: async () => {
        const p = mapDouyinOrderRows(await parseSpreadsheetBytes(bytes));
        ok(p);
        STATE.csvOrderRows = p.rows;
        STATE.csvOrderFileName = file.name;
        return `已解析订单表 ${p.rows.length} 行`;
      },
      csvRefundFile: async () => {
        const p = mapDouyinRefundRows(await parseSpreadsheetBytes(bytes));
        ok(p);
        const closed = (STATE.csvClosedRefundExternalIds = p.closedRefundExternalIds || []);
        STATE.csvClosedRefundEntries = p.closedRefundEntries || [];
        STATE.csvRefundRows = p.rows;
        STATE.csvRefundFileName = file.name;
        STATE.csvZeroRefund = false;
        return `已解析退单表 ${p.rows.length} 行${closed.length ? `，关闭撤回 ${closed.length} 单` : ""}`;
      },
      csvLogFile: async () => {
        const p = mapDouyinParcelCenterRows(await parseSpreadsheetBytes(bytes));
        ok(p);
        STATE.csvLogRows = p.rows;
        STATE.csvLogFileName = file.name;
        return `已解析包裹中心 ${p.rows.length} 单（合并重复 ${p.mergedDuplicatesCount} 行）`;
      },
      csvBillFile: async () => {
        const p = mapDouyinShippingBillRows(await parseSpreadsheetBytes(bytes));
        ok(p);
        STATE.csvBills = p.bills;
        STATE.csvBillFileName = file.name;
        return `已解析在线寄件账单 ${p.bills.length} 笔明细`;
      },
    };
    const runHandler = handlers[inputEl.id];
    if (runHandler) showToast(await runHandler());
    renderAll();
  } catch (err) {
    inputEl.value = "";
    throw err;
  }
}

/** @param {import("@wxtz/shared").CloudActionInput<"admin.previewDouyinCsv">} payload @param {string} fallbackMsg */
async function previewCsvChunk(payload, fallbackMsg) {
  const res = await callAdmin("admin.previewDouyinCsv", payload);
  if (!res || res.valid === false) {
    throw new Error(Array.isArray(res?.blockingErrors) && res.blockingErrors.length ? res.blockingErrors.slice(0, 3).join("；") : fallbackMsg);
  }
  return res;
}

export async function commitCsvStep12() {
  const orderRows = Array.isArray(STATE.csvOrderRows) ? STATE.csvOrderRows : [];
  const closedEntries = Array.isArray(STATE.csvClosedRefundEntries) && STATE.csvClosedRefundEntries.length > 0
    ? STATE.csvClosedRefundEntries
    : (Array.isArray(STATE.csvClosedRefundExternalIds)
      ? STATE.csvClosedRefundExternalIds.map((externalOrderId) => /** @type {import("@wxtz/shared").ParsedClosedRefundEntry} */ ({ externalOrderId }))
      : []);
  const hasClosed = closedEntries.length > 0;
  if (!orderRows.length && !(Array.isArray(STATE.csvRefundRows) && STATE.csvRefundRows.length) && !hasClosed) {
    throw new Error("请先上传抖店订单表或退单表 CSV（或载入测试订单）");
  }
  const refundPayload = STATE.csvRefundRows !== undefined ? STATE.csvRefundRows : (hasClosed ? [] : undefined);
  const allRefunds = Array.isArray(refundPayload) ? refundPayload : [];
  const activeDirectIds = new Set(allRefunds.map((r) => String(r?.externalOrderId ?? "").trim()).filter(Boolean));
  const activeParentIds = new Set(allRefunds.map((r) => String(r?.parentExternalOrderId ?? "").trim()).filter(Boolean));
  const prunedClosedEntries = closedEntries.filter((e) => {
    const ext = String(e?.externalOrderId ?? "").trim();
    const par = String(e?.parentExternalOrderId ?? "").trim();
    return Boolean(ext) && !activeDirectIds.has(ext) && !activeParentIds.has(ext) && !(par && activeDirectIds.has(par));
  });
  const orderChunks = chunkOrdersByParent(orderRows), orderedRefunds = partitionRefundsForFirstChunk(orderChunks[0] ?? [], allRefunds, CSV_UPLOAD_CHUNK_SIZE);
  const refundChunks = chunkRows(orderedRefunds), closedEntryChunks = chunkRows(prunedClosedEntries);
  const firstPayload = {
    orderRows: orderChunks[0] ?? [],
    ...(refundPayload !== undefined ? { refundRows: refundChunks[0] ?? [] } : {}),
    confirmZeroRefundsToday: refundPayload !== undefined ? allRefunds.length === 0 : Boolean(STATE.csvZeroRefund),
  };
  const preview = await previewCsvChunk(firstPayload, "CSV 预检未通过，请核对文件后重试");
  let totalValid = Number(preview.validOrderCount ?? preview.newOrderCount ?? (orderChunks[0]?.length ?? 0));
  for (let i = 1; i < orderChunks.length; i++) {
    const chunk = orderChunks[i] ?? [];
    const r = await previewCsvChunk({ orderRows: chunk, refundRows: [], confirmZeroRefundsToday: true }, `第 ${i + 1} 批订单 CSV 预检未通过，请核对文件后重试`);
    totalValid += Number(r.validOrderCount ?? r.newOrderCount ?? chunk.length);
  }
  for (let j = 1; j < refundChunks.length; j++) {
    await previewCsvChunk({ orderRows: [], refundRows: refundChunks[j], confirmZeroRefundsToday: true }, `第 ${j + 1} 批退单 CSV 预检未通过，请核对文件后重试`);
  }
  const byExtId = indexRefundsByOrderKeys(orderedRefunds);
  /** @type {import("@wxtz/shared").CloudActionOutput<"admin.commitDouyinCsv">} */
  let committed = {
    createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0, cancelledInMake: 0,
    earlyRefundChoiceQueued: 0, heldForRiskReview: 0, pendingReviewHeld: 0, autoUnfrozenCount: 0,
    autoDispatchedCount: 0,
    cancelPickupPendingPackageIds: [], inTransitInterceptPackageIds: [], signedReturnPendingPackageIds: [],
    pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0, needsAdminRefundExternalIds: [],
  };
  const isMultiChunk = orderChunks.length > 1 || refundChunks.length > 1;
  const closedPayloadOf = (/** @type {import("@wxtz/shared").ParsedClosedRefundEntry[]} */ c) => {
    const matched = [];
    const seen = new Set();
    for (const e of c) {
      for (const key of [e?.externalOrderId, e?.parentExternalOrderId]) {
        const k = String(key ?? "").trim();
        if (!k) continue;
        for (const rr of byExtId.get(k) || []) {
          const sig = `${rr?.externalOrderId || ""}|${rr?.parentExternalOrderId || ""}|${rr?.refundStatus || ""}`;
          if (!seen.has(sig)) { seen.add(sig); matched.push(rr); }
        }
      }
    }
    return {
      orderRows: [],
      refundRows: matched,
      closedRefundExternalIds: c.map((e) => e.externalOrderId),
      closedRefundEntries: c,
      confirmZeroRefundsToday: matched.length === 0,
    };
  };
  const shopElVal = $("selCsvShop")?.value;
  if (shopElVal) setSelectedCsvShopId(shopElVal);
  const doudianShopId = getSelectedCsvShopId();
  const commitPayloads = (!isMultiChunk
    ? [
        {
          ...firstPayload,
          ...(closedEntryChunks[0]?.length
            ? {
                closedRefundExternalIds: closedEntryChunks[0].map((e) => e.externalOrderId),
                closedRefundEntries: closedEntryChunks[0],
              }
            : {}),
          autoDispatchNow: STATE.csvAutoDispatchNow,
          skipCoolingOff: Boolean(STATE.csvAutoDispatchNow),
        },
        ...closedEntryChunks.slice(1).map(closedPayloadOf),
      ]
    : [
        ...refundChunks.map((c) => ({ orderRows: [], refundRows: c, confirmZeroRefundsToday: false })),
        ...orderChunks.map((c, idx) => {
          const matchedRefunds = buildMatchingRefundSubset(c, byExtId, 5000);
          const isLastOrderChunk = idx === orderChunks.length - 1;
          return {
            orderRows: c,
            ...(refundPayload !== undefined || matchedRefunds.length > 0 ? { refundRows: matchedRefunds } : {}),
            confirmZeroRefundsToday: matchedRefunds.length === 0 ? (refundPayload !== undefined ? true : Boolean(STATE.csvZeroRefund)) : false,
            autoDispatchNow: Boolean(STATE.csvAutoDispatchNow) && isLastOrderChunk,
            skipCoolingOff: Boolean(STATE.csvAutoDispatchNow),
          };
        }),
        ...closedEntryChunks.map(closedPayloadOf),
      ]).map((pl) => ({ ...pl, doudianShopId }));
  for (const pl of commitPayloads) {
    const res = await callAdmin("admin.commitDouyinCsv", pl);
    if (!res) continue;
    committed.createdPackages += Number(res.createdPackages ?? 0);
    committed.mergedOrders += Number(res.mergedOrders ?? 0);
    committed.cancelledPreMake += Number(res.cancelledPreMake ?? 0);
    committed.cancelledInMake += Number(res.cancelledInMake ?? 0);
    committed.earlyRefundChoiceQueued += Number(res.earlyRefundChoiceQueued ?? 0);
    committed.heldForRiskReview += Number(res.heldForRiskReview ?? 0);
    committed.pendingReviewHeld += Number(res.pendingReviewHeld ?? 0);
    committed.autoUnfrozenCount += Number(res.autoUnfrozenCount ?? 0);
    committed.autoDispatchedCount = (committed.autoDispatchedCount ?? 0) + Number(res.autoDispatchedCount ?? 0);
    committed.pickupScheduledUpdated += Number(res.pickupScheduledUpdated ?? 0);
    committed.shippedUpdated += Number(res.shippedUpdated ?? 0);
    committed.signedUpdated += Number(res.signedUpdated ?? 0);
    committed.cancelPickupPendingPackageIds = mergeUniqueStrings(committed.cancelPickupPendingPackageIds, res.cancelPickupPendingPackageIds);
    committed.inTransitInterceptPackageIds = mergeUniqueStrings(committed.inTransitInterceptPackageIds, res.inTransitInterceptPackageIds);
    committed.signedReturnPendingPackageIds = mergeUniqueStrings(committed.signedReturnPendingPackageIds, res.signedReturnPendingPackageIds);
    committed.needsAdminRefundExternalIds = mergeUniqueStrings(committed.needsAdminRefundExternalIds, res.needsAdminRefundExternalIds);
    if (Array.isArray(res.skippedOrderErrors) && res.skippedOrderErrors.length > 0) {
      committed.skippedOrderErrors = [...(committed.skippedOrderErrors || []), ...res.skippedOrderErrors];
    }
  }
  const extra = `${committed.autoUnfrozenCount ? ` · 解冻撤回 ${committed.autoUnfrozenCount} 笔` : ""}${committed.autoDispatchedCount ? ` · 即时派单 ${committed.autoDispatchedCount} 包` : ""}`;
  STATE.csvStep12Summary = `店铺 ${doudianShopId} · 预检通过 ${totalValid} 行 · 正式建包 ${committed.createdPackages} 个 · 同买家合单 ${committed.mergedOrders} 笔 · 拦退 ${committed.cancelledPreMake} 笔${extra}`;
  addLog(`离线 CSV 导入（${doudianShopId}）：建包 ${committed.createdPackages} / 合单 ${committed.mergedOrders}`);
  showToast(STATE.csvStep12Summary);
  await refreshOverview();
  safeRenderAll();
  return { preview: { ...preview, validOrderCount: totalValid }, committed };
}

/** @template R @template {Record<string, unknown>} T @template {object} Res @param {readonly R[] | undefined} list @param {string} emptyErr @param {(chunk: R[]) => Promise<Res>} sendChunk @param {T} total @param {readonly (keyof T & keyof Res & string)[]} sumKeys @param {readonly (keyof T & keyof Res & string)[]} arrKeys @param {"csvStep3Summary" | "csvStep4Summary"} summaryKey @param {(t: T) => string} makeSummary @param {(t: T) => string} makeLog @param {(rows: readonly R[]) => R[][]} [chunker] */
async function runChunkedStep(list, emptyErr, sendChunk, total, sumKeys, arrKeys, summaryKey, makeSummary, makeLog, chunker = /** @type {(rows: readonly R[]) => R[][]} */ (chunkRows)) {
  if (!Array.isArray(list) || !list.length) throw new Error(emptyErr);
  for (const chunk of chunker(list)) {
    const resMap = new Map(Object.entries((await sendChunk(chunk)) || {}));
    const dict = /** @type {Record<string, unknown>} */ (total);
    for (const k of sumKeys) setDictEntry(dict, k, Number(dict[k] ?? 0) + Number(resMap.get(k) ?? 0));
    for (const k of arrKeys) {
      const arr = dict[k], inc = resMap.get(k);
      if (Array.isArray(arr) && Array.isArray(inc)) arr.push(...inc);
    }
  }
  const summary = makeSummary(total);
  setDictEntry(STATE, summaryKey, summary);
  addLog(makeLog(total));
  showToast(summary);
  await refreshOverview();
  safeRenderAll();
  return total;
}

export const commitCsvStep3 = () => runChunkedStep(
  STATE.csvLogRows, "请先上传包裹中心导出表 (.xlsx / .csv)", (rows) => callAdmin("admin.importDouyinLogistics", { rows }),
  { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0, mergedDuplicatesCount: 0, notFoundIds: [] },
  ["pickupScheduledUpdated", "shippedUpdated", "signedUpdated", "mergedDuplicatesCount"], ["notFoundIds"], "csvStep3Summary",
  (t) => `待揽收 ${t.pickupScheduledUpdated} 单 · 实揽发货 ${t.shippedUpdated} 单 · 签收 ${t.signedUpdated} 单`,
  (t) => `包裹中心回导：实揽 ${t.shippedUpdated} / 签收 ${t.signedUpdated}`,
);

export const commitCsvStep4 = () => runChunkedStep(
  STATE.csvBills, "请先上传在线寄件运费账单 (.xlsx / .csv)", (bills) => callAdmin("admin.reconcileDouyinShippingBills", { bills }),
  { updatedCount: 0, skippedReversalCount: 0, notFoundTrackingNos: [], casConflictTrackingNos: [] },
  ["updatedCount", "skippedReversalCount"], ["notFoundTrackingNos", "casConflictTrackingNos"], "csvStep4Summary",
  (t) => `对账回填运费 ${t.updatedCount} 单 · 未命中 ${t.notFoundTrackingNos.length} 单${t.casConflictTrackingNos.length ? ` · 并发冲突未入账 ${t.casConflictTrackingNos.length} 单（请重试）` : ""}${t.skippedReversalCount ? ` · 延迟冲正跳过 ${t.skippedReversalCount} 单` : ""}`,
  (t) => `运费账单对账：更新 ${t.updatedCount} 单${t.casConflictTrackingNos.length ? ` / 冲突 ${t.casConflictTrackingNos.length} 单` : ""}`,
  chunkBillsByTrackingNo,
);

/** @param {string} op */
export function handleCsvOp(op) {
  if (op === "demo_seed") {
    const ts = Date.now().toString().slice(-6);
    STATE.csvOrderRows = [
      { externalOrderId: `DY${ts}01`, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0001" },
      { externalOrderId: `DY${ts}02`, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "江苏省", city: "苏州市", maskedName: "周*", maskedPhone: "139****0002" },
    ];
    STATE.csvOrderFileName = "测试订单样例(2笔)";
    STATE.csvZeroRefund = true;
    STATE.csvRefundRows = undefined;
    STATE.csvRefundFileName = "";
    STATE.csvClosedRefundExternalIds = [];
    STATE.csvClosedRefundEntries = [];
    renderAll();
    showToast("已载入 2 笔测试抖店订单（已勾今日零退单）");
    return;
  }
  if (op === "step12") return runAction(commitCsvStep12, "导入订单/退单");
  if (op === "step3") return runAction(commitCsvStep3, "回导包裹物流");
  if (op === "step4") return runAction(commitCsvStep4, "运费账单对账");
}

/** @param {boolean} alsoPushDoudian */
export async function handlePublishProduct(alsoPushDoudian) {
  if (!String(STATE.prod.title || "").trim()) {
    STATE.prodNameError = "请先填写商品名称再上架";
    renderAll();
    $("inpProdTitle")?.focus();
    return;
  }
  const { patternPayload, publishPayload } = buildUnifiedCatalogPayload();
  await callAdmin("admin.upsertPattern", patternPayload);
  const res = await callAdmin("admin.publishUnifiedCatalogItem", publishPayload), stock = res.initialSafeStock ?? 0;
  clearProductDraftLocally();
  STATE.activeProdKey = res.style?._id || publishPayload.skuCode || "";
  addLog(`建品落库：${res.style?._id}（安全初始库存 ${stock} 件）`);
  if (!alsoPushDoudian) showToast(`云端图解/款式/小程序商品已发布（安全库存 ${stock} 件）`);
  else if (!STATE.wsOnline) showToast("云端与小程序已发布！本机助手离线，请启动 npm run workstation 或下载 .xlsx 上架抖店", 5000);
  else {
    const guard = captureEnvGuard();
    const cloneRes = await createWorkstationProduct(res.doudianDraftSpec);
    const pid = String(cloneRes?.productId ?? "").trim();
    if (!guard.isCurrent()) {
      if (cloneRes?.ok && pid) showToast(`环境已切换，抖店商品 ${pid} 已创建但未回绑，请切回原环境手动核对`, 5500);
      return;
    }
    /** @type {string[]} */
    const bindFailures = [];
    if (cloneRes?.ok && pid) {
      const canonicalSku = String(res.style?._id || publishPayload.skuCode || "").trim();
      if (canonicalSku) {
        try {
          await callAdmin("admin.bindStyleDoudianProduct", { skuCode: canonicalSku, doudianProductId: pid });
        } catch (bindErr) {
          bindFailures.push(`${canonicalSku}: ${bindErr instanceof Error ? bindErr.message : String(bindErr)}`);
        }
      }
    }
    addLog(`已触发本机助手克隆抖店：${res.style?._id}${bindFailures.length ? `（回绑警告：${bindFailures.join("；")}）` : ""}`);
    showToast(
      bindFailures.length
        ? `三端落库与抖店克隆已提交，但商品 ID 回绑失败（${bindFailures[0]}），请手动核对`
        : `三端落库完成并已提交本机助手克隆抖店（初始安全库存 ${stock} 件）`,
      bindFailures.length ? 5500 : 3500,
    );
  }
  await loadCatalogStudio();
  renderAll();
}

export async function handleDownloadProductXlsx() {
  const eco = calcProductEconomics();
  if (eco.outOfStockYarns.length) throw new Error(`断色硬拦截：当前 BOM 包含已断色毛线（${eco.outOfStockYarns.join("、")}），禁止导出官方 .xlsx`);
  if (eco.yarnPoolDeficit) throw new Error(`防亏空硬拦截：毛线池划入低于含损实耗线材费（¥${eco.materialCostWithWaste.toFixed(2)}），禁止导出官方 .xlsx`);
  const { publishPayload } = buildUnifiedCatalogPayload();
  const horizonDays = Math.min(14, Math.max(1, Math.floor(Number(STATE.safeStock.horizonDays || STATE.settings?.dispatch?.douyinHorizonDays || 5))));
  const plan = await callAdmin("admin.liveSafeStockPlan", { horizonDays });
  STATE.safeStock.plan = plan;
  const spec = buildProductXlsxSpec(publishPayload, plan);
  downloadClientXlsx(
    generateProductImportXlsxBytes([spec]),
    `doudian_product_${publishPayload.skuCode}.xlsx`,
    `已下载 ${publishPayload.skuCode} 抖店官方 .xlsx 建品表`,
    `已下载抖店建品官方 .xlsx：${publishPayload.skuCode}（安全库存 ${spec.skus[0]?.initialSafeStock ?? 0} 件）`,
  );
}

export async function openSafeStockModal() {
  openModal("safeStockModal", renderSafeStockModalBody);
  if (!isAdminAuthed()) return;
  try {
    await loadCatalogStudio();
    if ($("safeStockModal")?.open) renderSafeStockModalBody();
  } catch (err) {
    handleActionError(err, "加载在售款式");
  }
}

function safeStockPayload() {
  const horizonDays = parseBoundedInt($("inpSsHorizon")?.value, "制作窗口天数", 1, 14);
  const sasaPct = parseBoundedInt($("inpSsWeight")?.value, "主款占比", 0, 100);
  const { shareWeights } = computeSafeStockShareAllocation(STATE.studioAssets?.styles, sasaPct);
  return { horizonDays, sasaPct, payload: { horizonDays, shareWeights } };
}

export const handleSafeStockCalc = () => runAction(async () => {
  if (!STATE.studioAssets?.styles?.length) await loadCatalogStudio();
  const { horizonDays, sasaPct, payload } = safeStockPayload();
  STATE.safeStock.horizonDays = horizonDays;
  STATE.safeStock.sasaWeightPct = sasaPct;
  const plan = await callAdmin("admin.liveSafeStockPlan", payload);
  STATE.safeStock.plan = plan;
  STATE.safeStock.pushedSummary = Object.entries(plan || {}).map(([k, v]) => `${k.replace("TZ-", "")}:${v.totalSafeQty}`).join(" ") || "已演算";
  renderSafeStockModalBody();
  renderAll();
  showToast("云端安全库存演算完成");
}, "安全库存演算");

export const handleSafeStockPush = () => runAction(async () => {
  const guard = captureEnvGuard();
  if (!STATE.studioAssets?.styles?.length) await loadCatalogStudio();
  if (!guard.isCurrent()) return;
  const { horizonDays, payload } = safeStockPayload();
  await pushWorkstationSafeStock(payload);
  if (!guard.isCurrent()) return;
  addLog(`已通过助手推送安全库存至抖店（H=${horizonDays}天）`);
  showToast("安全库存已通过本机助手同步至抖店");
  closeDialog("safeStockModal");
}, "推送库存");

export const handleSafeStockXlsx = () => runAction(async () => {
  if (!STATE.studioAssets?.styles?.length) await loadCatalogStudio();
  const { horizonDays, sasaPct, payload } = safeStockPayload();
  STATE.safeStock.horizonDays = horizonDays;
  STATE.safeStock.sasaWeightPct = sasaPct;
  const plan = await callAdmin("admin.liveSafeStockPlan", payload);
  STATE.safeStock.plan = plan;
  const targets = buildStockXlsxTargets(plan);
  downloadClientXlsx(generateStockUpdateXlsxBytes(targets), `doudian_safe_stock_${Date.now()}.xlsx`, "已下载抖店安全库存官方 .xlsx");
}, "下载库存表");

/** @param {string} kind @param {HTMLElement} btn */
export const handleWsDownloadXlsx = (kind, btn) => runAction(async () => {
  if (kind === "product") {
    const targetSku = String(btn?.getAttribute?.("data-ws-sku") || "").trim();
    if (targetSku && targetSku !== String(STATE.prod?.skuCode || "").trim()) {
      if (!(STATE.studioAssets?.styles?.length)) await loadCatalogStudio();
      loadStyleIntoStudio(targetSku);
    }
    return handleDownloadProductXlsx();
  }
  if (!STATE.studioAssets?.styles?.length) await loadCatalogStudio();
  const horizonDays = Math.min(14, Math.max(1, Math.floor(Number(STATE.safeStock.horizonDays || 5))));
  const plan = STATE.safeStock.plan || await callAdmin("admin.liveSafeStockPlan", { horizonDays });
  const targets = buildStockXlsxTargets(plan);
  downloadClientXlsx(generateStockUpdateXlsxBytes(targets), `doudian_safe_stock_${Date.now()}.xlsx`, "已下载抖店安全库存官方 .xlsx");
}, kind === "product" ? "下载建品 .xlsx" : "下载库存 .xlsx");
