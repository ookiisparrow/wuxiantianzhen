import { evalInPage } from "./pageCommon.ts";

export function evalVerifyInputSelector(selectorArgExpr: string): string {
  return evalInPage(
    `(sel) => { try { const el = document.querySelector(sel); const r = el?.getBoundingClientRect(); return Boolean(r && r.width > 0 && r.height > 0 && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")); } catch (e) { console.warn("[ego] verify selector failed:", sel, e?.message || e); return false; } }`,
    selectorArgExpr,
  );
}

export function evalFillPresaleDays(domHelpersJs: string, daysArgExpr: string): string {
  return evalInPage(
    `(days) => {
      ${domHelpersJs}
      const el = [...document.querySelectorAll("input")].find((i) => /预售|天后发货|发货天数/.test(i.closest("[class*='form-item'], [class*='presale'], div, label")?.textContent || "") && /天|请输入/.test((i.getAttribute("placeholder") || "") + (i.closest("[class*='form-item'], [class*='presale'], div, label")?.textContent || "")));
      return el ? setNative(el, String(days), true) : false;
    }`,
    daysArgExpr,
  );
}

export function evalFillAndReadbackCloneSkus(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `async ({ titleSel, stockSel, erpSel, priceSel, skus }) => {
  ${domHelpersJs}
  const locateRows = () => {
    const allInputs = [...document.querySelectorAll("input")], stockEls = [...document.querySelectorAll(stockSel)], erpEls = [...document.querySelectorAll(erpSel)], fbPrices = [...document.querySelectorAll(priceSel)];
    const getRow = (i) => {
      const stockEl = stockEls[i] || null, erpEl = erpEls[i] || null;
      const row = stockEl?.closest("tr, [class*='row'], [class*='sku'], [class*='item']") || erpEl?.closest("tr, [class*='row'], [class*='sku'], [class*='item']");
      const prev = stockEl ? allInputs[allInputs.indexOf(stockEl) - 1] : null;
      const priceEl = row?.querySelector('input.ecom-g-input-number-input[placeholder="请输入"]') || (prev?.type === "text" && prev.className.includes("input-number") ? prev : null) || fbPrices[i] || null;
      return { stockEl, erpEl: row?.querySelector(erpSel) || erpEl, priceEl };
    };
    return { count: Math.max(stockEls.length, erpEls.length), getRow };
  };
  if (Array.isArray(skus) && skus.length > 0) {
    const { getRow } = locateRows();
    for (let i = 0; i < skus.length; i++) {
      const { stockEl, erpEl, priceEl } = getRow(i), sku = skus[i];
      if (priceEl) setNative(priceEl, (sku.priceFen / 100).toFixed(2).replace(/\\.00$/, ""), true);
      if (stockEl) setNative(stockEl, String(sku.initialSafeStock), true);
      if (erpEl) setNative(erpEl, sku.skuCode, true);
    }
    await sleepIn(800);
  }
  const title = document.querySelector(titleSel)?.value?.trim() || "";
  const { count, getRow } = locateRows(), skuCodes = [], pricesFen = [], stocks = [];
  for (let i = 0; i < count; i++) {
    const { stockEl, erpEl, priceEl } = getRow(i);
    const code = erpEl?.value?.trim() || "", p = Math.round(Number.parseFloat(String(priceEl?.value || "").replace(/[^\\d.]/g, "")) * 100), st = Number.parseInt(stockEl?.value || "", 10);
    if (!code && !Number.isFinite(p) && !Number.isFinite(st)) continue;
    skuCodes.push(code); pricesFen.push(Number.isFinite(p) && p > 0 ? p : 0); stocks.push(Number.isFinite(st) ? st : -1);
  }
  return { title, skuCodes, pricesFen, stocks };
}`,
    argExpr,
  );
}

export function evalFindButtonCoords(domHelpersJs: string, targetArgExpr: string): string {
  return evalInPage(
    `(target) => {
    ${domHelpersJs}
    const btn = [...document.querySelectorAll("button, [role='button']")].find((b) => isVis(b) && norm(b, true).includes(target.replace(/\\s+/g, "")));
    if (!btn) return null;
    btn.scrollIntoView({ block: "center" }); const r = btn.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }`,
    targetArgExpr,
  );
}

