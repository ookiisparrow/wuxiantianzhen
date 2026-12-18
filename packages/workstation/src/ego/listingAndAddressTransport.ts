import { DOUDIAN_API_ENDPOINTS, DOUDIAN_PAGE_URLS, extractWeaverShortCode } from "@wxtz/shared";
import { assertBrowserLockToken } from "../browserSession.ts";
import { isRecord } from "../fsUtils.ts";
import { DOUDIAN_AUTH_ERR_RE, DOUDIAN_CAPTCHA_ERR_RE } from "../rules/doudianRiskRules.ts";
import { toStockWriteOutcome } from "./bookingOutcome.ts";
import type { EgoScriptRuntime } from "./egoScriptRunner.ts";
import {
  EGO_SIDECAR_SESSIONS_EXPR,
  type AddressPrefillExecutionResult,
  type CloneListingExecutionResult,
  type EgoBrowserTransport,
  type StockDrawerExecutionResult,
} from "./egoTypes.ts";
import { DOM_HELPERS_JS } from "./inPageSnippets.ts";
import { CDP_RESPONSE_GUARD_JS } from "./responseGuard.ts";

export function createListingAndAddressMethods(
  runtime: EgoScriptRuntime,
  deps: { fetchProductSkuPreview: NonNullable<EgoBrowserTransport["fetchProductSkuPreview"]> },
): {
  executeDirectStockUpdate: NonNullable<EgoBrowserTransport["executeDirectStockUpdate"]>;
  executeCloneListing: EgoBrowserTransport["executeCloneListing"];
  executeStockDrawerUpdate: EgoBrowserTransport["executeStockDrawerUpdate"];
  executeAddressModalPrefill: EgoBrowserTransport["executeAddressModalPrefill"];
} {
  const { runEgoPage, checkWriteAllowed, ensureOriginSnippet, buildNodePacedFetchSnippet } = runtime;
  const { fetchProductSkuPreview } = deps;

  return {
    async executeDirectStockUpdate({ productId, skuId, skuCode, currentStock, targetStock, reqToken, lockToken }) {
      assertBrowserLockToken(lockToken, "executeDirectStockUpdate");
      const cleanPid = String(productId ?? "").trim(), cleanSkuId = String(skuId ?? "").trim(), cleanCode = String(skuCode ?? "").trim(), cleanTok = String(reqToken ?? "").trim();
      checkWriteAllowed("stock_update", {
        ...(cleanPid ? { productIds: [cleanPid] } : {}),
        ...(cleanCode ? { skuCodes: [cleanCode] } : {}),
      });
      const safeCur = Math.max(0, Math.floor(currentStock)), safeTarget = Math.max(0, Math.floor(targetStock));
      const wrapStock = (r: Omit<StockDrawerExecutionResult, "outcome">): StockDrawerExecutionResult => ({
        ...r,
        outcome: toStockWriteOutcome(r, safeTarget),
      });
      if (!cleanPid || !cleanSkuId) return wrapStock({ ok: false, skuCode: cleanCode, ...(cleanPid ? { productId: cleanPid } : {}), previousStock: safeCur, error: "直连改库存缺少 productId / skuId" });
      if (safeTarget === safeCur) return wrapStock({ ok: true, skuCode: cleanCode, productId: cleanPid, previousStock: safeCur, readbackStock: safeCur });
      const payload = {
        stock_list: [{ sku_id: cleanSkuId, stock_base_num: safeCur, stock_incr_num: safeTarget - safeCur, product_id: cleanPid }],
        scene: "商品管理页-编辑库存",
        appid: 1,
      };
      const raw = await runEgoPage<{ error?: string }>({
        timeoutMs: 95_000, ratePath: "/stock/manage/edit", forensicsSource: "executeDirectStockUpdate",
        captchaExpr: `Boolean(_out?.error && ${DOUDIAN_CAPTCHA_ERR_RE.toString()}.test(String(_out.error)))`,
        riskFlags: (r) => ({ captchaDetected: Boolean(r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error)), authRedirected: Boolean(r.error && DOUDIAN_AUTH_ERR_RE.test(r.error)) }),
        buildBody: () => `
${ensureOriginSnippet(DOUDIAN_PAGE_URLS.goodsList)}
${buildNodePacedFetchSnippet()}
const payload = ${JSON.stringify(payload)}, reqToken = ${JSON.stringify(cleanTok)};
const updRes = await safeFetchJson("/stock/manage/edit", { method: "POST", credentials: "include", headers: { "content-type": "application/json", accept: "application/json, text/plain, */*" }, body: JSON.stringify(payload) });
if (updRes.captchaDetected || updRes.authRedirected) {
  const tag = updRes.authRedirected ? "AUTH_EXPIRED" : "CAPTCHA_REQUIRED";
  const detail = [updRes.verifyType, updRes.reason].filter(Boolean).join(" / ");
  return { error: tag + ": " + (updRes.authRedirected ? "抖店登录已失效，已中止库存写入" : "触发抖店安全验证，已中止库存写入") + (detail ? "（" + detail + "）" : "") };
}
if (!updRes.ok || !updRes.body || typeof updRes.body !== "object") return { error: updRes.reason || "stock/manage/edit 请求失败" };
const rawCode = firstNonZeroDoudianBizCode(updRes.body), codeNum = Number(rawCode ?? 0);
if (codeNum === 30001) {
  const pollTok = String(updRes.body?.data?.req_token || reqToken || "").trim();
  if (!pollTok) return { error: "抖店返回异步任务 30001 但缺少 req_token，无法确认库存生效" };
  let completed = false;
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    const poll = await safeFetchJson("${DOUDIAN_API_ENDPOINTS.productCheckReqComplete}?req_token=" + encodeURIComponent(pollTok) + "&appid=1&_bid=ffa_goods", { credentials: "include" });
    if (poll.captchaDetected || poll.authRedirected) {
      const tag = poll.authRedirected ? "AUTH_EXPIRED" : "CAPTCHA_REQUIRED";
      const detail = [poll.verifyType, poll.reason].filter(Boolean).join(" / ");
      return { error: tag + ": " + (poll.authRedirected ? "轮询库存任务时登录失效" : "轮询库存任务时触发安全验证") + (detail ? "（" + detail + "）" : "") };
    }
    const st = Number(poll.body?.data?.status ?? 0);
    if (st === 2) { completed = true; break; }
    if (st === 3 || st === -1) return { error: String(poll.body?.data?.msg || poll.body?.msg || "抖店异步库存任务执行失败") };
  }
  if (!completed) return { error: "等待 checkReqComplete 超时（30s），未确认库存生效" };
} else if (rawCode) return { error: String(updRes.body.msg || updRes.body.message || updRes.body.sub_msg || ("stock/manage/edit 返回错误码 " + rawCode)) };
return {};`,
      });
      if (raw.error) return wrapStock({ ok: false, skuCode: cleanCode, productId: cleanPid, previousStock: safeCur, error: raw.error });
      await new Promise((r) => setTimeout(r, 500));
      const rb = await fetchProductSkuPreview(cleanPid);
      if (rb.authRedirected) return wrapStock({ ok: false, skuCode: cleanCode, productId: cleanPid, previousStock: safeCur, error: "AUTH_EXPIRED: 改后 previewOnline 读回时抖店登录已失效" });
      if (rb.captchaDetected) return wrapStock({ ok: false, skuCode: cleanCode, productId: cleanPid, previousStock: safeCur, error: "CAPTCHA_REQUIRED: 改后 previewOnline 读回时触发抖店安全验证" });
      if (!rb.ok || !rb.body) return wrapStock({ ok: false, skuCode: cleanCode, productId: cleanPid, previousStock: safeCur, error: rb.error || "改后 previewOnline 读回校验失败" });
      const data = isRecord(rb.body) && isRecord(rb.body.data) ? rb.body.data : {};
      const specs = Array.isArray(data.spec_prices) ? data.spec_prices.filter(isRecord) : [];
      const hit = specs.find((s) => String(s.id ?? s.sku_id ?? "") === cleanSkuId) ?? specs.find((s) => String(s.code ?? "").trim().toUpperCase() === cleanCode.toUpperCase());
      const readbackStock = hit && Number.isFinite(Number(hit.stock_num)) ? Number(hit.stock_num) : undefined;
      const ok = readbackStock === safeTarget;
      return wrapStock({
        ok, skuCode: cleanCode, productId: cleanPid, previousStock: safeCur,
        ...(readbackStock !== undefined ? { readbackStock } : {}),
        ...(!ok ? { error: `previewOnline 读回库存不一致（期望 ${safeTarget}，实际 ${String(readbackStock)}）` } : {}),
      });
    },

    async executeCloneListing({ cloneUrl, spec, locators, screenshotPath, verifySelectorOnly, lockToken }) {
      assertBrowserLockToken(lockToken, "executeCloneListing");
      const cloneSkus = [...new Set([spec?.skuCode, ...(spec?.skus ?? []).map((s) => s?.skuCode)].map((s) => String(s ?? "").trim()).filter(Boolean))];
      checkWriteAllowed("product_clone", cloneSkus.length > 0 ? { skuCodes: cloneSkus } : undefined);
      return runEgoPage<CloneListingExecutionResult>({
        timeoutMs: 110_000, ratePath: DOUDIAN_API_ENDPOINTS.productCreate, forensicsSource: "executeCloneListing",
        captchaExpr: `Boolean(_out?.error && ${DOUDIAN_CAPTCHA_ERR_RE.toString()}.test(String(_out.error)))`,
        riskFlags: (r) => ({ captchaDetected: Boolean(r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error)), authRedirected: Boolean(r.error && DOUDIAN_AUTH_ERR_RE.test(r.error)) }),
        buildBody: () => `
const SPEC = ${JSON.stringify(spec)}, LOC = ${JSON.stringify(locators)}, SHOT_PATH = ${JSON.stringify(screenshotPath ?? "")}, VERIFY_ONLY = ${JSON.stringify(verifySelectorOnly ?? null)};
await page.goto(${JSON.stringify(cloneUrl)}, { timeout: 45000 });
const preRisk = await page.evaluate(() => { ${DOM_HELPERS_JS} return checkPageRiskDom(); }).catch((e) => { console.warn("[ego] clone preRisk evaluate failed:", e?.message || e); return { authRedirected: false, captchaDetected: false }; });
if (preRisk.authRedirected || preRisk.captchaDetected) {
  return { ok: false, mode: "ReadyForHumanPublish", readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] }, checkPassed: false, checkMessages: [], error: preRisk.authRedirected ? "AUTH_EXPIRED: 建品页跳转登录，抖店登录已失效" : "CAPTCHA_REQUIRED: 建品页触发抖店安全验证" };
}
await page.waitForSelector(LOC.titleInput, { state: "visible", timeout: 25000 });
if (VERIFY_ONLY?.candidateSelector) {
  const matched = await page.evaluate((sel) => { try { const el = document.querySelector(sel); const r = el?.getBoundingClientRect(); return Boolean(r && r.width > 0 && r.height > 0 && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")); } catch (e) { console.warn("[ego] verify selector failed:", sel, e?.message || e); return false; } }, VERIFY_ONLY.candidateSelector);
  return { ok: Boolean(matched), mode: "ReadyForHumanPublish", readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] }, checkPassed: Boolean(matched), checkMessages: [] };
}
const warnings = [], errText = (e) => (e?.message ? String(e.message).slice(0, 120) : String(e || "unknown"));
await page.fill(LOC.titleInput, SPEC.title);
if (SPEC.shipMode?.kind === "presale") {
  try { await page.click("text=" + (LOC.shipPresaleText || "全款预售"), { timeout: 3000 }); } catch (e) { warnings.push("切换全款预售发货模式失败：" + errText(e)); }
  try {
    const okDays = await page.evaluate((days) => {
      ${DOM_HELPERS_JS}
      const el = [...document.querySelectorAll("input")].find((i) => /预售|天后发货|发货天数/.test(i.closest("[class*='form-item'], [class*='presale'], div, label")?.textContent || "") && /天|请输入/.test((i.getAttribute("placeholder") || "") + (i.closest("[class*='form-item'], [class*='presale'], div, label")?.textContent || "")));
      return el ? setNative(el, String(days), true) : false;
    }, SPEC.shipMode.days);
    if (!okDays) warnings.push("未找到预售发货天数输入框，未能写入预售天数（" + String(SPEC.shipMode.days ?? "") + "天）");
  } catch (e) { warnings.push("填写预售发货天数失败：" + errText(e)); }
} else if (SPEC.shipMode?.kind === "spot") {
  try { await page.click("text=" + (LOC.shipSpotText || "现货"), { timeout: 3000 }); } catch (e) { warnings.push("切换现货发货模式失败：" + errText(e)); }
}
if (Array.isArray(SPEC.mainImagePaths) && SPEC.mainImagePaths.length > 0) {
  try {
    await page.setInputFiles(LOC.mainImageFileInput + " >> nth=0", SPEC.mainImagePaths); await sleep(1500);
    try { await page.click("text=" + LOC.smartCrop34ButtonText, { timeout: 4000 }); }
    catch (e) { warnings.push("主图智能裁剪按钮点击失败（" + String(LOC.smartCrop34ButtonText || "") + "）：" + errText(e)); }
  } catch (e) { warnings.push("上传商品主图失败：" + errText(e)); }
}
if (Array.isArray(SPEC.detailImagePaths) && SPEC.detailImagePaths.length > 0) {
  try { await page.setInputFiles(LOC.mainImageFileInput + " >> nth=-1", SPEC.detailImagePaths); await sleep(1200); }
  catch (e) { warnings.push("上传商品详情图失败：" + errText(e)); }
} else {
  try { await page.click("text=" + LOC.detailFromMainButtonText, { timeout: 3000 }); }
  catch (e) { warnings.push("点击「" + String(LOC.detailFromMainButtonText || "从主图填入") + "」失败：" + errText(e)); }
}
const readback = await page.evaluate(async ({ titleSel, stockSel, erpSel, priceSel, skus }) => {
  ${DOM_HELPERS_JS}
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
}, { titleSel: LOC.titleInput, stockSel: LOC.stockInput, erpSel: LOC.erpCodeInput, priceSel: LOC.priceInput, skus: SPEC.skus });

const takeShot = async () => { if (!SHOT_PATH) return ""; try { await page.screenshot({ path: SHOT_PATH }); return fs.existsSync(SHOT_PATH) ? SHOT_PATH : ""; } catch (e) { console.warn("[ego] screenshot failed:", e?.message || e); return ""; } };
const preOk = readback.title.trim() === String(SPEC.title || "").trim() && Array.isArray(SPEC.skus) && SPEC.skus.length > 0 && readback.skuCodes.length === SPEC.skus.length
  && SPEC.skus.every((s, i) => readback.skuCodes[i] === String(s.skuCode || "").trim() && readback.pricesFen[i] === s.priceFen && readback.stocks[i] === s.initialSafeStock);
if (!preOk) {
  let aria = ""; try { aria = String(await page.snapshot()).slice(0, 4000); } catch (e) { console.warn("[ego] snapshot failed:", e?.message || e); }
  const savedShot = await takeShot();
  return {
    ok: false, mode: "ReadyForHumanPublish", readback, checkPassed: false,
    checkMessages: ["发布前全规格读回校验未通过，已中止点击发布/保存草稿", ...warnings], ...(warnings.length ? { warnings } : {}),
    error: "发布前读回校验未通过（标题或多规格 SKU/价格/库存不匹配），已中止提交",
    ...(aria ? { ariaSnapshot: aria } : {}), ...(savedShot ? { screenshotPath: savedShot } : {}),
  };
}
const clickTrusted = async (label, timeoutMs) => {
  const clean = String(label || "").trim();
  if (!clean) return false;
  for (const sel of ["button:has-text(" + JSON.stringify(clean) + ")", "text=" + clean]) { try { await page.click(sel, { timeout: timeoutMs }); return true; } catch (e) { console.warn("[ego] clickTrusted selector failed:", sel, e?.message || e); } }
  const coords = await page.evaluate((target) => {
    ${DOM_HELPERS_JS}
    const btn = [...document.querySelectorAll("button, [role='button']")].find((b) => isVis(b) && norm(b, true).includes(target.replace(/\\s+/g, "")));
    if (!btn) return null;
    btn.scrollIntoView({ block: "center" }); const r = btn.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }, clean).catch((e) => { console.warn("[ego] clickTrusted coords lookup failed:", e?.message || e); return null; });
  if (!coords) return false;
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await page.cdp("Input.dispatchMouseEvent", { type, x: coords.x, y: coords.y, ...(type !== "mouseMoved" ? { button: "left", clickCount: 1 } : {}) });
  }
  return true;
};
try { if (await clickTrusted(LOC.checkFormButtonText, 5000)) await sleep(1200); else warnings.push("未找到填写检查按钮「" + String(LOC.checkFormButtonText || "") + "」"); }
catch (e) { warnings.push("点击填写检查按钮失败：" + errText(e)); }
let mode = "ReadyForHumanPublish";
if (SPEC.publishAction === "save_draft" || SPEC.publishAction === "submit_publish") {
  const btnText = SPEC.publishAction === "save_draft" ? LOC.saveDraftButtonText : LOC.publishButtonText;
  if (!(await clickTrusted(btnText, 8000))) throw new Error("未找到可点击的「" + btnText + "」按钮");
  await sleep(2000);
  mode = SPEC.publishAction === "save_draft" ? "SaveDraft" : "SubmittedForReview";
}
const savedShot = await takeShot(), pidMatch = /[?&]id=(\\d+)/.exec(await page.evaluate(() => location.href));
return {
  ok: true, mode, ...(pidMatch?.[1] ? { productId: pidMatch[1] } : {}), readback,
  checkPassed: warnings.length === 0, checkMessages: [...warnings], ...(warnings.length ? { warnings } : {}), ...(savedShot ? { screenshotPath: savedShot } : {}),
};`,
      });
    },

    async executeStockDrawerUpdate({ skuCode, productId, targetStock, locators, lockToken }) {
      assertBrowserLockToken(lockToken, "executeStockDrawerUpdate");
      const cleanPid = String(productId ?? "").trim(), cleanCode = String(skuCode ?? "").trim();
      checkWriteAllowed("stock_update", {
        ...(cleanPid ? { productIds: [cleanPid] } : {}),
        ...(cleanCode ? { skuCodes: [cleanCode] } : {}),
      });
      const drawerRes = await runEgoPage<StockDrawerExecutionResult>({
        timeoutMs: 75_000, ratePath: "/stock/manage/edit", forensicsSource: "executeStockDrawerUpdate",
        captchaExpr: `Boolean(_out?.error && ${DOUDIAN_CAPTCHA_ERR_RE.toString()}.test(String(_out.error)))`,
        riskFlags: (r) => ({
          captchaDetected: Boolean(r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error)),
          authRedirected: Boolean(r.error && DOUDIAN_AUTH_ERR_RE.test(r.error)),
        }),
        buildBody: () => `
const SKU = ${JSON.stringify(skuCode)}, PROD_ID = ${JSON.stringify(productId ?? "")}, TARGET = ${Math.max(0, Math.floor(targetStock))}, LOC = ${JSON.stringify(locators)};
const checkDrawerRisk = async (stage) => {
  const risk = await page.evaluate(() => { ${DOM_HELPERS_JS} return checkPageRiskDom(); }).catch((e) => { console.warn("[ego] checkDrawerRisk evaluate failed:", e?.message || e); return { finalUrl: "", authRedirected: false, captchaDetected: false }; });
  if (risk.authRedirected) {
    return { ok: false, skuCode: SKU, ...(PROD_ID ? { productId: PROD_ID } : {}), error: "AUTH_EXPIRED: 库存抽屉" + stage + "检测到抖店登录已失效（" + String(risk.finalUrl || "") + "）" };
  }
  if (risk.captchaDetected) {
    return { ok: false, skuCode: SKU, ...(PROD_ID ? { productId: PROD_ID } : {}), error: "CAPTCHA_REQUIRED: 库存抽屉" + stage + "触发抖店安全验证" };
  }
  return null;
};
await page.cdp("Network.enable"); await page.events();
await page.goto(LOC.goodsListUrl, { timeout: 35000 }); await sleep(2200);
const riskAfterGoto = await checkDrawerRisk("打开商品列表页");
if (riskAfterGoto) return riskAfterGoto;
if ((PROD_ID || SKU) && LOC.searchInput) {
  await page.evaluate(({ sel, q }) => {
    ${DOM_HELPERS_JS}
    const inp = document.querySelector(sel);
    if (!inp || !(inp instanceof HTMLInputElement)) return;
    setNative(inp, q); inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    const btn = [...document.querySelectorAll("button")].find((b) => /^(?:查询|搜索)$/.test(norm(b))); if (btn) btn.click();
  }, { sel: LOC.searchInput, q: PROD_ID || SKU });
  await sleep(1400);
}
const opened = await page.evaluate(({ sku, prodId, triggers }) => {
  ${DOM_HELPERS_JS}
  const hit = [...document.querySelectorAll("tr, [class*='product-item'], [class*='goods-item']")].find((r) => (prodId && (r.innerText || "").includes(prodId)) || (sku && matchSkuExact(r.innerText || "", sku)));
  if (!hit) return { found: false };
  const btn = [...hit.querySelectorAll("button, a, span")].find((el) => triggers.some((label) => norm(el) === label));
  if (!btn) return { found: true, triggerMissing: true };
  btn.click(); return { found: true, clicked: true };
}, { sku: SKU, prodId: PROD_ID, triggers: LOC.openTriggerTexts });
if (!opened.clicked) {
  const riskNotFound = await checkDrawerRisk("查找目标商品");
  if (riskNotFound) return riskNotFound;
  return { ok: false, skuCode: SKU, ...(PROD_ID ? { productId: PROD_ID } : {}), error: opened.found ? "未找到补充库存/编辑库存入口" : "商品列表未命中目标商品", ariaSnapshot: String(await page.snapshot()).slice(0, 4000) };
}
await page.waitForSelector(LOC.drawerContainer, { state: "visible", timeout: 10000 });
await sleep(900); await page.events();
const riskBeforeSave = await checkDrawerRisk("保存前");
if (riskBeforeSave) return riskBeforeSave;
const res = await page.evaluate(({ drawerSel, inputSel, saveRegexStr, target, sku }) => {
  ${DOM_HELPERS_JS}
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
}, { drawerSel: LOC.drawerContainer, inputSel: LOC.stockNumberInput, saveRegexStr: LOC.saveButtonRegex, target: TARGET, sku: SKU });

${CDP_RESPONSE_GUARD_JS}
let saveApiConfirmed = false, saveApiError = undefined, observedStock = undefined;
if (res.ok) {
  for (let i = 0; i < 10 && !saveApiConfirmed && !saveApiError; i++) {
    await sleep(250);
    for (const ev of await page.events()) {
      const evResp = ev?.method === "Network.responseReceived" && ev.params?.requestId ? ev.params.response : null;
      const evUrl = String(evResp?.url || "");
      if (!evResp || !STOCK_WRITE_URL_RE.test(evUrl)) continue;
      let p = null;
      try {
        const rb = await page.cdp("Network.getResponseBody", { requestId: String(ev.params.requestId) }, { timeout: 4000 });
        p = JSON.parse(rb?.base64Encoded ? Buffer.from(rb.body, "base64").toString("utf8") : String(rb?.body ?? ""));
      } catch (readErr) { p = { _parseError: String(readErr?.message || readErr || "parse_failed") }; }
      const v = evaluateStockDrawerSaveResponse({ url: evUrl, status: Number(evResp.status || 0), headers: evResp.headers || {}, body: p });
      if (v.confirmed) saveApiConfirmed = true; else if (v.error) saveApiError = v.error;
    }
  }
  const riskAfterSave = await checkDrawerRisk("保存后");
  if (riskAfterSave) return riskAfterSave;
  const domRead = await page.evaluate(({ sku, prodId, drawerSel }) => {
    ${DOM_HELPERS_JS}
    const rows = [...document.querySelectorAll("tr, [class*='product-item'], [class*='goods-item']")];
    const hit = (sku ? rows.find((r) => matchSkuExact(r.innerText || "", sku)) : undefined)
      || (prodId ? rows.find((r) => (r.innerText || "").includes(prodId) && (!sku || !r.innerText || !/[A-Z]{2,}-[A-Z0-9_-]+/i.test(r.innerText))) : undefined);
    const sm = hit ? /(?:可售库存|库存)[：:\\s]*(\\d+)/.exec(hit.innerText || "") : null;
    return {
      drawerStillOpen: Boolean(document.querySelector(drawerSel)),
      errToast: [...document.querySelectorAll("[role='alert'], [class*='-message-error']")].map((e) => norm(e)).find(Boolean) || undefined,
      domStock: sm ? Number.parseInt(sm[1], 10) : undefined,
    };
  }, { sku: SKU, prodId: PROD_ID, drawerSel: LOC.drawerContainer });
  if (domRead.errToast && !saveApiError) saveApiError = domRead.errToast;
  if (res.isMultiSkuDrawer && saveApiConfirmed && !domRead.drawerStillOpen) observedStock = TARGET;
  else if (typeof domRead.domStock === "number" && Number.isFinite(domRead.domStock)) observedStock = domRead.domStock;
  else if (saveApiConfirmed && !domRead.drawerStillOpen) observedStock = TARGET;
}
const finalOk = Boolean(res.ok) && !saveApiError && observedStock === TARGET;
return {
  ok: finalOk, skuCode: SKU, ...(PROD_ID ? { productId: PROD_ID } : {}),
  ...(res.previousStock !== undefined ? { previousStock: res.previousStock } : {}),
  ...(observedStock !== undefined ? { readbackStock: observedStock } : {}),
  ...(!finalOk ? { error: saveApiError || res.error || "未观察到库存保存成功确认或读回值与目标不一致" } : {}),
};`,
      });
      return { ...drawerRes, outcome: toStockWriteOutcome(drawerRes, Math.max(0, Math.floor(targetStock))) };
    },

    async executeAddressModalPrefill({ input, locators, lockToken }) {
      assertBrowserLockToken(lockToken, "executeAddressModalPrefill");
      const alias = String(input.alias ?? "").trim(), weaverToken = extractWeaverShortCode(alias) || alias;
      checkWriteAllowed("address_sync", weaverToken ? { weaverNos: [weaverToken] } : undefined);
      return runEgoPage<AddressPrefillExecutionResult>({
        timeoutMs: 75_000, ratePath: locators.pageUrl || "/ffa/morder/logistics/address-list", forensicsSource: "executeAddressModalPrefill",
        captchaExpr: `Boolean(_out?.error && ${DOUDIAN_CAPTCHA_ERR_RE.toString()}.test(String(_out.error)))`,
        riskFlags: (r) => ({ captchaDetected: Boolean(r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error)), authRedirected: Boolean(r.error && DOUDIAN_AUTH_ERR_RE.test(r.error)) }),
        customFinishSnippet: `if (${EGO_SIDECAR_SESSIONS_EXPR}) delete ${EGO_SIDECAR_SESSIONS_EXPR}[SPACE_NAME]; await task.finish({ keep: ${input.dryRunCloseModal ? "[]" : "[page.label]"} });`,
        buildBody: () => `
const INPUT = ${JSON.stringify(input)}, LOC = ${JSON.stringify(locators)};
await page.goto(LOC.pageUrl, { timeout: 35000 }); await sleep(2200);
const preRisk = await page.evaluate(() => { ${DOM_HELPERS_JS} return checkPageRiskDom(); }).catch((e) => { console.warn("[ego] address preRisk evaluate failed:", e?.message || e); return { authRedirected: false, captchaDetected: false }; });
if (preRisk.authRedirected || preRisk.captchaDetected) {
  return { ok: false, readyForSmsInput: false, error: preRisk.authRedirected ? "AUTH_EXPIRED: 地址管理页跳转登录，抖店登录已失效" : "CAPTCHA_REQUIRED: 地址管理页触发抖店安全验证" };
}
await page.evaluate(({ btnText }) => {
  ${DOM_HELPERS_JS}
  const btn = [...document.querySelectorAll("button, a, span")].find((el) => isVis(el) && new RegExp("^(?:\\\\+\\\\s*)?(?:" + (btnText || "新建地址") + "|新增地址|添加地址)$").test(norm(el, true)));
  if (btn) btn.click();
}, { btnText: LOC.newAddressButtonText });
await sleep(1400);
const res = await page.evaluate(async ({ inp, loc }) => {
  ${DOM_HELPERS_JS}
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
}, { inp: INPUT, loc: LOC });
return { ok: res.ok, readyForSmsInput: res.ok && !INPUT.dryRunCloseModal, readback: res.readback, ...(!res.ok ? { error: res.error || "新建地址弹窗字段预填或读回校验未通过（须核实别名、手机、详址、省市区且售后备注为空）" } : {}) };`,
      });
    },
  };
}
