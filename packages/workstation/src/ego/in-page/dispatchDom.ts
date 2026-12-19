import type {
  GlobalWithSharedAppRules,
  InPageCarrierCandidate,
  InPageDispatchInput,
  InPageDomHelpersRuntime,
  InPageLocator,
} from "./domHelpers.ts";
import { evalInPageWithPreamble } from "./pageCommon.ts";

declare const sleepIn: InPageDomHelpersRuntime["sleepIn"];
declare const waitUntil: InPageDomHelpersRuntime["waitUntil"];
declare const isVis: InPageDomHelpersRuntime["isVis"];
declare const norm: InPageDomHelpersRuntime["norm"];
declare const setNative: InPageDomHelpersRuntime["setNative"];
declare const findBtn: InPageDomHelpersRuntime["findBtn"];
declare const findDrawer: InPageDomHelpersRuntime["findDrawer"];
declare const findOrderInput: InPageDomHelpersRuntime["findOrderInput"];
declare const findTab: InPageDomHelpersRuntime["findTab"];
declare const ensurePendingTab: InPageDomHelpersRuntime["ensurePendingTab"];
declare const extractIds: InPageDomHelpersRuntime["extractIds"];
declare const normCarrier: InPageDomHelpersRuntime["normCarrier"];
declare const pickBestCarrier: InPageDomHelpersRuntime["pickBestCarrier"];
declare const isVcDomActive: InPageDomHelpersRuntime["isVcDomActive"];
declare const checkPageRiskDom: InPageDomHelpersRuntime["checkPageRiskDom"];
declare const __loginUrlReLit: string;

interface AddrScanInput {
  verifiedUniqueAddressCount?: number;
  matchedAddressOptions?: readonly string[];
  duplicateAddressDetected?: boolean;
}

export function evalCheckReuseOnlinePostPage(domHelpersJs: string, argExpr: string): string {
  const checkReuse: (arg: { loc: InPageLocator }) => Promise<{ reused: boolean }> = async ({ loc }) => {
    const isClickable = (el: Element | null | undefined): el is HTMLElement =>
      Boolean(el && ((typeof HTMLElement !== "undefined" && el instanceof HTMLElement) || "click" in el));
    if (!(location.href || "").includes("/logistics/online-post")) return { reused: false };
    if (ensurePendingTab()) await sleepIn(350);
    if (!findOrderInput(loc)) return { reused: false };
    for (const c of document.querySelectorAll(".aurora-drawer-close, [class*='-drawer-close'], [aria-label='Close']")) {
      if (isClickable(c) && isVis(c)) c.click();
    }
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return { reused: true };
  };
  return evalInPageWithPreamble(domHelpersJs, checkReuse, argExpr);
}

export function evalWaitDrawerClosed(domHelpersJs: string, argExpr: string): string {
  const waitClosed: (arg: { loc: InPageLocator }) => Promise<void> = async ({ loc }) => {
    await waitUntil(() => !findDrawer(loc.drawerContainer), 1200, 50);
    await sleepIn(60);
  };
  return evalInPageWithPreamble(domHelpersJs, waitClosed, argExpr);
}

export function evalWaitOrderInputVisible(domHelpersJs: string, argExpr: string): string {
  const waitInput: (arg: { loc: InPageLocator }) => Promise<void> = async ({ loc }) => {
    await waitUntil(() => isVis(findOrderInput(loc)), 6000, 80);
    await sleepIn(150);
  };
  return evalInPageWithPreamble(domHelpersJs, waitInput, argExpr);
}