export function evalSearchGoodsList(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `({ sel, q }) => {
    ${domHelpersJs}
    const inp = document.querySelector(sel);
    if (!inp || !(inp instanceof HTMLInputElement)) return;
    setNative(inp, q); inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    const btn = [...document.querySelectorAll("button")].find((b) => /^(?:查询|搜索)$/.test(norm(b))); if (btn) btn.click();
  }`,
    argExpr,
  );
}

export function evalOpenStockDrawer(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `({ sku, prodId, triggers }) => {
  ${domHelpersJs}
  const hit = [...document.querySelectorAll("tr, [class*='product-item'], [class*='goods-item']")].find((r) => (prodId && (r.innerText || "").includes(prodId)) || (sku && matchSkuExact(r.innerText || "", sku)));
  if (!hit) return { found: false };
  const btn = [...hit.querySelectorAll("button, a, span")].find((el) => triggers.some((label) => norm(el) === label));
  if (!btn) return { found: true, triggerMissing: true };
  btn.click(); return { found: true, clicked: true };
}`,
    argExpr,
  );
}

export function evalEditAndSaveStockDrawer(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `({ drawerSel, inputSel, saveRegexStr, target, sku }) => {
  ${domHelpersJs}
  const drawer = document.querySelector(drawerSel);
  if (!drawer) return { ok: false, error: "库存抽屉未渲染" };
  const tbodyRows = [...drawer.querySelectorAll("tbody tr")], matchedRow = sku ? tbodyRows.find((tr) => matchSkuExact(tr.innerText || "", sku)) : undefined;
  if (tbodyRows.length > 1 && sku && !matchedRow) return { ok: false, error: "多规格抽屉未精确定位目标商家编码 " + sku.trim().toUpperCase() + "，拒绝盲改最后一行" };
  const scope = matchedRow || tbodyRows[0] || drawer;
  const scopeNums = [...scope.querySelectorAll("input.optimus_fems-input-number-input, input[type='text'], input[type='number']")], allNums = [...drawer.querySelectorAll(inputSel)];
  const input = scopeNums[scopeNums.length - 1] || (tbodyRows.length <= 1 ? allNums[allNums.length - 1] : null);
  if (!input) return { ok: false, error: "库存输入框未找到" };
  const prev = Number.parseInt(String(input.value || "").replace(/[^\\d]/g, ""), 10);
  setNative(input, String(target), true);
  if (Number.parseInt(String(input.value || "").replace(/[^\\d-]/g, ""), 10) !== target) return { ok: false, error: "改后库存输入读回不一致（期望 " + target + "，实际 " + String(input.value || "") + "）" };
  const saveBtn = [...drawer.querySelectorAll("button")].find((b) => new RegExp(saveRegexStr).test(norm(b)));
  if (!saveBtn) return { ok: false, error: "未匹配到「保 存」按钮" };
  saveBtn.click(); return { ok: true, previousStock: Number.isFinite(prev) ? prev : undefined, isMultiSkuDrawer: tbodyRows.length > 1 };
}`,
    argExpr,
  );
}

export function evalReadStockAfterSave(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `({ sku, prodId, drawerSel }) => {
    ${domHelpersJs}
    const rows = [...document.querySelectorAll("tr, [class*='product-item'], [class*='goods-item']")];
    const hit = (sku ? rows.find((r) => matchSkuExact(r.innerText || "", sku)) : undefined)
      || (prodId ? rows.find((r) => (r.innerText || "").includes(prodId) && (!sku || !r.innerText || !/[A-Z]{2,}-[A-Z0-9_-]+/i.test(r.innerText))) : undefined);
    const sm = hit ? /(?:可售库存|库存)[：:\\s]*(\\d+)/.exec(hit.innerText || "") : null;
    return {
      drawerStillOpen: Boolean(document.querySelector(drawerSel)),
      errToast: [...document.querySelectorAll("[role='alert'], [class*='-message-error']")].map((e) => norm(e)).find(Boolean) || undefined,
      domStock: sm ? Number.parseInt(sm[1], 10) : undefined,
    };
  }`,
    argExpr,
  );
}

