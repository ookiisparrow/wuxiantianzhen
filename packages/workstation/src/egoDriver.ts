import {
  CANCELLED_DOUDIAN_TRACK_STATUSES,
  DOUDIAN_API_ENDPOINTS,
  DOUDIAN_PAGE_URLS,
  assertOutboundDoudianOrderId,
  assertOutboundDoudianOrderIds,
} from "@wxtz/shared";
import { assertBrowserLockToken } from "./browserSession.ts";
import {
  evaluateCancelPickupAfterState,
  evaluatePackageCombineConfig,
  processRpcBookingResult,
  toCancelPickupOutcome,
  toDispatchExecutionOutcome,
  type RpcBookingResult,
} from "./ego/bookingOutcome.ts";
import { createEgoScriptRuntime } from "./ego/egoScriptRunner.ts";
import {
  AbortedBeforeSubmitError,
  extractCaptureItemTimeBounds,
  extractDomWaybillsFromCdpAndRows,
  filterActiveShippedWaybillTexts,
  harvestTrackingNumbersFromJson,
  isBrowserNetworkHangError,
  matchesExactSkuToken,
  parseDoudianTimestampToSec,
  resolveAllowedDoudianOrigin,
  verifyOnlinePostSnapshotsBeforeSubmit,
  type AddressPrefillExecutionInput,
  type AddressPrefillExecutionResult,
  type BrowserRecoveryResult,
  type CancelPickupExecutionResult,
  type CaptureStopReason,
  type CapturedJsonResponse,
  type CloneListingExecutionResult,
  type DeltaProbeOptions,
  type DirectFetchEndpointKind,
  type DispatchGroupExecutionInput,
  type DispatchGroupExecutionResult,
  type DispatchPageSnapshot,
  type EgoBrowserTransport,
  type EgoCliTransportOptions,
  type EgoScriptClockOptions,
  type OnlinePostDomProbeResult,
  type PassiveCaptureResult,
  type StockDrawerExecutionResult,
} from "./ego/egoTypes.ts";
import { buildExportTriggerScriptSnippet, classifyExportVerifyGate } from "./ego/exportCenterDriver.ts";
import { buildFrontierInstallAndDrainSnippet, classifyFrontierPayload } from "./ego/frontierListener.ts";
import { DOM_HELPERS_JS, ONLINE_POST_ORDER_PARSER_JS } from "./ego/inPageSnippets.ts";
import { createListingAndAddressMethods } from "./ego/listingAndAddressTransport.ts";
import {
  runOnlinePostDomPhase3,
  runOnlinePostRpcGroup,
  type OnlinePostDomPhase1Result,
} from "./ego/onlinePostTransport.ts";
import { createPassiveCaptureMethods, parseDeltaProbeBodies } from "./ego/passiveCaptureTransport.ts";
import { buildInPageRiskFetchSnippet, classifyDoudianApiRisk } from "./ego/riskGuard.ts";
import { errMsg } from "./fsUtils.ts";
import { DOUDIAN_AUTH_ERR_RE, DOUDIAN_CAPTCHA_ERR_RE, DOUDIAN_LOGIN_URL_RE } from "./rules/doudianRiskRules.ts";

export {
  AbortedBeforeSubmitError,
  buildExportTriggerScriptSnippet,
  buildFrontierInstallAndDrainSnippet,
  buildInPageRiskFetchSnippet,
  classifyDoudianApiRisk,
  classifyExportVerifyGate,
  classifyFrontierPayload,
  evaluateCancelPickupAfterState,
  evaluatePackageCombineConfig,
  extractCaptureItemTimeBounds,
  extractDomWaybillsFromCdpAndRows,
  filterActiveShippedWaybillTexts,
  harvestTrackingNumbersFromJson,
  isBrowserNetworkHangError,
  matchesExactSkuToken,
  parseDeltaProbeBodies,
  parseDoudianTimestampToSec,
  processRpcBookingResult,
  resolveAllowedDoudianOrigin,
  verifyOnlinePostSnapshotsBeforeSubmit,
  type AddressPrefillExecutionInput,
  type AddressPrefillExecutionResult,
  type BrowserRecoveryResult,
  type CancelPickupExecutionResult,
  type CaptureStopReason,
  type CapturedJsonResponse,
  type CloneListingExecutionResult,
  type DeltaProbeOptions,
  type DirectFetchEndpointKind,
  type DispatchGroupExecutionInput,
  type DispatchGroupExecutionResult,
  type DispatchPageSnapshot,
  type EgoBrowserTransport,
  type EgoCliTransportOptions,
  type EgoScriptClockOptions,
  type OnlinePostDomProbeResult,
  type PassiveCaptureResult,
  type RpcBookingResult,
  type StockDrawerExecutionResult,
};