export function evalPrepOnlinePostRows(domHelpersJs: string, argExpr: string): string {
  const prepRows: (arg: { inp: InPageDispatchInput; loc: InPageLocator }) => Promise<{
    steps: string[];
    missingIds: string[];
    rowRefundedIds: string[];
    riskOrders: string[];
    checkedCount: number;
    drawerOpened: boolean;
  }> = async ({ inp, loc }) => {
    const isClickable = (el: Element | null | undefined): el is HTMLElement =>
      Boolean(el && ((typeof HTMLElement !== "undefined" && el instanceof HTMLElement) || "click" in el));
    const isInputEl = (el: Element | null | undefined): el is HTMLInputElement =>
      Boolean(el && (el.tagName === "INPUT" || (typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement)));
    const rules = (globalThis as GlobalWithSharedAppRules)[Symbol.for("app.rules.v1")];
    if (!rules) throw new Error("app.rules.v1 missing");
    const AFTERSALE_CLOSED_RE = rules.AFTERSALE_CLOSED_TEXT_STRIP_RE;
    const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|换货中|拦截中|补寄|仲裁|退款失败|订单已关闭|交易关闭|已取消/;
    const BUYER_RISK_RE = /改址|换地址|改地址|不要发|先别发|拦截|取消订单/;
    const localSteps: string[] = [];
    for (const dlg of document.querySelectorAll("[role='dialog'], [class*='-modal-content']")) {
      if (!isVis(dlg) || /验证码|滑块|安全验证|余额不足|删除|退款|短信|新建地址|发起寄件|发货地址|发货物流商|预估总报价|寄件并发货/.test(norm(dlg))) continue;
      const close = findBtn([/^我知道了$/, /^已知晓$/, /^知道了$/, /^不再提示$/, /^稍后再说$/, /^关闭$/], dlg);
      if (close) {
        close.click();
        localSteps.push("已关闭普通提示弹窗");
      }
    }
    if (ensurePendingTab()) {
      localSteps.push("已切回「待寄件」标签页");
      await waitUntil(() => isVis(findOrderInput(loc)), 1800, 60);
    }
    const afterSel = document.querySelector(loc.aftersaleStatusInput || "#aftersale_status")?.closest(".aurora-select, [class*='-select-selector'], [role='combobox']") || null;
    if (isClickable(afterSel) && isVis(afterSel) && !norm(afterSel).includes("无售后或售后关闭")) {
      afterSel.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      afterSel.click();
      const opt = await waitUntil(
        () => [...document.querySelectorAll("[class*='-select-item-option'], [role='option']")].find((o) => isVis(o) && /^无售后或售后关闭$/.test(norm(o, true))) || null,
        1500,
        50,
      );
      if (isClickable(opt)) {
        opt.click();
        localSteps.push("已套用原生「无售后或售后关闭」筛选");
        await waitUntil(() => norm(afterSel).includes("无售后或售后关闭"), 800, 50);
      } else {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      }
    }
    const orderInput = findOrderInput(loc);
    const targetIds = (inp.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean);
    const targetSet = new Set(targetIds);
    const parentMap: Record<string, string | undefined> =
      inp.parentOrderIdByTarget && typeof inp.parentOrderIdByTarget === "object" ? inp.parentOrderIdByTarget : {};
    const targetsByParent = new Map<string, string[]>();
    const addParentTarget = (parentId: string, tid: string) => {
      const p = String(parentId || "").trim();
      if (!p) return;
      const arr = targetsByParent.get(p);
      if (arr) {
        if (!arr.includes(tid)) arr.push(tid);
      } else {
        targetsByParent.set(p, [tid]);
      }
    };
    for (const tid of targetIds) {
      const mappedParent = String(parentMap[tid] || "").trim();
      if (mappedParent && mappedParent !== tid) addParentTarget(mappedParent, tid);
      const strippedTid = rules.stripSyntheticOrderSlot(tid);
      if (strippedTid && strippedTid !== tid) addParentTarget(strippedTid, tid);
    }
    const resolveDomIds = (rawIds: string[]): string[] => {
      const out = new Set<string>();
      const directHits = rawIds.filter((id) => targetSet.has(id));
      if (directHits.length > 0) {
        for (const id of directHits) out.add(id);
        return [...out];
      }
      for (const id of rawIds) {
        const mapped = targetsByParent.get(id);
        if (mapped) {
          for (const tid of mapped) out.add(tid);
        }
      }
      return [...out];
    };
    const searchIds = [...new Set(targetIds.map((id) => String(parentMap[id] || "").trim() || rules.stripSyntheticOrderSlot(id)))];
    const knownRefundSet = new Set((inp.knownRefundedOrderIds || []).map((s) => String(s).trim()));
    if (orderInput && isVis(orderInput) && searchIds.length > 0) {
      const getRowSig = () => [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis).map((tr) => tr.getAttribute("data-row-key") || norm(tr).slice(0, 48)).join("|");
      const prevSig = getRowSig();
      setNative(orderInput, searchIds.join(","));
      localSteps.push("已填入 " + searchIds.length + " 笔逗号订单号串");
      const searchBtn = findBtn([new RegExp("^" + (loc.searchButtonText || "查询") + "$"), /^搜索$/, /^筛选$/]);
      if (searchBtn) {
        searchBtn.click();
        localSteps.push("已触发列表查询");
        await waitUntil(() => {
          if ([...document.querySelectorAll("[class*='spin-spinning'], [class*='loading']")].some(isVis)) return false;
          const allSeen = new Set<string>();
          for (const tr of [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis)) {
            const rk = (tr.getAttribute("data-row-key") || "").trim();
            if (/^\d{18,22}$/.test(rk)) allSeen.add(rk);
            for (const id of extractIds(norm(tr))) allSeen.add(id);
          }
          return targetIds.every((id) => allSeen.has(id) || allSeen.has(rules.stripSyntheticOrderSlot(id)) || Boolean(parentMap[id] && allSeen.has(String(parentMap[id]).trim())))
            || getRowSig() !== prevSig
            || /暂无数据|无数据|未找到/.test(norm(document.querySelector("tbody") || document.body));
        }, 3000, 60);
        await sleepIn(80);
      }
    }
    const foundSet = new Set<string>();
    const checkedSet = new Set<string>();
    const rowRefundedSet = new Set<string>();
    const riskOrders: string[] = [];
    for (const tr of [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis)) {
      const txt = norm(tr);
      const rk = (tr.getAttribute("data-row-key") || "").trim();
      const rowAllIds = [...new Set(/^\d{18,22}$/.test(rk) ? [rk, ...extractIds(txt)] : extractIds(txt))];
      const matched = resolveDomIds(rowAllIds);
      const rawCb = tr.querySelector("input[type='checkbox']");
      const cb = isInputEl(rawCb) ? rawCb : null;
      if (matched.length === 0) {
        if (cb?.checked && !cb.disabled) cb.click();
        continue;
      }
      const isRef = ROW_REFUND_RE.test(txt.replace(AFTERSALE_CLOSED_RE, ""))
        || rowAllIds.some((id) => knownRefundSet.has(id))
        || matched.some((id) => knownRefundSet.has(id) || Boolean(parentMap[id] && knownRefundSet.has(String(parentMap[id]).trim())));
      const isRisk = BUYER_RISK_RE.test(txt);
      for (const id of matched) {
        foundSet.add(id);
        if (isRef) rowRefundedSet.add(id);
        else if (isRisk) riskOrders.push(id);
      }
      if (isRef || isRisk) {
        if (cb?.checked && !cb.disabled) cb.click();
      } else if (cb && !cb.disabled) {
        if (!cb.checked) cb.click();
        for (const id of matched) checkedSet.add(id);
      }
    }
    const missingIds = targetIds.filter((id) => !foundSet.has(id));
    if (checkedSet.size) localSteps.push("已勾选 " + checkedSet.size + " 行目标订单");
    if (missingIds.length) localSteps.push("⚠️ 待寄件列表缺少 " + missingIds.length + " 笔目标单");
    if (rowRefundedSet.size) localSteps.push("⛔ 检测到 " + rowRefundedSet.size + " 笔退款/售后单，已拒绝勾选");
    if (riskOrders.length) localSteps.push("⚠️ 检测到 " + riskOrders.length + " 笔风险留言单，已拦下转人工");
    let drawerOpened = Boolean(findDrawer(loc.drawerContainer));
    if (!drawerOpened && !missingIds.length && !rowRefundedSet.size && !riskOrders.length && checkedSet.size) {
      const openBtn = findBtn([new RegExp("^" + (loc.openDrawerButtonText || "发起寄件") + "$")]);
      if (openBtn) {
        openBtn.click();
        drawerOpened = true;
        localSteps.push("已点击「发起寄件」打开核对抽屉");
        await waitUntil(() => Boolean(findDrawer(loc.drawerContainer)), 2500, 60);
      }
    }
    return {
      steps: localSteps,
      missingIds,
      rowRefundedIds: [...rowRefundedSet],
      riskOrders,
      checkedCount: checkedSet.size,
      drawerOpened,
    };
  };
  return evalInPageWithPreamble(domHelpersJs, prepRows, argExpr);
}