export function evalClickNewAddressButton(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `({ btnText }) => {
  ${domHelpersJs}
  const btn = [...document.querySelectorAll("button, a, span")].find((el) => isVis(el) && new RegExp("^(?:\\\\+\\\\s*)?(?:" + (btnText || "新建地址") + "|新增地址|添加地址)$").test(norm(el, true)));
  if (btn) btn.click();
}`,
    argExpr,
  );
}

export function evalPrefillAddressModal(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `async ({ inp, loc }) => {
  ${domHelpersJs}
  const modal = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, .auxo-modal-content, .ant-modal-content, [role='dialog']")].find((m) => isVis(m) && /联系人|详细地址|新建地址|新增地址|发货地址/.test(m.innerText || "")) || null;
  if (!modal) return { ok: false, error: "未检测到可见的新建地址弹窗/抽屉，已中止预填", readback: { alias: "", contactPhone: "", detail: "", aftersaleRemark: "", hasSmsCodeInput: false, smartFillClicked: false } };
  const smart = modal.querySelector(loc.smartFillTextarea);
  let smartFillClicked = false;
  if (smart && isVis(smart) && inp.smartFillLine) {
    setNative(smart, inp.smartFillLine, true); await sleepIn(180);
    const smartBtn = [...modal.querySelectorAll("button, a, span")].find((b) => isVis(b) && norm(b, true) === (loc.smartFillActionText || "智能识别"));
    if (smartBtn) { smartBtn.click(); smartFillClicked = true; await sleepIn(650); }
  }
  const nameEl = modal.querySelector(loc.contactNameInput), phoneEl = modal.querySelector(loc.contactPhoneInput), detailEl = modal.querySelector(loc.detailAddressInput), remarkEl = modal.querySelector(loc.aftersaleRemarkInput), smsEl = modal.querySelector(loc.smsCodeInput || "input[placeholder*='验证码']");
  if (nameEl) setNative(nameEl, inp.alias, true);
  if (phoneEl) setNative(phoneEl, inp.contactPhone, true);
  if (detailEl) setNative(detailEl, inp.detail, true);
  if (remarkEl) setNative(remarkEl, "", true);
  if (smsEl && isVis(smsEl)) smsEl.focus();
  const regionEl = [...modal.querySelectorAll("[class*='cascader'], [class*='region'], [class*='area'], input[placeholder*='省'], input[placeholder*='地区']")].find(isVis);
  const regionInputVals = regionEl ? [...regionEl.querySelectorAll("input")].filter(isVis).map((el) => String(el.value || "").trim()).filter(Boolean) : [];
  const regionText = regionEl ? (String(regionEl.value || "").trim() || regionInputVals.join("/") || norm(regionEl)) : "";
  const hasRegionValue = !regionEl || (Boolean(regionText) && !/^请选择/.test(regionText));
  const readback = { alias: String(nameEl?.value || "").trim(), contactPhone: String(phoneEl?.value || "").trim(), detail: String(detailEl?.value || "").trim(), aftersaleRemark: String(remarkEl?.value || "").trim(), hasSmsCodeInput: Boolean(smsEl && isVis(smsEl)), smartFillClicked };
  if (inp.dryRunCloseModal) {
    const closeBtn = modal.querySelector("button[aria-label='Close'], [class*='modal-close'], [class*='drawer-close']") || [...modal.querySelectorAll("button")].find((b) => isVis(b) && /^取\\s*消$/.test(norm(b)));
    if (closeBtn) closeBtn.click();
  }
  const needSmart = Boolean(inp.smartFillLine && smart && isVis(smart));
  const ok = Boolean(nameEl && phoneEl && detailEl && readback.alias === inp.alias && readback.contactPhone === inp.contactPhone && readback.detail === inp.detail && readback.aftersaleRemark === "" && (!needSmart || smartFillClicked) && hasRegionValue);
  return { ok, readback };
}`,
    argExpr,
  );
}