/** 真实 `ego lite`（`ego-browser nodejs --session`）常驻长连接 CDP 驱动实现。 */
export function createEgoCliTransport(opts: EgoCliTransportOptions = {}): EgoBrowserTransport {
  const runtime = createEgoScriptRuntime(opts);
  const {
    spaceName,
    sessionId,
    checkWriteAllowed,
    runTransportScript,
    ensureOriginSnippet,
    runEgoPage,
    finishNonPersistentSpace,
    recoverBrowserNetwork,
    buildNodePacedFetchSnippet,
  } = runtime;
  const passive = createPassiveCaptureMethods(runtime);
  const listingAndAddress = createListingAndAddressMethods(runtime, {
    fetchProductSkuPreview: passive.fetchProductSkuPreview,
  });

  return {
    supportsPipelinedSubmitHook: true,
    recoverBrowserNetwork,

    async close() {
      if (!sessionId) return;
      try {
        await runTransportScript<{ ok: boolean }>(
          (outFile) => `const fs = await import("node:fs"); const c = globalThis.__wxtzSessions?.[${JSON.stringify(spaceName)}]; if (c?.task) { try { await c.task.finish({ keep: [] }); } catch (e) { console.warn("[ego] close task.finish failed:", e?.message || e); } delete globalThis.__wxtzSessions[${JSON.stringify(spaceName)}]; } fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ok: true }), "utf8");`,
          { timeoutMs: 8000 },
        );
      } catch (err) {
        console.warn("[egoDriver] close session failed:", errMsg(err));
      }
    },

    capturePassiveJson: passive.capturePassiveJson,
    runDeltaProbe: passive.runDeltaProbe,
    captureMultiplexedSweep: passive.captureMultiplexedSweep,
    queryAftersalesByOrderIds: passive.queryAftersalesByOrderIds,
    fetchProductSkuPreview: passive.fetchProductSkuPreview,
    drainFrontierEvents: passive.drainFrontierEvents,
    triggerExportReport: passive.triggerExportReport,
    probeOnlinePostDom: passive.probeOnlinePostDom,

    executeDirectStockUpdate: listingAndAddress.executeDirectStockUpdate,
    executeCloneListing: listingAndAddress.executeCloneListing,
    executeStockDrawerUpdate: listingAndAddress.executeStockDrawerUpdate,
    executeAddressModalPrefill: listingAndAddress.executeAddressModalPrefill,

    async executeOnlinePostGroup({ input, locators, beforeSubmitClick, shouldAbort: callShouldAbort, lockToken }) {
      assertBrowserLockToken(lockToken, "executeOnlinePostGroup");
      assertOutboundDoudianOrderIds(input.targetOrderIds);
      const checkAborted = () => Boolean(callShouldAbort?.() || opts.shouldAbort?.());
      if (input.mode !== "assist_fill" && !input.dryRunReset) {
        const wNo = String(input.weaverNo ?? "").trim();
        checkWriteAllowed("dispatch_submit", wNo ? { weaverNos: [wNo] } : undefined);
      }
      const onlinePostRatePath = input.mode === "assist_fill" || input.dryRunReset ? DOUDIAN_API_ENDPOINTS.orderSearchList : DOUDIAN_API_ENDPOINTS.onlineSendCreateAndDeliver;

      if (input.preferDirectRpc !== false && (input.mode === "full_auto" || input.mode === "confirm_once" || Boolean(input.dryRunReset))) {
        const rpcOutcome = await runOnlinePostRpcGroup(runtime, {
          input,
          locators,
          onlinePostRatePath,
          beforeSubmitClick,
          checkAborted,
        });
        if (rpcOutcome) return rpcOutcome;
      }

      // Track B (Visual DOM)
      const phase1 = await runEgoPage<OnlinePostDomPhase1Result>({
        timeoutMs: 75_000, ratePath: onlinePostRatePath, forensicsSource: "executeOnlinePostGroup:domPhase1",
        captchaExpr: "Boolean(_out?.captchaDetected)", skipFinish: true,
        riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
        buildBody: () => `
const INPUT = ${JSON.stringify(input)}, LOC = ${JSON.stringify(locators)}, steps = [];
await page.cdp("Network.enable"); await page.events();
const reuseCheck = INPUT.reuseCurrentPage !== false ? await page.evaluate(async ({ loc }) => {
  ${DOM_HELPERS_JS}
  if (!(location.href || "").includes("/logistics/online-post")) return { reused: false };
  if (ensurePendingTab()) await sleepIn(350);
  if (!findOrderInput(loc)) return { reused: false };
  for (const c of document.querySelectorAll(".aurora-drawer-close, [class*='-drawer-close'], [aria-label='Close']")) if (isVis(c)) c.click();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  return { reused: true };
}, { loc: LOC }) : { reused: false };

if (reuseCheck?.reused) {
  steps.push("同页会话复用，跳过重进在线寄件页面");
  await page.evaluate(async ({ loc }) => { ${DOM_HELPERS_JS} await waitUntil(() => !findDrawer(loc.drawerContainer), 1200, 50); await sleepIn(60); }, { loc: LOC });
} else {
  await page.goto(LOC.pageUrl, { timeout: 35000 });
  await page.evaluate(async ({ loc }) => { ${DOM_HELPERS_JS} await waitUntil(() => isVis(findOrderInput(loc)), 6000, 80); await sleepIn(150); }, { loc: LOC });
}

const prepRows = await page.evaluate(async ({ inp, loc }) => {
  ${DOM_HELPERS_JS}
  const AFTERSALE_CLOSED_RE = globalThis[Symbol.for("app.rules.v1")].AFTERSALE_CLOSED_TEXT_STRIP_RE;
  const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|换货中|拦截中|补寄|仲裁|退款失败|订单已关闭|交易关闭|已取消/;
  const BUYER_RISK_RE = /改址|换地址|改地址|不要发|先别发|拦截|取消订单/, localSteps = [];
  for (const dlg of document.querySelectorAll("[role='dialog'], [class*='-modal-content']")) {
    if (!isVis(dlg) || /验证码|滑块|安全验证|余额不足|删除|退款|短信|新建地址|发起寄件|发货地址|发货物流商|预估总报价|寄件并发货/.test(norm(dlg))) continue;
    const close = findBtn([/^我知道了$/, /^已知晓$/, /^知道了$/, /^不再提示$/, /^稍后再说$/, /^关闭$/], dlg);
    if (close) { close.click(); localSteps.push("已关闭普通提示弹窗"); }
  }
  if (ensurePendingTab()) { localSteps.push("已切回「待寄件」标签页"); await waitUntil(() => isVis(findOrderInput(loc)), 1800, 60); }
  const afterSel = document.querySelector(loc.aftersaleStatusInput || "#aftersale_status")?.closest(".aurora-select, [class*='-select-selector'], [role='combobox']") || null;
  if (afterSel && isVis(afterSel) && !norm(afterSel).includes("无售后或售后关闭")) {
    afterSel.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); afterSel.click();
    const opt = await waitUntil(() => [...document.querySelectorAll("[class*='-select-item-option'], [role='option']")].find((o) => isVis(o) && /^无售后或售后关闭$/.test(norm(o, true))) || null, 1500, 50);
    if (opt) { opt.click(); localSteps.push("已套用原生「无售后或售后关闭」筛选"); await waitUntil(() => norm(afterSel).includes("无售后或售后关闭"), 800, 50); }
    else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  }
  const orderInput = findOrderInput(loc), targetIds = (inp.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean), targetSet = new Set(targetIds);
  const parentMap = inp.parentOrderIdByTarget && typeof inp.parentOrderIdByTarget === "object" ? inp.parentOrderIdByTarget : {};
  const targetsByParent = new Map();
  const addParentTarget = (parentId, tid) => {
    const p = String(parentId || "").trim();
    if (!p) return;
    const arr = targetsByParent.get(p);
    if (arr) { if (!arr.includes(tid)) arr.push(tid); }
    else targetsByParent.set(p, [tid]);
  };
  for (const tid of targetIds) {
    const mappedParent = String(parentMap[tid] || "").trim();
    if (mappedParent && mappedParent !== tid) addParentTarget(mappedParent, tid);
    if (/_\\d+$/.test(tid)) addParentTarget(tid.replace(/_\\d+$/, ""), tid);
  }
  const resolveDomIds = (rawIds) => {
    const out = new Set();
    const directHits = rawIds.filter((id) => targetSet.has(id));
    if (directHits.length > 0) {
      for (const id of directHits) out.add(id);
      return [...out];
    }
    for (const id of rawIds) {
      const mapped = targetsByParent.get(id);
      if (mapped) for (const tid of mapped) out.add(tid);
    }
    return [...out];
  };
  const searchIds = [...new Set(targetIds.map((id) => String(parentMap[id] || "").trim() || id.replace(/_\\d+$/, "")))], knownRefundSet = new Set((inp.knownRefundedOrderIds || []).map((s) => String(s).trim()));
  if (orderInput && isVis(orderInput) && searchIds.length > 0) {
    const getRowSig = () => [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis).map((tr) => tr.getAttribute("data-row-key") || norm(tr).slice(0, 48)).join("|");
    const prevSig = getRowSig();
    setNative(orderInput, searchIds.join(",")); localSteps.push("已填入 " + searchIds.length + " 笔逗号订单号串");
    const searchBtn = findBtn([new RegExp("^" + (loc.searchButtonText || "查询") + "$"), /^搜索$/, /^筛选$/]);
    if (searchBtn) {
      searchBtn.click(); localSteps.push("已触发列表查询");
      await waitUntil(() => {
        if ([...document.querySelectorAll("[class*='spin-spinning'], [class*='loading']")].some(isVis)) return false;
        const allSeen = new Set();
        for (const tr of [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis)) {
          const rk = (tr.getAttribute("data-row-key") || "").trim();
          if (/^\\d{18,22}$/.test(rk)) allSeen.add(rk);
          for (const id of extractIds(norm(tr))) allSeen.add(id);
        }
        return targetIds.every((id) => allSeen.has(id) || allSeen.has(id.replace(/_\\d+$/, "")) || (parentMap[id] && allSeen.has(String(parentMap[id]).trim()))) || getRowSig() !== prevSig || /暂无数据|无数据|未找到/.test(norm(document.querySelector("tbody") || document.body));
      }, 3000, 60);
      await sleepIn(80);
    }
  }
  const foundSet = new Set(), checkedSet = new Set(), rowRefundedSet = new Set(), riskOrders = [];
  for (const tr of [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis)) {
    const txt = norm(tr), rk = (tr.getAttribute("data-row-key") || "").trim();
    const rowAllIds = [...new Set(/^\\d{18,22}$/.test(rk) ? [rk, ...extractIds(txt)] : extractIds(txt))];
    const matched = resolveDomIds(rowAllIds);
    const cb = tr.querySelector("input[type='checkbox']");
    if (matched.length === 0) { if (cb?.checked && !cb.disabled) cb.click(); continue; }
    const isRef = ROW_REFUND_RE.test(txt.replace(AFTERSALE_CLOSED_RE, "")) || rowAllIds.some((id) => knownRefundSet.has(id)) || matched.some((id) => knownRefundSet.has(id) || (parentMap[id] && knownRefundSet.has(String(parentMap[id]).trim())));
    const isRisk = BUYER_RISK_RE.test(txt);
    for (const id of matched) { foundSet.add(id); if (isRef) rowRefundedSet.add(id); else if (isRisk) riskOrders.push(id); }
    if (isRef || isRisk) { if (cb?.checked && !cb.disabled) cb.click(); }
    else if (cb && !cb.disabled) { if (!cb.checked) cb.click(); for (const id of matched) checkedSet.add(id); }
  }
  const missingIds = targetIds.filter((id) => !foundSet.has(id));
  if (checkedSet.size) localSteps.push("已勾选 " + checkedSet.size + " 行目标订单");
  if (missingIds.length) localSteps.push("⚠️ 待寄件列表缺少 " + missingIds.length + " 笔目标单");
  if (rowRefundedSet.size) localSteps.push("⛔ 检测到 " + rowRefundedSet.size + " 笔退款/售后单，已拒绝勾选");
  if (riskOrders.length) localSteps.push("⚠️ 检测到 " + riskOrders.length + " 笔风险留言单，已拦下转人工");
  let drawerOpened = Boolean(findDrawer(loc.drawerContainer));
  if (!drawerOpened && !missingIds.length && !rowRefundedSet.size && !riskOrders.length && checkedSet.size) {
    const openBtn = findBtn([new RegExp("^" + (loc.openDrawerButtonText || "发起寄件") + "$")]);
    if (openBtn) { openBtn.click(); drawerOpened = true; localSteps.push("已点击「发起寄件」打开核对抽屉"); await waitUntil(() => Boolean(findDrawer(loc.drawerContainer)), 2500, 60); }
  }
  return { steps: localSteps, missingIds, rowRefundedIds: [...rowRefundedSet], riskOrders, checkedCount: checkedSet.size, drawerOpened };
}, { inp: INPUT, loc: LOC });
steps.push(...(prepRows.steps || []));

const prepDrawer = await page.evaluate(async ({ inp, loc, canFillDrawer }) => {
  ${DOM_HELPERS_JS}
  const localSteps = [];
  if (!canFillDrawer) return { steps: localSteps, matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0 };
  const drawer = findDrawer(loc.drawerContainer) || await waitUntil(() => findDrawer(loc.drawerContainer), 2500, 60);
  if (!drawer) { localSteps.push("⚠️ 未检测到「发起寄件」抽屉渲染"); return { steps: localSteps, matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0 }; }
  const matchesAddr = (optText, weaverNo) => {
    const clean = String(weaverNo || "").trim();
    if (!clean) return false;
    const esc = clean.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
    return new RegExp("(?<![A-Z0-9])" + esc + "(?![A-Z0-9])", "i").test(String(optText || ""));
  };
  const locAddrMatch = (() => {
    if (!loc.senderAddressTrigger) return null;
    try {
      return [...drawer.querySelectorAll(loc.senderAddressTrigger)].find((el) => isVis(el) && !/物流服务|商品名称|订单备注/.test(norm(el.parentElement || el))) || null;
    } catch (e) { console.warn("[ego] senderAddressTrigger selector failed:", e?.message || e); return null; }
  })();
  const auroraInp = drawer.querySelector("input.aurora-select-input");
  const addrSel = (locAddrMatch ? (locAddrMatch.tagName === "INPUT" ? (locAddrMatch.closest(".aurora-select, [class*='-select-selector'], [class*='sender'], [class*='address']") || locAddrMatch.parentElement) : locAddrMatch) : null)
    || (auroraInp && isVis(auroraInp) ? (auroraInp.closest(".aurora-select, [class*='-select-selector'], [class*='sender'], [class*='address']") || auroraInp.parentElement) : null)
    || [...drawer.querySelectorAll(".aurora-select, [class*='-select-selector'], [role='combobox'], [class*='sender'] select")].find((el) => isVis(el) && !/物流服务|商品名称|订单备注/.test(norm(el.parentElement || el)))
    || drawer.querySelector("[class*='sender'] select, [class*='address'] select") || null;
  let matchedOptionsText = [], duplicateAddressDetected = false, verifiedUniqueAddressCount = 0;
  const cleanNo = String(inp.weaverNo || "").trim();
  const getAddrOpts = () => {
    const std = [...document.querySelectorAll("[class*='-select-item-option'], [role='option']")].filter((o) => isVis(o) && norm(o).length >= 6 && !/^\\d{6,14}$/.test(norm(o)));
    if (std.length) return std;
    const pop = [...document.querySelectorAll("[class*='popover'], [class*='popup'], [class*='dropdown']")].find((p) => isVis(p) && p !== drawer && !p.contains(drawer) && /新建地址|省|市|1[3-9]\\d/.test(norm(p)));
    return pop ? [...pop.querySelectorAll("li, [data-addr-option], div")].filter((el) => {
      if (!isVis(el) || el.querySelector("input, textarea")) return false;
      const t = norm(el), r = el.getBoundingClientRect();
      return t.length >= 8 && t.length <= 260 && !t.includes("新建地址") && r.height >= 20 && r.height <= 120 && r.width >= 160;
    }) : [];
  };
  if (addrSel && cleanNo) {
    if (addrSel.tagName === "SELECT") {
      const hits = [...addrSel.options].filter((o) => matchesAddr(o.textContent || "", cleanNo));
      matchedOptionsText = hits.map((o) => (o.textContent || "").trim());
      verifiedUniqueAddressCount = matchedOptionsText.length; duplicateAddressDetected = verifiedUniqueAddressCount > 1;
      if (verifiedUniqueAddressCount === 1) { addrSel.value = hits[0].value; addrSel.dispatchEvent(new Event("change", { bubbles: true })); localSteps.push("唯一命中并选中发件地址：" + matchedOptionsText[0].slice(0, 42)); }
      else localSteps.push(duplicateAddressDetected ? "⛔ 命中 " + verifiedUniqueAddressCount + " 条重复地址，已中止选址" : "⚠️ 未在地址列表唯一命中 " + cleanNo);
    } else {
      const trigger = addrSel.querySelector("[class*='-select-selector']") || addrSel;
      trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); trigger.click();
      const findSearch = () => [...document.querySelectorAll("input")].find((el) => isVis(el) && !el.disabled && !el.readOnly && /联系人|联系电话|详细地址|搜索地址|请输入/.test(el.getAttribute("placeholder") || ""))
        || (auroraInp && isVis(auroraInp) && !auroraInp.disabled && !auroraInp.readOnly ? auroraInp : null);
      await waitUntil(() => Boolean(findSearch()) || getAddrOpts().length > 0, 1500, 50);
      const searchInp = findSearch();
      if (searchInp) { setNative(searchInp, cleanNo); searchInp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await waitUntil(() => getAddrOpts().some((o) => matchesAddr(norm(o), cleanNo)), 1500, 50); }
      if (!getAddrOpts().some((o) => matchesAddr(norm(o), cleanNo))) {
        const firstOpt = getAddrOpts()[0];
        let scroller = firstOpt ? firstOpt.parentElement : null;
        while (scroller && scroller !== document.body && scroller.scrollHeight <= scroller.clientHeight + 8) scroller = scroller.parentElement;
        if (scroller && scroller !== document.body) {
          for (let step = 0; step < 30; step++) {
            if (getAddrOpts().some((o) => matchesAddr(norm(o), cleanNo))) break;
            const prevTop = scroller.scrollTop;
            scroller.scrollTop = Math.min(scroller.scrollHeight, prevTop + Math.max(160, Math.floor(scroller.clientHeight * 0.8)));
            await sleepIn(120);
            if (scroller.scrollTop <= prevTop) break;
          }
        }
      }
      const rawHits = getAddrOpts().filter((o) => matchesAddr(norm(o), cleanNo));
      const leafHits = rawHits.filter((el) => !rawHits.some((other) => other !== el && el.contains(other)));
      matchedOptionsText = leafHits.map((h) => norm(h));
      verifiedUniqueAddressCount = leafHits.length; duplicateAddressDetected = verifiedUniqueAddressCount > 1;
      if (verifiedUniqueAddressCount === 1) {
        const cardSel = loc.carrierCardSelector || "[class*='expressCard__'], [class*='express-card'], [class*='carrier'], [role='radio']";
        const getQuoteSig = () => [...drawer.querySelectorAll(cardSel)].filter(isVis).map((el) => norm(el).slice(0, 48)).join("|");
        const prevAddr = norm(addrSel), prevSig = getQuoteSig(), targetEl = leafHits[0];
        targetEl.scrollIntoView({ block: "nearest" }); targetEl.click();
        await waitUntil(() => norm(addrSel).toUpperCase().includes(cleanNo.toUpperCase()), 1200, 50);
        if (norm(addrSel) !== prevAddr) {
          const qs = Date.now();
          await waitUntil(() => ![...drawer.querySelectorAll("[class*='spin-spinning'], [class*='loading']")].some(isVis) && ((getQuoteSig() && getQuoteSig() !== prevSig) || (Date.now() - qs >= 350 && Boolean(getQuoteSig()))), 1200, 60);
        } else await sleepIn(120);
        localSteps.push("唯一命中并选中发件地址：" + matchedOptionsText[0].slice(0, 42));
      } else {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        localSteps.push(duplicateAddressDetected ? "⛔ 命中 " + verifiedUniqueAddressCount + " 条重复地址，已中止选址" : "⚠️ 未在地址下拉唯一命中 " + cleanNo);
      }
    }
  }
  const collectCards = () => {
    const list = [], seen = new Set();
    const fallbackCardSel = "[class*='expressCard__'], [class*='express-card'], [class*='carrier'], [role='radio']";
    const primaryEls = loc.carrierCardSelector ? [...drawer.querySelectorAll(loc.carrierCardSelector)] : [];
    const cardEls = primaryEls.length > 0 ? primaryEls : [...drawer.querySelectorAll(fallbackCardSel)];
    for (const el of cardEls) {
      if (!isVis(el) || /disabled/i.test(String(el.className || ""))) continue;
      const t = norm(el), code = t && t.length <= 160 ? normCarrier(t) : "";
      if (!code || seen.has(code)) continue;
      seen.add(code);
      const pm = /[¥￥]\\s*(\\d+(?:\\.\\d{1,2})?)/.exec(t);
      list.push({ el, code, text: t, priceFen: pm ? Math.round(Number.parseFloat(pm[1]) * 100) : 999999 });
    }
    return list;
  };
  let cards = collectCards();
  for (let w = 0; w < 50 && (cards.length === 0 || cards.every((c) => c.priceFen >= 999999)); w++) { await sleepIn(100); cards = collectCards(); }
  const chosen = pickBestCarrier(cards, inp, false);
  if (chosen) {
    const activeSel = "[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i]";
    const alreadyActive = Boolean(drawer.querySelector(activeSel) && normCarrier(norm(drawer.querySelector(activeSel))) === chosen.code);
    if (!alreadyActive || !/(?:预估总报价|物流费共计|物流费)[：:\\s]*[¥￥]?\\s*\\d+/.test(norm(drawer))) {
      chosen.el.scrollIntoView({ block: "nearest" }); chosen.el.click();
      for (let w = 0; w < 35; w++) {
        await sleepIn(100);
        const aEl = drawer.querySelector(activeSel);
        if (aEl && normCarrier(norm(aEl)) === chosen.code && /(?:预估总报价|物流费共计|物流费)[：:\\s]*[¥￥]?\\s*\\d+/.test(norm(drawer))) break;
      }
    }
    localSteps.push((alreadyActive ? "当前已选中合规快递（跳过重复点击）：" : "已选择合规快递：") + chosen.text.slice(0, 32));
  }
  return { steps: localSteps, matchedAddressOptions: matchedOptionsText, duplicateAddressDetected, verifiedUniqueAddressCount };
}, { inp: INPUT, loc: LOC, canFillDrawer: prepRows.drawerOpened });
steps.push(...(prepDrawer.steps || []));

const readSnapshot = () => page.evaluate(({ loc, addrScan, targetIds, parentOrderIdByTarget, knownRefundIds }) => {
  ${DOM_HELPERS_JS}
  const drawer = findDrawer(loc.drawerContainer), scope = drawer || document, targetSet = new Set(targetIds || []);
  const parentMap = parentOrderIdByTarget && typeof parentOrderIdByTarget === "object" ? parentOrderIdByTarget : {};
  const knownRefundSet = new Set((knownRefundIds || []).map((s) => String(s).trim()).filter(Boolean));
  const targetsByParent = new Map();
  const addParentTarget = (parentId, tid) => {
    const p = String(parentId || "").trim();
    if (!p) return;
    const arr = targetsByParent.get(p);
    if (arr) { if (!arr.includes(tid)) arr.push(tid); }
    else targetsByParent.set(p, [tid]);
  };
  for (const tid of targetSet) {
    const mappedParent = String(parentMap[tid] || "").trim();
    if (mappedParent && mappedParent !== tid) addParentTarget(mappedParent, tid);
    if (/_\\d+$/.test(tid)) addParentTarget(tid.replace(/_\\d+$/, ""), tid);
  }
  const resolveIds = (rawIds) => {
    const out = new Set();
    const directHits = rawIds.filter((id) => targetSet.has(id));
    if (directHits.length > 0) {
      for (const id of directHits) out.add(id);
      return [...out];
    }
    for (const id of rawIds) {
      const mapped = targetsByParent.get(id);
      if (mapped) for (const tid of mapped) out.add(tid);
    }
    return [...out];
  };
  const AFTERSALE_CLOSED_RE = globalThis[Symbol.for("app.rules.v1")].AFTERSALE_CLOSED_TEXT_STRIP_RE;
  const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|换货中|拦截中|补寄|仲裁|退款失败|订单已关闭|交易关闭|已取消/;
  let selectedOrderIds = [];
  if (drawer) {
    const cleanText = (txt) => String(txt || "").replace(/\\d+天(?:极速退|无理由)/g, "").replace(/商品单ID[:：\\s]*\\d+/g, "");
    const drawerRows = [...drawer.querySelectorAll("tbody tr, [class*='order-item'], [class*='row']")].filter(isVis);
    if (drawerRows.length > 0) {
      selectedOrderIds = [...new Set(drawerRows.flatMap((row) => { const ids = extractIds(cleanText(row.textContent || "")); const hit = resolveIds(ids); return hit.length ? hit : ids; }))];
    }
    if (selectedOrderIds.length === 0) {
      const rawDrawerIds = extractIds(cleanText(drawer.textContent || ""));
      const hitDrawer = resolveIds(rawDrawerIds);
      selectedOrderIds = hitDrawer.length ? hitDrawer : rawDrawerIds;
    } else if (targetSet.size > 0) {
      const coveredRaw = new Set(drawerRows.flatMap((r) => extractIds(cleanText(r.textContent || ""))));
      const extra = extractIds(cleanText(drawer.textContent || "")).filter((id) => !targetSet.has(id) && !targetsByParent.has(id) && !coveredRaw.has(id));
      if (extra.length) selectedOrderIds = [...new Set([...selectedOrderIds, ...extra])];
    }
  }
  if (selectedOrderIds.length === 0) {
    selectedOrderIds = [...new Set([...document.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && tr.querySelector("input[type='checkbox']:checked")).flatMap((tr) => { const raw = extractIds(tr.textContent || ""); const hit = resolveIds(raw); return hit.length ? hit : raw; }))];
  }
  const rowRefundedOrderIds = [...new Set([...scope.querySelectorAll("tbody tr")].filter(isVis).flatMap((tr) => {
    const t = norm(tr), rk = (tr.getAttribute("data-row-key") || "").trim();
    const rowAllIds = [...new Set(/^\\d{18,22}$/.test(rk) ? [rk, ...extractIds(t)] : extractIds(t))];
    const resolvedRowIds = resolveIds(rowAllIds);
    const isRef = ROW_REFUND_RE.test(t.replace(AFTERSALE_CLOSED_RE, ""))
      || rowAllIds.some((id) => knownRefundSet.has(id) || knownRefundSet.has(id.replace(/_\\d+$/, "")))
      || resolvedRowIds.some((id) => knownRefundSet.has(id) || knownRefundSet.has(id.replace(/_\\d+$/, "")) || (parentMap[id] && knownRefundSet.has(String(parentMap[id]).trim())));
    return isRef ? [...new Set([...rowAllIds, ...resolvedRowIds])] : [];
  }))];
  const blockingAlerts = [];
  for (const m of document.querySelectorAll("[role='dialog'], [role='alert'], [class*='-modal-content'], [class*='-message-error'], [class*='captcha'], [class*='verify']")) {
    if (isVis(m) && !(drawer && (m === drawer || m.contains(drawer) || drawer.contains(m))) && /验证码|滑块|安全验证|余额不足|欠费|超区|无法下单|下单失败|登录已过期/.test(norm(m))) blockingAlerts.push(norm(m).slice(0, 120));
  }
  for (const w of scope.querySelectorAll("[role='alert'], [class*='-alert'], [class*='-warning'], [class*='-tag'], [class*='badge'], [class*='risk'], [class*='tip']")) {
    const t = isVis(w) ? norm(w) : "";
    if (t && t.length <= 160 && /改址|改地址|地址变更|地址修改|修改地址|地址已修改|地址异常|偏远|超区|停发|不可达|无法下单|无法寄件|转寄|换地址|风控审核|平台风控|平台拦截|物流拦截|拦截中|延迟发货审核|双地址|地址不详|不要发|先别发|取消订单/.test(t)) blockingAlerts.push("页面存在地址/发货预警：" + t.slice(0, 100));
  }
  const domRowDigestParts = [];
  for (const tr of [...scope.querySelectorAll("tbody tr, [class*='order-item']")].filter(isVis)) {
    const t = norm(tr), rowIds = extractIds(t);
    if (!rowIds.length || (targetSet.size > 0 && !rowIds.some((id) => targetSet.has(id) || targetsByParent.has(id)))) continue;
    domRowDigestParts.push(t);
    const remHit = /新疆|西藏|青海|宁夏|内蒙古|海南|香港|澳门|台湾/.exec(t);
    if (remHit) blockingAlerts.push("订单行检测到偏远/特殊地区（" + remHit[0] + "），禁止自动发件");
  }
  const locAddrEl = (() => {
    if (!loc.senderAddressTrigger) return null;
    try { return [...scope.querySelectorAll(loc.senderAddressTrigger)].find(isVis) || null; }
    catch (e) { console.warn("[ego] senderAddressTrigger selector failed:", e?.message || e); return null; }
  })();
  const selNative = (locAddrEl?.tagName === "SELECT" ? locAddrEl : null) || scope.querySelector("[class*='sender'] select, [class*='address'] select");
  const locAddrVal = locAddrEl ? (String(locAddrEl.value || "").trim() || norm(locAddrEl)) : "";
  const selectedAddressText = selNative?.selectedOptions?.[0]
    ? (selNative.selectedOptions[0].textContent || "").trim()
    : (locAddrVal
      || norm(scope.querySelector(drawer ? ".aurora-select-selection-item, [class*='sender'] [class*='-select-selection-item'], [class*='address'] [class*='-select-selection-item'], .aurora-select" : "[class*='sender'] [class*='-select-selection-item'], [class*='address'] [class*='-select-selection-item']")));
  const CARRIER_RE = /(中通快递|韵达快递|圆通快递|申通快递|极兔速递|京东物流|顺丰速运|邮政快递|中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)/;
  let selectedCarrierText = "";
  const unavailableCarriers = [...new Set([...scope.querySelectorAll("[class*='expressCard__'], [class*='express-card'], [class*='carrier'], [role='radio']")].filter((el) => isVis(el) && (/disabled/i.test(String(el.className || "")) || !/[¥￥]\\s*\\d+/.test(norm(el)))).map((el) => normCarrier(norm(el), false)).filter(Boolean))];
  for (const el of scope.querySelectorAll("[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i], [aria-checked='true']")) {
    const hit = isVis(el) ? CARRIER_RE.exec(norm(el))?.[1] : null;
    if (hit) { selectedCarrierText = hit; break; }
  }
  const scopeText = norm(scope);
  const fm = /(?:预估总报价|物流费共计|运费合计|预估运费|预计运费|实付运费)[：:\\s]*[¥￥]\\s*(\\d{1,5}(?:\\.\\d{1,2})?)(?!\\d)/.exec(scopeText)
    || /(?:预估总报价|物流费共计|运费合计|实付运费)[^¥￥\\d]{0,12}[¥￥]?\\s*(\\d{1,5}(?:\\.\\d{1,2})?)(?!\\d)/.exec(scopeText);
  const perPackageFreightFen = drawer
    ? [...drawer.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && extractIds(norm(tr)).length > 0).map((tr) => { const t = norm(tr), pm = /物流费[：:\\s]*[¥￥]?\\s*(\\d+(?:\\.\\d{1,2})?)/.exec(t); return pm ? Math.round(Number.parseFloat(pm[1]) * 100) : 0; }) : [];
  const hasVerifiedAddr = (addrScan.verifiedUniqueAddressCount ?? 0) > 0;
  return {
    selectedOrderIds,
    matchedAddressOptions: hasVerifiedAddr && addrScan.matchedAddressOptions?.length ? addrScan.matchedAddressOptions : [],
    duplicateAddressDetected: Boolean(addrScan.duplicateAddressDetected),
    verifiedUniqueAddressCount: addrScan.verifiedUniqueAddressCount ?? 0,
    selectedAddressText, selectedCarrierText, ...(unavailableCarriers.length ? { unavailableCarriers } : {}), estimatedFreightFen: fm ? Math.round(Number.parseFloat(fm[1]) * 100) : null,
    ...(perPackageFreightFen.length ? { perPackageFreightFen } : {}), blockingAlerts: [...new Set(blockingAlerts)], rowRefundedOrderIds, _domRowDigest: domRowDigestParts.sort().join("||"),
  };
}, { loc: LOC, addrScan: prepDrawer, targetIds: INPUT.targetOrderIds || [], parentOrderIdByTarget: INPUT.parentOrderIdByTarget || {}, knownRefundIds: INPUT.knownRefundedOrderIds || [] });

${buildNodePacedFetchSnippet()}
${ONLINE_POST_ORDER_PARSER_JS}
const queryLiveBackend = async () => {
  try {
    const proto = await page.evaluate(() => String(location.protocol || "")).catch((e) => { console.warn("[ego] read location.protocol failed:", e?.message || e); return ""; });
    if (!/^https?:$/.test(proto)) return { supported: false };
    const cleanTargets = (INPUT.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean);
    if (!cleanTargets.length) return { supported: false };
    const parentMap = INPUT.parentOrderIdByTarget && typeof INPUT.parentOrderIdByTarget === "object" ? INPUT.parentOrderIdByTarget : {};
    const knownRefundSet = new Set((INPUT.knownRefundedOrderIds || []).map((s) => String(s).trim()).filter(Boolean));
    const searchIds = [...new Set(cleanTargets.map((id) => String(parentMap[id] || "").trim() || id.replace(/_\\d+$/, "")))];
    const maxPages = 20, reqPageSize = 100, allRows = [];
    let total = 0, effectivePageSize = reqPageSize, truncated = false;
    for (let p = 0; p < maxPages; p++) {
      if (p > 0) await sleep(80);
      const res = await safeFetchJson(buildOnlinePostSearchUrl(searchIds, p), { credentials: "include" }, 5000);
      if (res.captchaDetected || res.authRedirected) {
        return { supported: true, captchaDetected: Boolean(res.captchaDetected), authRedirected: Boolean(res.authRedirected), blockingAlerts: [res.authRedirected ? "DOM 双快照复核期间抖店登录失效" : "DOM 双快照复核期间触发抖店安全验证"], refundedIds: [], fingerprints: {} };
      }
      const badCode = firstNonZeroDoudianBizCode(res.body);
      if (!res.ok || !Array.isArray(res.body?.data) || badCode !== undefined) {
        return { supported: true, blockingAlerts: ["DOM 双快照后端复核接口异常（" + (badCode !== undefined ? "code=" + String(badCode) : (res.reason || "HTTP " + String(res.status ?? "error"))) + "），按 Fail-Closed 中止自动发件"], refundedIds: [], fingerprints: {} };
      }
      const rows = res.body.data;
      allRows.push(...rows);
      const pt = Number(res.body?.total ?? res.body?.count ?? 0);
      if (Number.isFinite(pt) && pt > total) total = pt;
      if (p === 0 && rows.length > 0 && rows.length < effectivePageSize && (total > rows.length || (total === 0 && (searchIds.length > rows.length || cleanTargets.length > rows.length || hasUnseenOnlinePostTargets(allRows, cleanTargets, searchIds))))) effectivePageSize = rows.length;
      if (rows.length === 0) { if (total > 0 && allRows.length < total) truncated = true; break; }
      if (total > 0 && allRows.length >= total) break;
      if (total === 0 && rows.length < effectivePageSize) break;
      if (p === maxPages - 1 && ((total > 0 && allRows.length < total) || (total === 0 && rows.length >= effectivePageSize))) truncated = true;
    }
    const parsed = parseOnlinePostOrders({ data: allRows, total }, new Set(cleanTargets), knownRefundSet, false);
    const liveAlerts = [...parsed.riskAlerts];
    const refundedIds = [...parsed.rowRefundedOrderIds];
    if (truncated) liveAlerts.push("DOM 双快照后端复核分页不完整，按 Fail-Closed 中止自动发件");
    const foundSet = new Set([...parsed.selectedOrderIds, ...refundedIds]);
    const missingTargets = cleanTargets.filter((id) => !foundSet.has(id));
    if (missingTargets.length > 0) {
      liveAlerts.push("DOM 双快照后端待寄件复核缺失目标单（可能已进入售后或已取消）：" + missingTargets.slice(0, 5).join(","));
      refundedIds.push(...missingTargets);
    }
    return { supported: true, blockingAlerts: [...new Set(liveAlerts)], refundedIds: [...new Set(refundedIds)], fingerprints: parsed.addressFingerprints };
  } catch (e) {
    return { supported: true, blockingAlerts: ["DOM 双快照后端复核异常：" + String(e?.message || e).slice(0, 100)], refundedIds: [], fingerprints: {} };
  }
};

const rawFirst = await readSnapshot(), liveFirst = await queryLiveBackend();
await sleep(500);
const rawSecond = await readSnapshot(), liveSecond = await queryLiveBackend();
const mergeLive = (rawSnap, live) => {
  const { _domRowDigest, ...clean } = rawSnap;
  if (live?.supported) {
    clean.blockingAlerts = [...new Set([...(clean.blockingAlerts || []), ...(live.blockingAlerts || [])])];
    clean.rowRefundedOrderIds = [...new Set([...(clean.rowRefundedOrderIds || []), ...(live.refundedIds || [])])];
  }
  return clean;
};
const firstSnapshot = mergeLive(rawFirst, liveFirst), secondSnapshot = mergeLive(rawSecond, liveSecond);
if (rawFirst._domRowDigest && rawSecond._domRowDigest && rawFirst._domRowDigest !== rawSecond._domRowDigest) {
  secondSnapshot.blockingAlerts = [...new Set([...secondSnapshot.blockingAlerts, "二次复核期间页面订单行内容发生变化，已中止下单"])];
}
if (liveFirst?.supported && liveSecond?.supported) {
  const fp1 = liveFirst.fingerprints || {}, fp2 = liveSecond.fingerprints || {};
  const diffK = [...new Set([...Object.keys(fp1), ...Object.keys(fp2)])].find((k) => fp1[k] !== fp2[k]);
  if (diffK) secondSnapshot.blockingAlerts = [...new Set([...secondSnapshot.blockingAlerts, "订单 " + diffK + " 在 DOM 双快照 500ms 期间后端状态/收货地址发生变更，已中止下单"])];
}
const allAlerts = [...(firstSnapshot.blockingAlerts || []), ...(secondSnapshot.blockingAlerts || [])];
return {
  firstSnapshot, secondSnapshot, steps,
  captchaDetected: Boolean(liveFirst?.captchaDetected || liveSecond?.captchaDetected || allAlerts.some((a) => ${DOUDIAN_CAPTCHA_ERR_RE.toString()}.test(String(a)))),
  authRedirected: Boolean(liveFirst?.authRedirected || liveSecond?.authRedirected || allAlerts.some((a) => ${DOUDIAN_AUTH_ERR_RE.toString()}.test(String(a)))),
};`,
      });

      const wrapTrackB = (r: Omit<DispatchGroupExecutionResult, "outcome">): DispatchGroupExecutionResult => ({
        ...r,
        outcome: toDispatchExecutionOutcome(r),
      });
      const gateVerdict = verifyOnlinePostSnapshotsBeforeSubmit(input, phase1.firstSnapshot, phase1.secondSnapshot);
      const steps = [...(phase1.steps ?? [])];
      const riskBlocked = Boolean(phase1.authRedirected || phase1.captchaDetected);
      if (riskBlocked || (!gateVerdict.passed && input.mode !== "assist_fill" && !input.dryRunReset)) {
        const riskErr = phase1.authRedirected
          ? "AUTH_EXPIRED: 抖店登录已失效，已中止发件"
          : phase1.captchaDetected
            ? "CAPTCHA_REQUIRED: 触发抖店安全验证，已中止发件"
            : undefined;
        steps.push(`⛔ Node 5 锁校验未通过（未点击提交）：${riskErr ?? gateVerdict.reason ?? "安全锁拦截"}`);
        await finishNonPersistentSpace();
        return wrapTrackB({
          ok: !riskBlocked,
          firstSnapshot: phase1.firstSnapshot,
          secondSnapshot: phase1.secondSnapshot,
          submitted: false,
          ...(phase1.authRedirected ? { authRedirected: true } : {}),
          ...(phase1.captchaDetected ? { captchaDetected: true } : {}),
          capturedTrackingNos: [],
          steps,
          ...(riskErr ? { error: riskErr } : {}),
        });
      }
      if (input.mode === "full_auto" && !input.dryRunReset) {
        const abortTrackB = async (): Promise<DispatchGroupExecutionResult> => {
          steps.push("⛔ 收到停止/熔断指令，DOM Phase 3 下单前已中止（未提交）");
          await finishNonPersistentSpace();
          return wrapTrackB({
            ok: true,
            firstSnapshot: phase1.firstSnapshot,
            secondSnapshot: phase1.secondSnapshot,
            submitted: false,
            ambiguous: false,
            capturedTrackingNos: [],
            steps,
          });
        };
        if (checkAborted()) return abortTrackB();
        try {
          if (beforeSubmitClick) await beforeSubmitClick();
        } catch (err) {
          if (err instanceof AbortedBeforeSubmitError || checkAborted()) return abortTrackB();
          throw err;
        }
        if (checkAborted()) return abortTrackB();
      }

      return runOnlinePostDomPhase3(runtime, {
        input,
        locators,
        onlinePostRatePath,
        phase1,
        steps,
      });
    },

    async cancelOnlinePostPickup({ externalOrderId, trackingNo, weaverNo, locators, lockToken }) {
      assertBrowserLockToken(lockToken, "cancelOnlinePostPickup");
      const outboundOid = assertOutboundDoudianOrderId(externalOrderId);
      const wNo = String(weaverNo ?? opts.getPendingCancelWeaverNo?.() ?? "").trim();
      checkWriteAllowed("cancel_pickup", wNo ? { weaverNos: [wNo] } : undefined);
      const pageUrl = locators.pageUrl || DOUDIAN_PAGE_URLS.onlinePost, cleanTrack = (trackingNo ?? "").trim();
      const raw = await runEgoPage<
        Partial<CancelPickupExecutionResult> & { finalObs?: { afterRowText?: string; pageCancelledText?: boolean; isLoading: boolean; hasExplicitEmptyState: boolean; renderedRowCount: number } }
      >({
        timeoutMs: 85_000, ratePath: DOUDIAN_API_ENDPOINTS.onlineSendCancelTrackNos, forensicsSource: "cancelOnlinePostPickup",
        captchaExpr: `Boolean(_out?.detail && ${DOUDIAN_CAPTCHA_ERR_RE.toString()}.test(String(_out.detail)))`,
        riskFlags: (r) => ({ captchaDetected: Boolean(r.detail && DOUDIAN_CAPTCHA_ERR_RE.test(r.detail)), authRedirected: Boolean(r.detail && DOUDIAN_AUTH_ERR_RE.test(r.detail)) }),
        buildBody: () => `
const LOC = ${JSON.stringify(locators)}, TARGET_OID = ${JSON.stringify(outboundOid)}, TARGET_TRACK = ${JSON.stringify(cleanTrack)};
${ensureOriginSnippet(pageUrl, 2200)}
if (${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(await page.url()))) return { outcome: "cancel_failed", detail: "AUTH_EXPIRED: 抖店登录已失效，无法自动取消寄件" };
${buildNodePacedFetchSnippet()}
const rpcCancel = await (async ({ oid, track }) => {
  const PICKED_UP = new Set(["collected", "on_the_way", "delivering", "wait_pick", "signed", "returned"]);
  const CANCELLED = new Set(${JSON.stringify([...CANCELLED_DOUDIAN_TRACK_STATUSES])});
  const queryTokens = [...new Set([track, oid].filter(Boolean))];
  const isBizOkBody = (b) => Boolean(b && typeof b === "object" && !Array.isArray(b) && !firstNonZeroDoudianBizCode(b));
  const fmtRiskDetail = (r, prefix) => {
    const tag = r.authRedirected ? "AUTH_EXPIRED: " : "CAPTCHA_REQUIRED: ";
    const extra = [r.verifyType, r.reason].filter(Boolean).join(" / ");
    return tag + prefix + (r.authRedirected ? "登录已失效" : "触发抖店安全验证，请人工处理") + (extra ? "（" + extra + "）" : "");
  };
  const matchesPkg = (pkg) => {
    if (!pkg || typeof pkg !== "object") return false;
    const pt = String(pkg.tracking_no || "").trim();
    if (track && pt && pt !== track) return false;
    const hit = (Array.isArray(pkg.order_list) ? pkg.order_list : []).some((o) => String(o?.shop_order_id || "").trim() === oid || (Array.isArray(o?.product_item) && o.product_item.some((p) => String(p?.item_order_id || "").trim() === oid)));
    return hit || (Boolean(track) && pt === track);
  };
  const findPkg = async (errPrefix) => {
    for (const qt of queryTokens) {
      for (const st of ["deliver_goods_finish", "deliver_goods_wait"]) {
        const r = await safeFetchJson("${DOUDIAN_API_ENDPOINTS.onlineSendSearchPackageList}?appid=1&source=online_send&deliver_type=5&deliver_goods_status=" + st + "&package_type=0&page=0&pageSize=50&order=desc&order_by=fetch_tracking_no_time&receiver_address=%5B%5D&order_id_or_track_no=" + encodeURIComponent(qt) + "&_bid=ffa_order&aid=4272", { credentials: "include" }, 11000);
        if (r.captchaDetected || r.authRedirected) return { riskErr: fmtRiskDetail(r, errPrefix) };
        const hit = r.ok && isBizOkBody(r.body) && Array.isArray(r.body?.data) ? r.body.data.find(matchesPkg) : null;
        if (hit) return { pkg: hit };
      }
    }
    return { pkg: null };
  };
  const found = await findPkg("取消寄件查询");
  if (found.riskErr) return { handled: true, outcome: "cancel_failed", detail: found.riskErr };
  if (!found.pkg) return { handled: false };
  const pkgTrack = String(found.pkg.tracking_no || track || "").trim(), pkgCarrier = String(found.pkg.logistics_company_code || "").trim(), pkgStatus = String(found.pkg.online_send_track_status || "").trim().toLowerCase();
  const buttons = Array.isArray(found.pkg.buttons) ? found.pkg.buttons.map(String) : [];
  if (CANCELLED.has(pkgStatus)) return { handled: true, outcome: "cancelled", trackingNo: pkgTrack, detail: "抖店寄件单已处于取消状态（" + pkgStatus + "）" };
  if (PICKED_UP.has(pkgStatus)) return { handled: true, outcome: "already_picked_up", trackingNo: pkgTrack, detail: "快递已揽收或已在途（" + pkgStatus + "），自动升格在途拦截" };
  if (!buttons.includes("cancel_online_send")) return { handled: false };
  if (!pkgTrack || !pkgCarrier) return { handled: false };
  const cRes = await safeFetchJson("${DOUDIAN_API_ENDPOINTS.onlineSendCancelTrackNos}?_bid=ffa_order&aid=4272", {
    method: "POST", credentials: "include", headers: { "content-type": "application/json" },
    body: JSON.stringify({ appid: 1, tab: 1, cancel_list: [{ tracking_no: pkgTrack, logistics_company_code: pkgCarrier }], cancel_reason_list: ["不想寄/下错单了"] }),
  }, 11000);
  if (cRes.captchaDetected || cRes.authRedirected) return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: fmtRiskDetail(cRes, "取消寄件") };
  if (!cRes.ok || !cRes.body || typeof cRes.body !== "object") return { handled: false };
  const cData = cRes.body.data && typeof cRes.body.data === "object" ? cRes.body.data : {};
  const failList = Array.isArray(cData.fail_list) ? cData.fail_list : [], successList = Array.isArray(cData.success_list) ? cData.success_list : [];
  if (failList.length) {
    const fm = String(failList[0]?.fail_msg || cRes.body.msg || "取消寄件失败");
    const picked = /已揽收|已取件|已收件|已发出|待自提|运输中|派送中|派件中|已签收/.test(fm);
    return { handled: true, outcome: picked ? "already_picked_up" : "cancel_failed", trackingNo: pkgTrack, detail: (picked ? "取消时发现快递已被揽收：" : "直连取消寄件失败：") + fm };
  }
  if (isBizOkBody(cRes.body)) {
    if (successList.some((x) => (typeof x === "string" ? x.trim() : String(x?.tracking_no || "").trim()) === pkgTrack)) {
      return { handled: true, outcome: "cancelled", trackingNo: pkgTrack, detail: "已通过在线寄件直连 RPC 取消预约快递单并核验成功" };
    }
    const verify = await findPkg("取消后核验");
    if (verify.riskErr) return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: verify.riskErr };
    if (verify.pkg) {
      const afterSt = String(verify.pkg.online_send_track_status || "").trim().toLowerCase();
      if (CANCELLED.has(afterSt)) return { handled: true, outcome: "cancelled", trackingNo: pkgTrack, detail: "已通过在线寄件直连 RPC 取消预约快递单并经 searchPackageList 回读确认（" + afterSt + "）" };
      if (PICKED_UP.has(afterSt)) return { handled: true, outcome: "already_picked_up", trackingNo: pkgTrack, detail: "取消后回读发现快递已揽收或在途（" + afterSt + "），自动升格在途拦截" };
      return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: "取消接口返回空 success_list 且回读状态仍为 " + (afterSt || "未取消") + "，未确认取消" };
    }
    return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: "取消接口返回空 success_list 且回读未确认已取消状态，请人工核对" };
  }
  return { handled: false };
})({ oid: TARGET_OID, track: TARGET_TRACK }).catch((e) => { console.warn("[ego] rpcCancel failed, falling back to DOM:", e?.message || e); return { handled: false }; });

if (rpcCancel?.handled) return { outcome: rpcCancel.outcome, ...(rpcCancel.trackingNo || TARGET_TRACK ? { trackingNo: rpcCancel.trackingNo || TARGET_TRACK } : {}), detail: rpcCancel.detail };
if (!(await page.evaluate(() => (location.href || "").includes("/logistics/online-post")).catch((e) => { console.warn("[ego] check online-post url failed:", e?.message || e); return false; }))) {
  await page.goto(${JSON.stringify(pageUrl)}, { waitUntil: "domcontentloaded" }).catch((e) => { console.warn("[ego] cancelOnlinePostPickup goto failed:", e?.message || e); }); await sleep(2200);
}
const domRisk = await page.evaluate(() => {
  ${DOM_HELPERS_JS}
  const risk = checkPageRiskDom();
  return { ...risk, vcActive: isVcDomActive() };
}).catch((e) => { console.warn("[ego] cancelOnlinePostPickup domRisk evaluate failed:", e?.message || e); return { finalUrl: "", authRedirected: false, captchaDetected: false, vcActive: false }; });
if (domRisk.authRedirected || ${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(domRisk.finalUrl || ""))) {
  return { outcome: "cancel_failed", ...(TARGET_TRACK ? { trackingNo: TARGET_TRACK } : {}), detail: "AUTH_EXPIRED: 取消寄件页面已跳转登录页，抖店登录已失效" };
}
if (domRisk.captchaDetected || domRisk.vcActive) {
  return { outcome: "cancel_failed", ...(TARGET_TRACK ? { trackingNo: TARGET_TRACK } : {}), detail: "CAPTCHA_REQUIRED: 取消寄件页面触发抖店安全验证，请人工处理" };
}
const res = await page.evaluate(async ({ loc, oid, track }) => {
  ${DOM_HELPERS_JS}
  const tab = findTab(new RegExp(loc.shippedTabText || "已寄件"));
  if (tab) { tab.click(); await sleepIn(1000); }
  const inp = findOrderInput(loc);
  const searchTerm = track || oid;
  if (inp && isVis(inp) && searchTerm) {
    setNative(inp, searchTerm);
    const qBtn = [...document.querySelectorAll("button")].find((b) => isVis(b) && /^查\\s*询$|^搜\\s*索$/.test(norm(b)));
    if (qBtn) { qBtn.click(); await sleepIn(1100); }
  }
  const postRisk = checkPageRiskDom();
  if (postRisk.authRedirected || ${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(location.href || ""))) {
    return { outcome: "cancel_failed", detail: "AUTH_EXPIRED: 取消寄件查询期间抖店登录已失效" };
  }
  if (postRisk.captchaDetected || isVcDomActive()) {
    return { outcome: "cancel_failed", detail: "CAPTCHA_REQUIRED: 取消寄件查询期间触发抖店安全验证" };
  }
  const matchesDomRow = (t) => (Boolean(track) && t.includes(track)) || (Boolean(oid) && t.includes(oid) && (!track || t.includes(track)));
  const matchRow = [...document.querySelectorAll("tbody tr")].filter(isVis).find((tr) => matchesDomRow(norm(tr)));
  if (!matchRow) { ensurePendingTab(); return { outcome: "cancel_failed", detail: "在抖店「已寄件」中未找到匹配订单/运单 " + searchTerm }; }
  const PICKED_UP_RE = /已揽收|已取件|已收件|运输中|派送中|派件中|待自提|已签收|已发出/;
  const WAYBILL_CANCEL_RE = /已取消寄件|取消寄件成功|运单已取消|运单已作废|商家取消/;
  const rowTxt = norm(matchRow);
  if (PICKED_UP_RE.test(rowTxt)) { ensurePendingTab(); return { outcome: "already_picked_up", detail: "快递已揽收（" + rowTxt.slice(0, 60) + "），自动升格在途拦截" }; }
  if (WAYBILL_CANCEL_RE.test(rowTxt)) { ensurePendingTab(); return { outcome: "cancelled", detail: "抖店寄件单已处于取消状态" }; }
  const cancelBtn = [...matchRow.querySelectorAll("button, a, [role='button']")].find((el) => isVis(el) && /取消寄件|取消下单/.test(norm(el)));
  if (!cancelBtn) { ensurePendingTab(); return { outcome: "cancel_failed", detail: "目标行未找到「取消寄件」按钮（可能已被揽收或不可取消）" }; }
  cancelBtn.click(); await sleepIn(700);
  for (const m of [...document.querySelectorAll(".online-post-cancel-modal, [role='dialog'], [class*='-modal-content'], [class*='-popconfirm']")].filter(isVis)) {
    const pref = [...m.querySelectorAll("label")].filter(isVis).find((l) => /不想寄|下错单/.test(norm(l)));
    if (pref) { const cb = pref.querySelector("input[type='checkbox']"); if (!cb || !cb.checked) pref.click(); await sleepIn(150); }
    else { const fc = [...m.querySelectorAll("input[type='checkbox']")].find((c) => !c.disabled && !c.checked); if (fc) { fc.click(); await sleepIn(150); } }
    const okBtn = [...m.querySelectorAll("button")].find((b) => isVis(b) && !b.disabled && !/我再想想|暂不取消/.test(norm(b, true)) && /^(?:取消寄件|确定|确认|确认取消)$/.test(norm(b, true)));
    if (okBtn) { okBtn.click(); await sleepIn(1200); break; }
  }
  let finalObs = { afterRowText: "", pageCancelledText: false, isLoading: false, hasExplicitEmptyState: false, renderedRowCount: 0 };
  for (let w = 0; w < 12; w++) {
    const pollRisk = checkPageRiskDom();
    if (pollRisk.authRedirected) { ensurePendingTab(); return { outcome: "cancel_failed", detail: "AUTH_EXPIRED: 取消寄件轮询期间抖店登录已失效" }; }
    if (pollRisk.captchaDetected) { ensurePendingTab(); return { outcome: "cancel_failed", detail: "CAPTCHA_REQUIRED: 取消寄件轮询期间触发抖店安全验证" }; }
    const isLoading = [...document.querySelectorAll("[class*='spin-spinning'], [class*='loading'], [class*='skeleton'], [aria-busy='true']")].some(isVis);
    const pageCancelledText = [...document.querySelectorAll("[class*='-message-success'], [class*='-notification'], [role='status']")].some((el) => isVis(el) && /已取消寄件|取消寄件成功|运单已取消|取消成功/.test(norm(el)));
    const visRows = [...document.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && norm(tr).length > 0 && !/暂无数据|无数据/.test(norm(tr)));
    const afterRow = visRows.find((tr) => matchesDomRow(norm(tr))), afterRowText = afterRow ? norm(afterRow) : "";
    const hasExplicitEmptyState = [...document.querySelectorAll("[class*='-empty'], [class*='empty-description'], tbody td")].some((el) => isVis(el) && /暂无数据|没有找到|无数据|空列表/.test(norm(el)));
    finalObs = { afterRowText, pageCancelledText, isLoading, hasExplicitEmptyState, renderedRowCount: visRows.length };
    if (pageCancelledText || (afterRowText && (PICKED_UP_RE.test(afterRowText) || WAYBILL_CANCEL_RE.test(afterRowText))) || (!isLoading && !afterRow && (hasExplicitEmptyState || visRows.length > 0))) break;
    await sleepIn(350);
  }
  ensurePendingTab();
  return { finalObs };
}, { loc: LOC, oid: TARGET_OID, track: TARGET_TRACK });
return { ...res, ...(TARGET_TRACK ? { trackingNo: TARGET_TRACK } : {}) };`,
      });
      if (raw.finalObs) {
        const verdict = evaluateCancelPickupAfterState(raw.finalObs);
        const track = raw.trackingNo || cleanTrack;
        const out: CancelPickupExecutionResult = {
          outcome: verdict.outcome,
          ...(track ? { trackingNo: track } : {}),
          detail: verdict.detail,
        };
        return { ...out, writeOutcome: toCancelPickupOutcome(out) };
      }
      const out: CancelPickupExecutionResult = {
        outcome: raw.outcome ?? "cancel_failed",
        ...(raw.trackingNo || cleanTrack ? { trackingNo: raw.trackingNo || cleanTrack } : {}),
        detail: raw.detail ?? "取消寄件失败",
      };
      return { ...out, writeOutcome: toCancelPickupOutcome(out) };
    },
  };
}