export function evalPrepOnlinePostDrawer(domHelpersJs: string, argExpr: string): string {
  const prepDrawer: (arg: { inp: InPageDispatchInput; loc: InPageLocator; canFillDrawer: boolean }) => Promise<{
    steps: string[];
    matchedAddressOptions: string[];
    duplicateAddressDetected: boolean;
    verifiedUniqueAddressCount: number;
  }> = async ({ inp, loc, canFillDrawer }) => {
    const isClickable = (el: Element | null | undefined): el is HTMLElement =>
      Boolean(el && ((typeof HTMLElement !== "undefined" && el instanceof HTMLElement) || "click" in el));
    const isInputEl = (el: Element | null | undefined): el is HTMLInputElement =>
      Boolean(el && (el.tagName === "INPUT" || (typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement)));
    const isSelectEl = (el: Element | null | undefined): el is HTMLSelectElement =>
      Boolean(el && (el.tagName === "SELECT" || (typeof HTMLSelectElement !== "undefined" && el instanceof HTMLSelectElement)));
    const localSteps: string[] = [];
    if (!canFillDrawer) {
      return { steps: localSteps, matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0 };
    }
    const drawer = findDrawer(loc.drawerContainer) || await waitUntil(() => findDrawer(loc.drawerContainer), 2500, 60);
    if (!drawer) {
      localSteps.push("⚠️ 未检测到「发起寄件」抽屉渲染");
      return { steps: localSteps, matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0 };
    }
    const matchesAddr = (optText: string, weaverNo: string): boolean => {
      const clean = String(weaverNo || "").trim();
      if (!clean) return false;
      const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp("(?<![A-Z0-9])" + esc + "(?![A-Z0-9])", "i").test(String(optText || ""));
    };
    const locAddrMatch = (() => {
      if (!loc.senderAddressTrigger) return null;
      try {
        return [...drawer.querySelectorAll(loc.senderAddressTrigger)].find(
          (el) => isVis(el) && !/物流服务|商品名称|订单备注/.test(norm(el.parentElement || el)),
        ) || null;
      } catch (e) {
        console.warn("[ego] senderAddressTrigger selector failed:", e instanceof Error ? e.message : String(e));
        return null;
      }
    })();
    const rawAuroraInp = drawer.querySelector("input.aurora-select-input");
    const auroraInp = isInputEl(rawAuroraInp) ? rawAuroraInp : null;
    const addrSel = (locAddrMatch ? (locAddrMatch.tagName === "INPUT" ? (locAddrMatch.closest(".aurora-select, [class*='-select-selector'], [class*='sender'], [class*='address']") || locAddrMatch.parentElement) : locAddrMatch) : null)
      || (auroraInp && isVis(auroraInp) ? (auroraInp.closest(".aurora-select, [class*='-select-selector'], [class*='sender'], [class*='address']") || auroraInp.parentElement) : null)
      || [...drawer.querySelectorAll(".aurora-select, [class*='-select-selector'], [role='combobox'], [class*='sender'] select")].find((el) => isVis(el) && !/物流服务|商品名称|订单备注/.test(norm(el.parentElement || el)))
      || drawer.querySelector("[class*='sender'] select, [class*='address'] select")
      || null;
    let matchedOptionsText: string[] = [];
    let duplicateAddressDetected = false;
    let verifiedUniqueAddressCount = 0;
    const cleanNo = String(inp.weaverNo || "").trim();
    const getAddrOpts = (): Element[] => {
      const std = [...document.querySelectorAll("[class*='-select-item-option'], [role='option']")].filter(
        (o) => isVis(o) && norm(o).length >= 6 && !/^\d{6,14}$/.test(norm(o)),
      );
      if (std.length) return std;
      const pop = [...document.querySelectorAll("[class*='popover'], [class*='popup'], [class*='dropdown']")].find(
        (p) => isVis(p) && p !== drawer && !p.contains(drawer) && /新建地址|省|市|1[3-9]\d/.test(norm(p)),
      );
      return pop ? [...pop.querySelectorAll("li, [data-addr-option], div")].filter((el) => {
        if (!isVis(el) || el.querySelector("input, textarea")) return false;
        const t = norm(el);
        const r = el.getBoundingClientRect();
        return t.length >= 8 && t.length <= 260 && !t.includes("新建地址") && r.height >= 20 && r.height <= 120 && r.width >= 160;
      }) : [];
    };
    if (addrSel && cleanNo) {
      if (isSelectEl(addrSel)) {
        const hits = [...addrSel.options].filter((o) => matchesAddr(o.textContent || "", cleanNo));
        matchedOptionsText = hits.map((o) => (o.textContent || "").trim());
        verifiedUniqueAddressCount = matchedOptionsText.length;
        duplicateAddressDetected = verifiedUniqueAddressCount > 1;
        const hit = hits[0];
        const hitText = matchedOptionsText[0];
        if (verifiedUniqueAddressCount === 1 && hit && hitText !== undefined) {
          addrSel.value = hit.value;
          addrSel.dispatchEvent(new Event("change", { bubbles: true }));
          localSteps.push("唯一命中并选中发件地址：" + hitText.slice(0, 42));
        } else {
          localSteps.push(duplicateAddressDetected ? "⛔ 命中 " + verifiedUniqueAddressCount + " 条重复地址，已中止选址" : "⚠️ 未在地址列表唯一命中 " + cleanNo);
        }
      } else {
        const trigger = addrSel.querySelector("[class*='-select-selector']") || addrSel;
        trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        if (isClickable(trigger)) trigger.click();
        const findSearch = (): HTMLInputElement | null => [...document.querySelectorAll("input")].find(
          (el) => isVis(el) && !el.disabled && !el.readOnly && /联系人|联系电话|详细地址|搜索地址|请输入/.test(el.getAttribute("placeholder") || ""),
        ) || (auroraInp && isVis(auroraInp) && !auroraInp.disabled && !auroraInp.readOnly ? auroraInp : null);
        await waitUntil(() => Boolean(findSearch()) || getAddrOpts().length > 0, 1500, 50);
        const searchInp = findSearch();
        if (searchInp) {
          setNative(searchInp, cleanNo);
          searchInp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          await waitUntil(() => getAddrOpts().some((o) => matchesAddr(norm(o), cleanNo)), 1500, 50);
        }
        if (!getAddrOpts().some((o) => matchesAddr(norm(o), cleanNo))) {
          const firstOpt = getAddrOpts()[0];
          let scroller = firstOpt ? firstOpt.parentElement : null;
          while (scroller && scroller !== document.body && scroller.scrollHeight <= scroller.clientHeight + 8) {
            scroller = scroller.parentElement;
          }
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
        verifiedUniqueAddressCount = leafHits.length;
        duplicateAddressDetected = verifiedUniqueAddressCount > 1;
        const targetEl = leafHits[0];
        const targetText = matchedOptionsText[0];
        if (verifiedUniqueAddressCount === 1 && targetEl && targetText !== undefined) {
          const cardSel = loc.carrierCardSelector || "[class*='expressCard__'], [class*='express-card'], [class*='carrier'], [role='radio']";
          const getQuoteSig = () => [...drawer.querySelectorAll(cardSel)].filter(isVis).map((el) => norm(el).slice(0, 48)).join("|");
          const prevAddr = norm(addrSel);
          const prevSig = getQuoteSig();
          targetEl.scrollIntoView({ block: "nearest" });
          if (isClickable(targetEl)) targetEl.click();
          await waitUntil(() => norm(addrSel).toUpperCase().includes(cleanNo.toUpperCase()), 1200, 50);
          if (norm(addrSel) !== prevAddr) {
            const qs = Date.now();
            await waitUntil(
              () => ![...drawer.querySelectorAll("[class*='spin-spinning'], [class*='loading']")].some(isVis)
                && ((Boolean(getQuoteSig()) && getQuoteSig() !== prevSig) || (Date.now() - qs >= 350 && Boolean(getQuoteSig()))),
              1200,
              60,
            );
          } else {
            await sleepIn(120);
          }
          localSteps.push("唯一命中并选中发件地址：" + targetText.slice(0, 42));
        } else {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          localSteps.push(duplicateAddressDetected ? "⛔ 命中 " + verifiedUniqueAddressCount + " 条重复地址，已中止选址" : "⚠️ 未在地址下拉唯一命中 " + cleanNo);
        }
      }
    }
    const collectCards = (): InPageCarrierCandidate[] => {
      const list: InPageCarrierCandidate[] = [];
      const seen = new Set<string>();
      const fallbackCardSel = "[class*='expressCard__'], [class*='express-card'], [class*='carrier'], [role='radio']";
      const primaryEls = loc.carrierCardSelector ? [...drawer.querySelectorAll(loc.carrierCardSelector)] : [];
      const cardEls = primaryEls.length > 0 ? primaryEls : [...drawer.querySelectorAll(fallbackCardSel)];
      for (const el of cardEls) {
        if (!isClickable(el) || !isVis(el) || /disabled/i.test(String(el.className || ""))) continue;
        const t = norm(el);
        const code = t && t.length <= 160 ? normCarrier(t) : "";
        if (!code || seen.has(code)) continue;
        seen.add(code);
        const pm = /[¥￥]\s*(\d+(?:\.\d{1,2})?)/.exec(t);
        const priceText = pm?.[1];
        list.push({ el, code, text: t, priceFen: priceText ? Math.round(Number.parseFloat(priceText) * 100) : 999999 });
      }
      return list;
    };
    let cards = collectCards();
    for (let w = 0; w < 50 && (cards.length === 0 || cards.every((c) => c.priceFen >= 999999)); w++) {
      await sleepIn(100);
      cards = collectCards();
    }
    const chosen = pickBestCarrier(cards, inp, false);
    if (chosen) {
      const activeSel = "[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i]";
      const activeEl = drawer.querySelector(activeSel);
      const alreadyActive = Boolean(activeEl && normCarrier(norm(activeEl)) === chosen.code);
      if (!alreadyActive || !/(?:预估总报价|物流费共计|物流费)[：:\s]*[¥￥]?\s*\d+/.test(norm(drawer))) {
        chosen.el.scrollIntoView({ block: "nearest" });
        chosen.el.click();
        for (let w = 0; w < 35; w++) {
          await sleepIn(100);
          const aEl = drawer.querySelector(activeSel);
          if (aEl && normCarrier(norm(aEl)) === chosen.code && /(?:预估总报价|物流费共计|物流费)[：:\s]*[¥￥]?\s*\d+/.test(norm(drawer))) break;
        }
      }
      localSteps.push((alreadyActive ? "当前已选中合规快递（跳过重复点击）：" : "已选择合规快递：") + chosen.text.slice(0, 32));
    }
    return {
      steps: localSteps,
      matchedAddressOptions: matchedOptionsText,
      duplicateAddressDetected,
      verifiedUniqueAddressCount,
    };
  };
  return evalInPageWithPreamble(domHelpersJs, prepDrawer, argExpr);
}

export function evalReadOnlinePostSnapshot(domHelpersJs: string, argExpr: string): string {
  const readSnapshot: (arg: {
    loc: InPageLocator;
    addrScan: AddrScanInput;
    targetIds?: readonly string[];
    parentOrderIdByTarget?: Record<string, string | undefined>;
    knownRefundIds?: readonly string[];
  }) => Record<string, unknown> = ({ loc, addrScan, targetIds, parentOrderIdByTarget, knownRefundIds }) => {
    const isSelectEl = (el: Element | null | undefined): el is HTMLSelectElement =>
      Boolean(el && (el.tagName === "SELECT" || (typeof HTMLSelectElement !== "undefined" && el instanceof HTMLSelectElement)));
    const isFieldEl = (el: Element | null | undefined): el is HTMLInputElement | HTMLTextAreaElement =>
      Boolean(el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || (typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement) || (typeof HTMLTextAreaElement !== "undefined" && el instanceof HTMLTextAreaElement)));
    const rules = (globalThis as GlobalWithSharedAppRules)[Symbol.for("app.rules.v1")];
    if (!rules) throw new Error("app.rules.v1 missing");
    const drawer = findDrawer(loc.drawerContainer);
    const scope: ParentNode = drawer || document;
    const targetSet = new Set(targetIds || []);
    const parentMap: Record<string, string | undefined> =
      parentOrderIdByTarget && typeof parentOrderIdByTarget === "object" ? parentOrderIdByTarget : {};
    const knownRefundSet = new Set((knownRefundIds || []).map((s) => String(s).trim()).filter(Boolean));
    const targetsByParent = new Map<string, string[]>();
    const addParentTarget = (parentId: string, tid: string) => {
      const p = String(parentId || "").trim();
      if (!p) return;
      const arr = targetsByParent.get(p);
      if (arr) {
        if (!arr.includes(tid)) arr.push(tid);
      } else {
        targetsByParent.set(p, [tid]);
      }
    };
    for (const tid of targetSet) {
      const mappedParent = String(parentMap[tid] || "").trim();
      if (mappedParent && mappedParent !== tid) addParentTarget(mappedParent, tid);
      const strippedTid = rules.stripSyntheticOrderSlot(tid);
      if (strippedTid && strippedTid !== tid) addParentTarget(strippedTid, tid);
    }
    const resolveIds = (rawIds: string[]): string[] => {
      const out = new Set<string>();
      const directHits = rawIds.filter((id) => targetSet.has(id));
      if (directHits.length > 0) {
        for (const id of directHits) out.add(id);
        return [...out];
      }
      for (const id of rawIds) {
        const mapped = targetsByParent.get(id);
        if (mapped) {
          for (const tid of mapped) out.add(tid);
        }
      }
      return [...out];
    };
    const AFTERSALE_CLOSED_RE = rules.AFTERSALE_CLOSED_TEXT_STRIP_RE;
    const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|换货中|拦截中|补寄|仲裁|退款失败|订单已关闭|交易关闭|已取消/;
    let selectedOrderIds: string[] = [];
    if (drawer) {
      const cleanText = (txt: string | null) => String(txt || "").replace(/\d+天(?:极速退|无理由)/g, "").replace(/商品单ID[:：\s]*\d+/g, "");
      const drawerRows = [...drawer.querySelectorAll("tbody tr, [class*='order-item'], [class*='row']")].filter(isVis);
      if (drawerRows.length > 0) {
        selectedOrderIds = [...new Set(drawerRows.flatMap((row) => {
          const ids = extractIds(cleanText(row.textContent));
          const hit = resolveIds(ids);
          return hit.length ? hit : ids;
        }))];
      }
      if (selectedOrderIds.length === 0) {
        const rawDrawerIds = extractIds(cleanText(drawer.textContent));
        const hitDrawer = resolveIds(rawDrawerIds);
        selectedOrderIds = hitDrawer.length ? hitDrawer : rawDrawerIds;
      } else if (targetSet.size > 0) {
        const coveredRaw = new Set(drawerRows.flatMap((r) => extractIds(cleanText(r.textContent))));
        const extra = extractIds(cleanText(drawer.textContent)).filter((id) => !targetSet.has(id) && !targetsByParent.has(id) && !coveredRaw.has(id));
        if (extra.length) selectedOrderIds = [...new Set([...selectedOrderIds, ...extra])];
      }
    }
    if (selectedOrderIds.length === 0) {
      selectedOrderIds = [...new Set([...document.querySelectorAll("tbody tr")]
        .filter((tr) => isVis(tr) && Boolean(tr.querySelector("input[type='checkbox']:checked")))
        .flatMap((tr) => {
          const raw = extractIds(tr.textContent || "");
          const hit = resolveIds(raw);
          return hit.length ? hit : raw;
        }))];
    }
    const rowRefundedOrderIds = [...new Set([...scope.querySelectorAll("tbody tr")].filter(isVis).flatMap((tr) => {
      const t = norm(tr);
      const rk = (tr.getAttribute("data-row-key") || "").trim();
      const rowAllIds = [...new Set(/^\d{18,22}$/.test(rk) ? [rk, ...extractIds(t)] : extractIds(t))];
      const resolvedRowIds = resolveIds(rowAllIds);
      const isRef = ROW_REFUND_RE.test(t.replace(AFTERSALE_CLOSED_RE, ""))
        || rowAllIds.some((id) => knownRefundSet.has(id) || knownRefundSet.has(rules.stripSyntheticOrderSlot(id)))
        || resolvedRowIds.some((id) => knownRefundSet.has(id) || knownRefundSet.has(rules.stripSyntheticOrderSlot(id)) || Boolean(parentMap[id] && knownRefundSet.has(String(parentMap[id]).trim())));
      return isRef ? [...new Set([...rowAllIds, ...resolvedRowIds])] : [];
    }))];
    const blockingAlerts: string[] = [];
    for (const m of document.querySelectorAll("[role='dialog'], [role='alert'], [class*='-modal-content'], [class*='-message-error'], [class*='captcha'], [class*='verify']")) {
      if (isVis(m) && !(drawer && (m === drawer || m.contains(drawer) || drawer.contains(m))) && /验证码|滑块|安全验证|余额不足|欠费|超区|无法下单|下单失败|登录已过期/.test(norm(m))) {
        blockingAlerts.push(norm(m).slice(0, 120));
      }
    }
    for (const w of scope.querySelectorAll("[role='alert'], [class*='-alert'], [class*='-warning'], [class*='-tag'], [class*='badge'], [class*='risk'], [class*='tip']")) {
      const t = isVis(w) ? norm(w) : "";
      if (t && t.length <= 160 && /改址|改地址|地址变更|地址修改|修改地址|地址已修改|地址异常|偏远|超区|停发|不可达|无法下单|无法寄件|转寄|换地址|风控审核|平台风控|平台拦截|物流拦截|拦截中|延迟发货审核|双地址|地址不详|不要发|先别发|取消订单/.test(t)) {
        blockingAlerts.push("页面存在地址/发货预警：" + t.slice(0, 100));
      }
    }
    const domRowDigestParts: string[] = [];
    for (const tr of [...scope.querySelectorAll("tbody tr, [class*='order-item']")].filter(isVis)) {
      const t = norm(tr);
      const rowIds = extractIds(t);
      if (!rowIds.length || (targetSet.size > 0 && !rowIds.some((id) => targetSet.has(id) || targetsByParent.has(id)))) continue;
      domRowDigestParts.push(t);
      const remHit = /新疆|西藏|青海|宁夏|内蒙古|海南|香港|澳门|台湾/.exec(t);
      if (remHit) blockingAlerts.push("订单行检测到偏远/特殊地区（" + remHit[0] + "），禁止自动发件");
    }
    const locAddrEl = (() => {
      if (!loc.senderAddressTrigger) return null;
      try {
        return [...scope.querySelectorAll(loc.senderAddressTrigger)].find(isVis) || null;
      } catch (e) {
        console.warn("[ego] senderAddressTrigger selector failed:", e instanceof Error ? e.message : String(e));
        return null;
      }
    })();
    const rawSelNative = (isSelectEl(locAddrEl) ? locAddrEl : null) || scope.querySelector("[class*='sender'] select, [class*='address'] select");
    const selNative = isSelectEl(rawSelNative) ? rawSelNative : null;
    const locAddrVal = locAddrEl
      ? (String(isFieldEl(locAddrEl) || isSelectEl(locAddrEl) ? locAddrEl.value : "").trim() || norm(locAddrEl))
      : "";
    const selectedAddressText = selNative?.selectedOptions?.[0]
      ? (selNative.selectedOptions[0].textContent || "").trim()
      : (locAddrVal || norm(scope.querySelector(
        drawer
          ? ".aurora-select-selection-item, [class*='sender'] [class*='-select-selection-item'], [class*='address'] [class*='-select-selection-item'], .aurora-select"
          : "[class*='sender'] [class*='-select-selection-item'], [class*='address'] [class*='-select-selection-item']",
      )));
    const CARRIER_RE = /(中通快递|韵达快递|圆通快递|申通快递|极兔速递|京东物流|顺丰速运|邮政快递|中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)/;
    let selectedCarrierText = "";
    const unavailableCarriers = [...new Set([...scope.querySelectorAll("[class*='expressCard__'], [class*='express-card'], [class*='carrier'], [role='radio']")]
      .filter((el) => isVis(el) && (/disabled/i.test(String(el.className || "")) || !/[¥￥]\s*\d+/.test(norm(el))))
      .map((el) => normCarrier(norm(el), false))
      .filter(Boolean))];
    for (const el of scope.querySelectorAll("[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i], [aria-checked='true']")) {
      const hit = isVis(el) ? CARRIER_RE.exec(norm(el))?.[1] : null;
      if (hit) {
        selectedCarrierText = hit;
        break;
      }
    }
    const scopeEl = typeof Element !== "undefined" && scope instanceof Element ? scope : document.body;
    const scopeText = norm(scopeEl);
    const fm = /(?:预估总报价|物流费共计|运费合计|预估运费|预计运费|实付运费)[：:\s]*[¥￥]\s*(\d{1,5}(?:\.\d{1,2})?)(?!\d)/.exec(scopeText)
      || /(?:预估总报价|物流费共计|运费合计|实付运费)[^¥￥\d]{0,12}[¥￥]?\s*(\d{1,5}(?:\.\d{1,2})?)(?!\d)/.exec(scopeText);
    const perPackageFreightFen = drawer
      ? [...drawer.querySelectorAll("tbody tr")]
        .filter((tr) => isVis(tr) && extractIds(norm(tr)).length > 0)
        .map((tr) => {
          const t = norm(tr);
          const pm = /物流费[：:\s]*[¥￥]?\s*(\d+(?:\.\d{1,2})?)/.exec(t);
          const priceText = pm?.[1];
          return priceText ? Math.round(Number.parseFloat(priceText) * 100) : 0;
        })
      : [];
    const hasVerifiedAddr = (addrScan.verifiedUniqueAddressCount ?? 0) > 0;
    return {
      selectedOrderIds,
      matchedAddressOptions: hasVerifiedAddr && addrScan.matchedAddressOptions?.length ? addrScan.matchedAddressOptions : [],
      duplicateAddressDetected: Boolean(addrScan.duplicateAddressDetected),
      verifiedUniqueAddressCount: addrScan.verifiedUniqueAddressCount ?? 0,
      selectedAddressText,
      selectedCarrierText,
      ...(unavailableCarriers.length ? { unavailableCarriers } : {}),
      estimatedFreightFen: fm?.[1] ? Math.round(Number.parseFloat(fm[1]) * 100) : null,
      ...(perPackageFreightFen.length ? { perPackageFreightFen } : {}),
      blockingAlerts: [...new Set(blockingAlerts)],
      rowRefundedOrderIds,
      _domRowDigest: domRowDigestParts.sort().join("||"),
    };
  };
  return evalInPageWithPreamble(domHelpersJs, readSnapshot, argExpr);
}

