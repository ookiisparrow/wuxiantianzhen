import type { InPageDomHelpersRuntime, InPageLocator } from "./domHelpers.ts";
import { evalInPage, evalInPageWithPreamble, serializeSafeEvalArg } from "./pageCommon.ts";

export interface InPagePresaleRadioRules {
  mixedExcludeRegex: string;
  presaleLabelRegex: string;
  presaleParentOnlyRegex: string;
  presaleSubLabelRegex: string;
  spotLabelRegex: string;
  disabledClassRegex: string;
  checkedClassRegex: string;
  presaleDaysHostRegex: string;
  presaleDaysHintRegex: string;
}

export const DEFAULT_INPAGE_PRESALE_RULES: Readonly<InPagePresaleRadioRules> = {
  mixedExcludeRegex: "现货预售|预售混合|阶梯",
  presaleLabelRegex: "^(?:全款预售|预售模式|预售)(?:$|[（(])",
  presaleParentOnlyRegex: "^预售(?:$|[（(])",
  presaleSubLabelRegex: "^全款预售(?:$|[（(])",
  spotLabelRegex: "^现货(?:$|[（(])",
  disabledClassRegex: "\\bdisabled\\b|radio(?:-wrapper)?-disabled",
  checkedClassRegex: "radio(?:-wrapper)?-checked",
  presaleDaysHostRegex: "预售|天后发货|发货天数",
  presaleDaysHintRegex: "天|请输入",
};

function sanitizePresaleRules(rules?: Partial<InPagePresaleRadioRules>): InPagePresaleRadioRules {
  const keys: ReadonlyArray<keyof InPagePresaleRadioRules> = [
    "mixedExcludeRegex",
    "presaleLabelRegex",
    "presaleParentOnlyRegex",
    "presaleSubLabelRegex",
    "spotLabelRegex",
    "disabledClassRegex",
    "checkedClassRegex",
    "presaleDaysHostRegex",
    "presaleDaysHintRegex",
  ];
  const merged: InPagePresaleRadioRules = { ...DEFAULT_INPAGE_PRESALE_RULES };
  if (rules && typeof rules === "object") {
    for (const k of keys) {
      const candidate = rules[k];
      if (typeof candidate !== "string" || !candidate.trim() || candidate.length > 260) continue;
      try {
        new RegExp(candidate.trim());
        merged[k] = candidate.trim();
      } catch (err) {
        console.warn("[ego] invalid presale rule regex:", k, err instanceof Error ? err.message : String(err));
      }
    }
  }
  return merged;
}

function wrapPresaleEvalArg(argExpr: string, rules?: Partial<InPagePresaleRadioRules>): string {
  const effective = sanitizePresaleRules(rules);
  return `{ payload: ${argExpr}, rules: ${serializeSafeEvalArg(effective)} }`;
}

declare const sleepIn: InPageDomHelpersRuntime["sleepIn"];
declare const isVis: InPageDomHelpersRuntime["isVis"];
declare const asField: InPageDomHelpersRuntime["asField"];
declare const textOf: InPageDomHelpersRuntime["textOf"];
declare const norm: InPageDomHelpersRuntime["norm"];
declare const setNative: InPageDomHelpersRuntime["setNative"];
declare const matchSkuExact: InPageDomHelpersRuntime["matchSkuExact"];

interface CloneSkuInput {
  priceFen: number;
  initialSafeStock: number;
  skuCode: string;
}

interface AddressPrefillInput {
  smartFillLine?: string;
  alias: string;
  contactPhone: string;
  detail: string;
  dryRunCloseModal?: boolean;
}