export function evalCancelOnlinePostPickupDom(
  domHelpersJs: string,
  loginUrlReSource: string,
  argExpr: string,
): string {
  const preamble = `${domHelpersJs}\nconst __loginUrlReLit = ${JSON.stringify(loginUrlReSource)};`;
  const cancelPickup: (arg: { loc: InPageLocator; oid: string; track: string }) => Promise<Record<string, unknown>> = async ({ loc, oid, track }) => {
    const slash = __loginUrlReLit.lastIndexOf("/");
    const loginUrlRe = slash > 0 && __loginUrlReLit.startsWith("/")
      ? new RegExp(__loginUrlReLit.slice(1, slash), __loginUrlReLit.slice(slash + 1))
      : new RegExp(__loginUrlReLit);
    const tab = findTab(new RegExp(loc.shippedTabText || "已寄件"));
    if (tab) {
      tab.click();
      await sleepIn(1000);
    }
    const inp = findOrderInput(loc);
    const searchTerm = track || oid;
    if (inp && isVis(inp) && searchTerm) {
      setNative(inp, searchTerm);
      const qBtn = [...document.querySelectorAll("button")].find((b) => isVis(b) && /^查\s*询$|^搜\s*索$/.test(norm(b)));
      if (qBtn) {
        qBtn.click();
        await sleepIn(1100);
      }
    }
    const postRisk = checkPageRiskDom();
    if (postRisk.authRedirected || loginUrlRe.test(String(location.href || ""))) {
      return { outcome: "cancel_failed", detail: "AUTH_EXPIRED: 取消寄件查询期间抖店登录已失效" };
    }
    if (postRisk.captchaDetected || isVcDomActive()) {
      return { outcome: "cancel_failed", detail: "CAPTCHA_REQUIRED: 取消寄件查询期间触发抖店安全验证" };
    }
    const matchesDomRow = (t: string): boolean =>
      (Boolean(track) && t.includes(track)) || (Boolean(oid) && t.includes(oid) && (!track || t.includes(track)));
    const matchRow = [...document.querySelectorAll("tbody tr")].filter(isVis).find((tr) => matchesDomRow(norm(tr)));
    if (!matchRow) {
      ensurePendingTab();
      return { outcome: "cancel_failed", detail: "在抖店「已寄件」中未找到匹配订单/运单 " + searchTerm };
    }
    const PICKED_UP_RE = /已揽收|已取件|已收件|运输中|派送中|派件中|待自提|已签收|已发出/;
    const WAYBILL_CANCEL_RE = /已取消寄件|取消寄件成功|运单已取消|运单已作废|商家取消/;
    const rowTxt = norm(matchRow);
    if (PICKED_UP_RE.test(rowTxt)) {
      ensurePendingTab();
      return { outcome: "already_picked_up", detail: "快递已揽收（" + rowTxt.slice(0, 60) + "），自动升格在途拦截" };
    }
    if (WAYBILL_CANCEL_RE.test(rowTxt)) {
      ensurePendingTab();
      return { outcome: "cancelled", detail: "抖店寄件单已处于取消状态" };
    }
    const isClickable = (el: Element | null | undefined): el is HTMLElement =>
      Boolean(el && ((typeof HTMLElement !== "undefined" && el instanceof HTMLElement) || "click" in el));
    const isInputEl = (el: Element | null | undefined): el is HTMLInputElement =>
      Boolean(el && (el.tagName === "INPUT" || (typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement)));
    const cancelBtn = [...matchRow.querySelectorAll("button, a, [role='button']")].find((el) => isVis(el) && /取消寄件|取消下单/.test(norm(el)));
    if (!isClickable(cancelBtn)) {
      ensurePendingTab();
      return { outcome: "cancel_failed", detail: "目标行未找到「取消寄件」按钮（可能已被揽收或不可取消）" };
    }
    cancelBtn.click();
    await sleepIn(700);
    for (const m of [...document.querySelectorAll(".online-post-cancel-modal, [role='dialog'], [class*='-modal-content'], [class*='-popconfirm']")].filter(isVis)) {
      const pref = [...m.querySelectorAll("label")].filter(isVis).find((l) => /不想寄|下错单/.test(norm(l)));
      if (pref) {
        const rawCb = pref.querySelector("input[type='checkbox']");
        const cb = isInputEl(rawCb) ? rawCb : null;
        if (!cb || !cb.checked) pref.click();
        await sleepIn(150);
      } else {
        const fc = [...m.querySelectorAll("input[type='checkbox']")].find((c): c is HTMLInputElement => isInputEl(c) && !c.disabled && !c.checked);
        if (fc) {
          fc.click();
          await sleepIn(150);
        }
      }
      const okBtn = [...m.querySelectorAll("button")].find((b) => isVis(b) && !b.disabled && !/我再想想|暂不取消/.test(norm(b, true)) && /^(?:取消寄件|确定|确认|确认取消)$/.test(norm(b, true)));
      if (okBtn) {
        okBtn.click();
        await sleepIn(1200);
        break;
      }
    }
    let finalObs = { afterRowText: "", pageCancelledText: false, isLoading: false, hasExplicitEmptyState: false, renderedRowCount: 0 };
    for (let w = 0; w < 12; w++) {
      const pollRisk = checkPageRiskDom();
      if (pollRisk.authRedirected) {
        ensurePendingTab();
        return { outcome: "cancel_failed", detail: "AUTH_EXPIRED: 取消寄件轮询期间抖店登录已失效" };
      }
      if (pollRisk.captchaDetected) {
        ensurePendingTab();
        return { outcome: "cancel_failed", detail: "CAPTCHA_REQUIRED: 取消寄件轮询期间触发抖店安全验证" };
      }
      const isLoading = [...document.querySelectorAll("[class*='spin-spinning'], [class*='loading'], [class*='skeleton'], [aria-busy='true']")].some(isVis);
      const pageCancelledText = [...document.querySelectorAll("[class*='-message-success'], [class*='-notification'], [role='status']")].some((el) => isVis(el) && /已取消寄件|取消寄件成功|运单已取消|取消成功/.test(norm(el)));
      const visRows = [...document.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && norm(tr).length > 0 && !/暂无数据|无数据/.test(norm(tr)));
      const afterRow = visRows.find((tr) => matchesDomRow(norm(tr)));
      const afterRowText = afterRow ? norm(afterRow) : "";
      const hasExplicitEmptyState = [...document.querySelectorAll("[class*='-empty'], [class*='empty-description'], tbody td")].some((el) => isVis(el) && /暂无数据|没有找到|无数据|空列表/.test(norm(el)));
      finalObs = { afterRowText, pageCancelledText, isLoading, hasExplicitEmptyState, renderedRowCount: visRows.length };
      if (pageCancelledText || (afterRowText && (PICKED_UP_RE.test(afterRowText) || WAYBILL_CANCEL_RE.test(afterRowText))) || (!isLoading && !afterRow && (hasExplicitEmptyState || visRows.length > 0))) break;
      await sleepIn(350);
    }
    ensurePendingTab();
    return { finalObs };
  };
  return evalInPageWithPreamble(preamble, cancelPickup, argExpr);
}