export function evalVerifyInputSelector(selectorArgExpr: string): string {
  const verifySelector: (sel: string) => boolean = (sel) => {
    try {
      const el = document.querySelector(sel);
      const r = el?.getBoundingClientRect();
      return Boolean(r && r.width > 0 && r.height > 0 && el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA"));
    } catch (e) {
      console.warn("[ego] verify selector failed:", sel, e instanceof Error ? e.message : String(e));
      return false;
    }
  };
  return evalInPage(verifySelector, selectorArgExpr);
}

export function evalSelectShipMode(domHelpersJs: string, argExpr: string, presaleRules?: Partial<InPagePresaleRadioRules>): string {
  const selectShipMode: (wrapped: {
    payload: { kind: "presale" | "spot"; presaleText?: string; spotText?: string; presaleRules?: InPagePresaleRadioRules };
    rules: InPagePresaleRadioRules;
  }) => Promise<{
    ok: boolean;
    disabled?: boolean;
    matchedLabel?: string;
    alreadyChecked?: boolean;
  }> = async ({ payload: { kind, presaleText, spotText, presaleRules: argRules }, rules: injectedRules }) => {
    const compileRule = (val: unknown, fb: string, flags?: string): RegExp => {
      if (typeof val === "string" && val.length <= 260 && val.trim()) {
        try { return new RegExp(val.trim(), flags); } catch (err) { console.warn("[ego] invalid presale regex:", err instanceof Error ? err.message : String(err)); }
      }
      return new RegExp(fb, flags);
    };
    const r = argRules && typeof argRules === "object" ? argRules : injectedRules;
    const preNorm = String(presaleText || "全款预售").replace(/\s+/g, "").trim();
    const spotNorm = String(spotText || "现货").replace(/\s+/g, "").trim();
    const mixedRe = compileRule(r?.mixedExcludeRegex, "现货预售|预售混合|阶梯");
    const preLabelRe = compileRule(r?.presaleLabelRegex, "^(?:全款预售|预售模式|预售)(?:$|[（(])");
    const preParentRe = compileRule(r?.presaleParentOnlyRegex, "^预售(?:$|[（(])");
    const preSubRe = compileRule(r?.presaleSubLabelRegex, "^全款预售(?:$|[（(])");
    const spotLabelRe = compileRule(r?.spotLabelRegex, "^现货(?:$|[（(])");
    const disClsRe = compileRule(r?.disabledClassRegex, "\\bdisabled\\b|radio(?:-wrapper)?-disabled", "i");
    const chkClsRe = compileRule(r?.checkedClassRegex, "radio(?:-wrapper)?-checked", "i");
    const matchTarget = (t: string, targetKind: "presale" | "spot") => {
      if (!t || mixedRe.test(t)) return false;
      if (targetKind === "presale") {
        return (Boolean(preNorm) && t.includes(preNorm)) || preLabelRe.test(t);
      }
      return (Boolean(spotNorm) && t.includes(spotNorm)) || spotLabelRe.test(t);
    };
    const findRadio = (targetKind: "presale" | "spot") => {
      const hosts = [...document.querySelectorAll("label, [class*='radio-wrapper'], [role='radio']")].filter((el) => isVis(el));
      for (const host of hosts) {
        const txt = norm(host, true);
        if (!matchTarget(txt, targetKind)) continue;
        const inp = host.querySelector("input[type='radio']");
        const cls = String(host.className || "") + " " + String(inp?.parentElement?.className || "");
        const disabled = Boolean(
          (inp instanceof HTMLInputElement && inp.disabled)
          || host.getAttribute("aria-disabled") === "true"
          || disClsRe.test(cls),
        );
        const checked = Boolean(
          (inp instanceof HTMLInputElement && inp.checked)
          || host.getAttribute("aria-checked") === "true"
          || chkClsRe.test(cls),
        );
        return { host, txt, disabled, checked };
      }
      return null;
    };
    const hit = findRadio(kind);
    if (!hit) return { ok: false };
    if (hit.disabled) return { ok: false, disabled: true, matchedLabel: hit.txt };
    const findSubPresaleRadio = () => {
      const subHosts = [...document.querySelectorAll("label, [class*='radio-wrapper'], [role='radio']")].filter((el) => isVis(el));
      return subHosts.find((el) => el !== hit.host && preSubRe.test(norm(el, true))) || null;
    };
    if (!hit.checked && hit.host instanceof HTMLElement) {
      hit.host.scrollIntoView({ block: "center" });
      hit.host.click();
      if (kind === "presale" && preParentRe.test(hit.txt)) {
        for (let i = 0; i < 10; i++) {
          await sleepIn(60);
          if (findSubPresaleRadio()) break;
        }
      } else {
        await sleepIn(300);
      }
    }
    if (kind === "presale" && preParentRe.test(hit.txt)) {
      let subHit = findSubPresaleRadio();
      if (!subHit && hit.checked) {
        for (let i = 0; i < 5; i++) {
          await sleepIn(60);
          subHit = findSubPresaleRadio();
          if (subHit) break;
        }
      }
      if (subHit instanceof HTMLElement) {
        const subInp = subHit.querySelector("input[type='radio']");
        const subCls = String(subHit.className || "") + " " + String(subInp?.parentElement?.className || "");
        const subDisabled = Boolean(
          (subInp instanceof HTMLInputElement && subInp.disabled)
          || subHit.getAttribute("aria-disabled") === "true"
          || disClsRe.test(subCls),
        );
        if (subDisabled) {
          return { ok: false, disabled: true, matchedLabel: norm(subHit, true) || "全款预售" };
        }
        const subChecked = Boolean(
          (subInp instanceof HTMLInputElement && subInp.checked)
          || subHit.getAttribute("aria-checked") === "true"
          || chkClsRe.test(subCls),
        );
        if (!subChecked) {
          subHit.click();
          await sleepIn(250);
        }
      }
    }
    return { ok: true, matchedLabel: hit.txt, alreadyChecked: hit.checked };
  };
  return evalInPageWithPreamble(domHelpersJs, selectShipMode, wrapPresaleEvalArg(argExpr, presaleRules));
}

export function evalFillPresaleDays(domHelpersJs: string, daysArgExpr: string, presaleRules?: Partial<InPagePresaleRadioRules>): string {
  const fillPresaleDays: (wrapped: { payload: number; rules: InPagePresaleRadioRules }) => boolean = ({ payload: days, rules: r }) => {
    const compileRule = (val: unknown, fb: string): RegExp => {
      if (typeof val === "string" && val.length <= 260 && val.trim()) {
        try { return new RegExp(val.trim()); } catch (err) { console.warn("[ego] invalid presale regex:", err instanceof Error ? err.message : String(err)); }
      }
      return new RegExp(fb);
    };
    const hostRe = compileRule(r?.presaleDaysHostRegex, "预售|天后发货|发货天数");
    const hintRe = compileRule(r?.presaleDaysHintRegex, "天|请输入");
    const el = [...document.querySelectorAll("input")].find((i) => {
      const t = String(i.type || "text").toLowerCase();
      if (t === "radio" || t === "checkbox" || t === "hidden" || t === "file" || t === "button" || t === "submit") return false;
      if (!isVis(i)) return false;
      const hostText = i.closest(".auxo-form-item, .ant-form-item, [class$='-form-item'], [class*='presale'], div, label")?.textContent || "";
      return hostRe.test(hostText) && hintRe.test((i.getAttribute("placeholder") || "") + hostText);
    });
    return el ? setNative(el, String(days), true) : false;
  };
  return evalInPageWithPreamble(domHelpersJs, fillPresaleDays, wrapPresaleEvalArg(daysArgExpr, presaleRules));
}

export function evalFillAndReadbackCloneSkus(domHelpersJs: string, argExpr: string, presaleRules?: Partial<InPagePresaleRadioRules>): string {
  const fillAndReadback: (wrapped: {
    payload: {
      titleSel: string;
      stockSel: string;
      erpSel: string;
      priceSel: string;
      skus?: readonly CloneSkuInput[];
      presaleText?: string;
      spotText?: string;
      presaleRules?: InPagePresaleRadioRules;
    };
    rules: InPagePresaleRadioRules;
  }) => Promise<{
    title: string;
    skuCodes: string[];
    pricesFen: number[];
    stocks: number[];
    shipModeKind?: "spot" | "presale";
    presaleDays?: number | null;
  }> = async ({
    payload: {
      titleSel,
      stockSel,
      erpSel,
      priceSel,
      skus,
      presaleText,
      spotText,
      presaleRules: argRules,
    },
    rules: injectedRules,
  }) => {
    const compileRule = (val: unknown, fb: string): RegExp => {
      if (typeof val === "string" && val.length <= 260 && val.trim()) {
        try { return new RegExp(val.trim()); } catch (err) { console.warn("[ego] invalid presale regex:", err instanceof Error ? err.message : String(err)); }
      }
      return new RegExp(fb);
    };
    const r = argRules && typeof argRules === "object" ? argRules : injectedRules;
    const mixedRe = compileRule(r?.mixedExcludeRegex, "现货预售|预售混合|阶梯");
    const preLabelRe = compileRule(r?.presaleLabelRegex, "^(?:全款预售|预售模式|预售)(?:$|[（(])");
    const spotLabelRe = compileRule(r?.spotLabelRegex, "^现货(?:$|[（(])");
    const hostRe = compileRule(r?.presaleDaysHostRegex, "预售|天后发货|发货天数");
    const hintRe = compileRule(r?.presaleDaysHintRegex, "天|请输入");
    const locateRows = () => {
      const allInputs = [...document.querySelectorAll("input")];
      const stockEls = [...document.querySelectorAll(stockSel)].map(asField);
      const erpEls = [...document.querySelectorAll(erpSel)].map(asField);
      const fbPrices = [...document.querySelectorAll(priceSel)].map(asField);
      const getRow = (i: number) => {
        const stockEl = stockEls[i] || null;
        const erpEl = erpEls[i] || null;
        const row = stockEl?.closest("tr, [class*='row'], [class*='sku'], [class*='item']") || erpEl?.closest("tr, [class*='row'], [class*='sku'], [class*='item']");
        const prev = stockEl instanceof HTMLInputElement ? allInputs[allInputs.indexOf(stockEl) - 1] : null;
        const priceEl = asField(row?.querySelector('input.ecom-g-input-number-input[placeholder="请输入"]'))
          || (prev?.type === "text" && prev.className.includes("input-number") ? prev : null)
          || fbPrices[i]
          || null;
        return { stockEl, erpEl: asField(row?.querySelector(erpSel)) || erpEl, priceEl };
      };
      return { count: Math.max(stockEls.length, erpEls.length), getRow };
    };
    if (Array.isArray(skus) && skus.length > 0) {
      const { getRow } = locateRows();
      for (let i = 0; i < skus.length; i++) {
        const { stockEl, erpEl, priceEl } = getRow(i);
        const sku = skus[i];
        if (priceEl) setNative(priceEl, (sku.priceFen / 100).toFixed(2).replace(/\.00$/, ""), true);
        if (stockEl) setNative(stockEl, String(sku.initialSafeStock), true);
        if (erpEl) setNative(erpEl, sku.skuCode, true);
      }
      await sleepIn(800);
    }
    const titleEl = asField(document.querySelector(titleSel));
    const title = titleEl?.value?.trim() || "";
    const { count, getRow } = locateRows();
    const skuCodes: string[] = [];
    const pricesFen: number[] = [];
    const stocks: number[] = [];
    for (let i = 0; i < count; i++) {
      const { stockEl, erpEl, priceEl } = getRow(i);
      const code = erpEl?.value?.trim() || "";
      const p = Math.round(Number.parseFloat(String(priceEl?.value || "").replace(/[^\d.]/g, "")) * 100);
      const st = Number.parseInt(stockEl?.value || "", 10);
      if (!code && !Number.isFinite(p) && !Number.isFinite(st)) continue;
      skuCodes.push(code);
      pricesFen.push(Number.isFinite(p) && p > 0 ? p : 0);
      stocks.push(Number.isFinite(st) ? st : -1);
    }
    const preNorm = String(presaleText || "全款预售").replace(/\s+/g, "").trim();
    const spotNorm = String(spotText || "现货").replace(/\s+/g, "").trim();
    let shipModeKind: "spot" | "presale" | undefined;
    const checkedRadios = [...document.querySelectorAll("input[type='radio']:checked, [role='radio'][aria-checked='true'], [class*='radio'][class*='checked'], [aria-pressed='true']")];
    for (const el of checkedRadios) {
      const labelHost = el.closest("label, [class*='radio-wrapper'], [role='radio'], [class*='option']")
        || el.closest("[class*='radio']")
        || el.parentElement
        || el;
      const txt = norm(labelHost, true);
      if (!txt || mixedRe.test(txt)) continue;
      if ((preNorm && txt.includes(preNorm)) || preLabelRe.test(txt)) { shipModeKind = "presale"; break; }
      if ((spotNorm && txt.includes(spotNorm)) || spotLabelRe.test(txt)) { shipModeKind = "spot"; }
    }
    const daysEl = [...document.querySelectorAll("input")].find((i) => {
      const t = String(i.type || "text").toLowerCase();
      if (t === "radio" || t === "checkbox" || t === "hidden" || t === "file" || t === "button" || t === "submit") return false;
      if (!isVis(i)) return false;
      const host = i.closest(".auxo-form-item, .ant-form-item, [class$='-form-item'], [class*='presale'], label")
        || i.closest("div");
      const hostText = host?.textContent || "";
      return hostRe.test(hostText) && hintRe.test((i.getAttribute("placeholder") || "") + hostText);
    });
    const parsedDays = daysEl ? Number.parseInt(String(daysEl.value || "").trim(), 10) : Number.NaN;
    const presaleDays = Number.isSafeInteger(parsedDays) && parsedDays > 0 ? parsedDays : null;
    return { title, skuCodes, pricesFen, stocks, ...(shipModeKind ? { shipModeKind } : {}), presaleDays };
  };
  return evalInPageWithPreamble(domHelpersJs, fillAndReadback, wrapPresaleEvalArg(argExpr, presaleRules));
}

export function evalFindButtonCoords(domHelpersJs: string, targetArgExpr: string): string {
  const findCoords: (target: string) => { x: number; y: number } | null = (target) => {
    const btn = [...document.querySelectorAll("button, [role='button']")].find(
      (b) => isVis(b) && norm(b, true).includes(target.replace(/\s+/g, "")),
    );
    if (!btn) return null;
    btn.scrollIntoView({ block: "center" });
    const r = btn.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  };
  return evalInPageWithPreamble(domHelpersJs, findCoords, targetArgExpr);
}

export function evalSearchGoodsList(domHelpersJs: string, argExpr: string): string {
  const searchGoods: (arg: { sel: string; q: string }) => void = ({ sel, q }) => {
    const inp = document.querySelector(sel);
    if (!inp || !(inp instanceof HTMLInputElement)) return;
    setNative(inp, q);
    inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    const btn = [...document.querySelectorAll("button")].find((b) => /^(?:查询|搜索)$/.test(norm(b)));
    if (btn) btn.click();
  };
  return evalInPageWithPreamble(domHelpersJs, searchGoods, argExpr);
}

export function evalOpenStockDrawer(domHelpersJs: string, argExpr: string): string {
  const openDrawer: (arg: { sku: string; prodId: string; triggers: readonly string[] }) => {
    found: boolean;
    triggerMissing?: boolean;
    clicked?: boolean;
  } = ({ sku, prodId, triggers }) => {
    const hit = [...document.querySelectorAll("tr, [class*='product-item'], [class*='goods-item']")].find(
      (r) => (Boolean(prodId) && textOf(r).includes(prodId)) || (Boolean(sku) && matchSkuExact(textOf(r), sku)),
    );
    if (!hit) return { found: false };
    const btn = [...hit.querySelectorAll("button, a, span")].find((el) => triggers.some((label) => norm(el) === label));
    if (!(btn instanceof HTMLElement)) return { found: true, triggerMissing: true };
    btn.click();
    return { found: true, clicked: true };
  };
  return evalInPageWithPreamble(domHelpersJs, openDrawer, argExpr);
}

export function evalEditAndSaveStockDrawer(domHelpersJs: string, argExpr: string): string {
  const editAndSave: (arg: {
    drawerSel: string;
    inputSel: string;
    saveRegexStr: string;
    target: number;
    sku: string;
  }) => { ok: boolean; error?: string; previousStock?: number; isMultiSkuDrawer?: boolean } = ({
    drawerSel,
    inputSel,
    saveRegexStr,
    target,
    sku,
  }) => {
    const drawer = document.querySelector(drawerSel);
    if (!drawer) return { ok: false, error: "库存抽屉未渲染" };
    const cleanSku = String(sku || "").trim();
    const tbodyRows = [...drawer.querySelectorAll("tbody tr")];
    const matchedRows = cleanSku ? tbodyRows.filter((tr) => matchSkuExact(textOf(tr), cleanSku)) : [];
    if (cleanSku) {
      if (matchedRows.length > 1) {
        return { ok: false, error: "库存抽屉存在多行重复商家编码 " + cleanSku.toUpperCase() + "，拒绝盲改" };
      }
      if (tbodyRows.length > 0 && matchedRows.length === 0) {
        return { ok: false, error: "库存抽屉未精确匹配目标商家编码 " + cleanSku.toUpperCase() + "，拒绝盲改首行" };
      }
      if (tbodyRows.length === 0 && !matchSkuExact(textOf(drawer), cleanSku)) {
        return { ok: false, error: "库存抽屉未包含目标商家编码 " + cleanSku.toUpperCase() + "，拒绝盲改" };
      }
    }
    const matchedRow = matchedRows[0];
    const scope = matchedRow || (!cleanSku ? tbodyRows[0] : undefined) || drawer;
    const scopeNums = [...scope.querySelectorAll("input.optimus_fems-input-number-input, input[type='text'], input[type='number']")];
    const allNums = [...drawer.querySelectorAll(inputSel)];
    const input = asField(scopeNums[scopeNums.length - 1]) || (!cleanSku && tbodyRows.length <= 1 ? asField(allNums[allNums.length - 1]) : null);
    if (!input) return { ok: false, error: "库存输入框未找到" };
    const prev = Number.parseInt(String(input.value || "").replace(/[^\d]/g, ""), 10);
    setNative(input, String(target), true);
    if (Number.parseInt(String(input.value || "").replace(/[^\d-]/g, ""), 10) !== target) {
      return { ok: false, error: "改后库存输入读回不一致（期望 " + target + "，实际 " + String(input.value || "") + "）" };
    }
    const saveBtn = [...drawer.querySelectorAll("button")].find((b) => new RegExp(saveRegexStr).test(norm(b)));
    if (!saveBtn) return { ok: false, error: "未匹配到「保 存」按钮" };
    saveBtn.click();
    return { ok: true, previousStock: Number.isFinite(prev) ? prev : undefined, isMultiSkuDrawer: tbodyRows.length > 1 };
  };
  return evalInPageWithPreamble(domHelpersJs, editAndSave, argExpr);
}

export function evalReadStockAfterSave(domHelpersJs: string, argExpr: string): string {
  const readAfterSave: (arg: { sku: string; prodId: string; drawerSel: string }) => {
    drawerStillOpen: boolean;
    errToast?: string;
    domStock?: number;
  } = ({ sku, prodId, drawerSel }) => {
    const rows = [...document.querySelectorAll("tr, [class*='product-item'], [class*='goods-item']")];
    const hit = (sku ? rows.find((r) => matchSkuExact(textOf(r), sku)) : undefined)
      || (prodId ? rows.find((r) => textOf(r).includes(prodId) && (!sku || !textOf(r) || !/[A-Z]{2,}-[A-Z0-9_-]+/i.test(textOf(r)))) : undefined);
    const sm = hit ? /(?:可售库存|库存)[：:\s]*(\d+)/.exec(textOf(hit)) : null;
    return {
      drawerStillOpen: Boolean(document.querySelector(drawerSel)),
      errToast: [...document.querySelectorAll("[role='alert'], [class*='-message-error']")].map((e) => norm(e)).find(Boolean) || undefined,
      domStock: sm?.[1] ? Number.parseInt(sm[1], 10) : undefined,
    };
  };
  return evalInPageWithPreamble(domHelpersJs, readAfterSave, argExpr);
}

export function evalClickNewAddressButton(domHelpersJs: string, argExpr: string): string {
  const clickNewAddress: (arg: { btnText?: string }) => void = ({ btnText }) => {
    const btn = [...document.querySelectorAll("button, a, span")].find(
      (el) => isVis(el) && new RegExp("^(?:\\+\\s*)?(?:" + (btnText || "新建地址") + "|新增地址|添加地址)$").test(norm(el, true)),
    );
    if (btn instanceof HTMLElement) btn.click();
  };
  return evalInPageWithPreamble(domHelpersJs, clickNewAddress, argExpr);
}

export function evalPrefillAddressModal(domHelpersJs: string, argExpr: string): string {
  const prefillAddress: (arg: { inp: AddressPrefillInput; loc: InPageLocator }) => Promise<{
    ok: boolean;
    error?: string;
    readback: {
      alias: string;
      contactPhone: string;
      detail: string;
      aftersaleRemark: string;
      hasSmsCodeInput: boolean;
      smartFillClicked: boolean;
    };
  }> = async ({ inp, loc }) => {
    const modal = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, .auxo-modal-content, .ant-modal-content, [role='dialog']")].find(
      (m) => isVis(m) && /联系人|详细地址|新建地址|新增地址|发货地址/.test(textOf(m)),
    ) || null;
    if (!modal) {
      return {
        ok: false,
        error: "未检测到可见的新建地址弹窗/抽屉，已中止预填",
        readback: { alias: "", contactPhone: "", detail: "", aftersaleRemark: "", hasSmsCodeInput: false, smartFillClicked: false },
      };
    }
    const smart = loc.smartFillTextarea ? asField(modal.querySelector(loc.smartFillTextarea)) : null;
    let smartFillClicked = false;
    if (smart && isVis(smart) && inp.smartFillLine) {
      setNative(smart, inp.smartFillLine, true);
      await sleepIn(180);
      const smartBtn = [...modal.querySelectorAll("button, a, span")].find(
        (b) => isVis(b) && norm(b, true) === (loc.smartFillActionText || "智能识别"),
      );
      if (smartBtn instanceof HTMLElement) {
        smartBtn.click();
        smartFillClicked = true;
        await sleepIn(650);
      }
    }
    const nameEl = loc.contactNameInput ? asField(modal.querySelector(loc.contactNameInput)) : null;
    const phoneEl = loc.contactPhoneInput ? asField(modal.querySelector(loc.contactPhoneInput)) : null;
    const detailEl = loc.detailAddressInput ? asField(modal.querySelector(loc.detailAddressInput)) : null;
    const smsEl = asField(modal.querySelector(loc.smsCodeInput || "input[placeholder*='验证码']"));
    const knownCoreSet = new Set<Element>([smart, nameEl, phoneEl, detailEl, smsEl].filter((x): x is HTMLInputElement | HTMLTextAreaElement => Boolean(x)));
    const isRemarkContext = (el: HTMLInputElement | HTMLTextAreaElement): boolean => {
      const readAttr = (name: string): string => (typeof el.getAttribute === "function" ? String(el.getAttribute(name) || "") : "");
      const attrs = `${readAttr("aria-label")} ${readAttr("placeholder")} ${readAttr("name")}`;
      if (/售后备注|退货备注/.test(attrs)) return true;
      const id = readAttr("id");
      const linkedLbl = id && typeof modal.querySelector === "function" ? modal.querySelector(`label[for="${id}"]`) : null;
      const host = typeof el.closest === "function"
        ? (el.closest(".auxo-form-item, .ant-form-item, [class$='-form-item'], tr, label") || el.closest("div"))
        : null;
      const ctxText = `${linkedLbl ? textOf(linkedLbl) : ""} ${host ? textOf(host) : ""}`;
      return /售后备注|退货备注/.test(ctxText);
    };
    const directRemark = loc.aftersaleRemarkInput ? asField(modal.querySelector(loc.aftersaleRemarkInput)) : null;
    const remarkEl = (directRemark && !knownCoreSet.has(directRemark) && isRemarkContext(directRemark) ? directRemark : null)
      || [...modal.querySelectorAll("textarea, input")].map(asField).find((el) => Boolean(el && !knownCoreSet.has(el) && isRemarkContext(el)))
      || null;
    if (nameEl) setNative(nameEl, inp.alias, true);
    if (phoneEl) setNative(phoneEl, inp.contactPhone, true);
    if (detailEl) setNative(detailEl, inp.detail, true);
    if (remarkEl) setNative(remarkEl, "", true);
    if (smsEl && isVis(smsEl)) smsEl.focus();
    const regionEl = [...modal.querySelectorAll("[class*='cascader'], [class*='region'], [class*='area'], input[placeholder*='省'], input[placeholder*='地区']")].find(isVis);
    const regionInputEls = regionEl ? [...regionEl.querySelectorAll("input")].map(asField).filter((x): x is HTMLInputElement => Boolean(x)) : [];
    const regionInputVals = regionInputEls.filter(isVis).map((el) => String(el.value || "").trim()).filter(Boolean);
    const regionField = asField(regionEl || null);
    const regionText = regionEl ? (String(regionField?.value || "").trim() || regionInputVals.join("/") || norm(regionEl)) : "";
    const hasRegionValue = !regionEl || (Boolean(regionText) && !/^请选择/.test(regionText));
    const allowedFields = new Set<Element>([smart, nameEl, phoneEl, detailEl, remarkEl, smsEl, regionField, ...regionInputEls].filter((x): x is HTMLInputElement | HTMLTextAreaElement => Boolean(x)));
    const unexpectedNonEmpty = [...modal.querySelectorAll("input, textarea")].map(asField).filter((el): el is HTMLInputElement | HTMLTextAreaElement => {
      if (!el || allowedFields.has(el) || !isVis(el)) return false;
      const t = String(el.type || "").toLowerCase();
      if (t === "hidden" || t === "checkbox" || t === "radio" || t === "button" || t === "submit" || t === "file") return false;
      return String(el.value || "").trim() !== "";
    });
    const readback = {
      alias: String(nameEl?.value || "").trim(),
      contactPhone: String(phoneEl?.value || "").trim(),
      detail: String(detailEl?.value || "").trim(),
      aftersaleRemark: String(remarkEl?.value || "").trim(),
      hasSmsCodeInput: Boolean(smsEl && isVis(smsEl)),
      smartFillClicked,
    };
    if (inp.dryRunCloseModal) {
      const closeBtn = modal.querySelector("button[aria-label='Close'], [class*='modal-close'], [class*='drawer-close']")
        || [...modal.querySelectorAll("button")].find((b) => isVis(b) && /^取\s*消$/.test(norm(b)));
      if (closeBtn instanceof HTMLElement) closeBtn.click();
    }
    const needSmart = Boolean(inp.smartFillLine && smart && isVis(smart));
    if (!remarkEl) {
      return { ok: false, error: "未按标签/无障碍上下文定位到售后备注输入框，按 Fail-Closed 中止防隐私残留", readback };
    }
    if (unexpectedNonEmpty.length > 0) {
      return { ok: false, error: `新建地址弹窗存在 ${unexpectedNonEmpty.length} 个未识别的非空输入框，按 Fail-Closed 中止防隐私泄露`, readback };
    }
    const ok = Boolean(
      nameEl && phoneEl && detailEl
        && readback.alias === inp.alias
        && readback.contactPhone === inp.contactPhone
        && readback.detail === inp.detail
        && readback.aftersaleRemark === ""
        && (!needSmart || smartFillClicked)
        && hasRegionValue,
    );
    return { ok, readback };
  };
  return evalInPageWithPreamble(domHelpersJs, prefillAddress, argExpr);
}
