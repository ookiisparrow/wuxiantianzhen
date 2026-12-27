import { DOUDIAN_API_ENDPOINTS, DOUDIAN_PAGE_URLS, extractWeaverShortCode } from "@wxtz/shared";
import { assertBrowserLockToken } from "../browserSession.ts";
import { isRecord } from "../fsUtils.ts";
import { DOUDIAN_AUTH_ERR_RE, DOUDIAN_CAPTCHA_ERR_RE } from "../rules/doudianRiskRules.ts";
import { toStockWriteOutcome } from "./bookingOutcome.ts";
import type { EgoScriptRuntime } from "./egoScriptRunner.ts";
import type {
  AddressPrefillExecutionResult,
  CloneListingExecutionResult,
  EgoBrowserTransport,
  StockDrawerExecutionResult,
} from "./egoTypes.ts";
import { DOM_HELPERS_JS } from "./inPageSnippets.ts";
import {
  evalClickNewAddressButton,
  evalEditAndSaveStockDrawer,
  evalFillAndReadbackCloneSkus,
  evalFillPresaleDays,
  evalFindButtonCoords,
  evalOpenStockDrawer,
  evalPrefillAddressModal,
  evalReadStockAfterSave,
  evalSearchGoodsList,
  evalSelectShipMode,
  evalVerifyInputSelector,
} from "./in-page/listingAndAddressDom.ts";
import { evalCheckPageRiskDom, evalLocationHref } from "./in-page/pageCommon.ts";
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
  const { runEgoPage, checkWriteAllowed, rewriteDoudianUrl, rewriteLocatorsUrls, buildNodePacedFetchSnippet } = runtime;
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
        timeoutMs: 95_000, ratePath: DOUDIAN_API_ENDPOINTS.stockManageEdit, forensicsSource: "executeDirectStockUpdate",
        captchaDetect: "error_text",
        params: { pageUrl: rewriteDoudianUrl(DOUDIAN_PAGE_URLS.goodsList), payload, reqToken: cleanTok },
        riskFlags: (r) => ({ captchaDetected: Boolean(r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error)), authRedirected: Boolean(r.error && DOUDIAN_AUTH_ERR_RE.test(r.error)) }),
        buildBody: () => `
await ensureOrigin(__P.pageUrl);
${buildNodePacedFetchSnippet()}
const payload = __P.payload, reqToken = __P.reqToken;
const fmtRiskErr = (r, authMsg, capMsg) => {
  const detail = [r.verifyType, r.reason].filter(Boolean).join(" / ");
  return (r.authRedirected ? "AUTH_EXPIRED: " + authMsg : "CAPTCHA_REQUIRED: " + capMsg) + (detail ? "（" + detail + "）" : "");
};
const updRes = await safeFetchJson("${DOUDIAN_API_ENDPOINTS.stockManageEdit}", { method: "POST", credentials: "include", headers: { "content-type": "application/json", accept: "application/json, text/plain, */*" }, body: JSON.stringify(payload) });
if (updRes.captchaDetected || updRes.authRedirected) return { error: fmtRiskErr(updRes, "抖店登录已失效，已中止库存写入", "触发抖店安全验证，已中止库存写入") };
if (!updRes.ok || !updRes.body || typeof updRes.body !== "object") return { error: updRes.reason || "stock/manage/edit 请求失败" };
const rawCode = firstNonZeroDoudianBizCode(updRes.body), codeNum = Number(rawCode ?? 0);
if (codeNum === 30001) {
  const pollTok = String(updRes.body?.data?.req_token || reqToken || "").trim();
  if (!pollTok) return { error: "抖店返回异步任务 30001 但缺少 req_token，无法确认库存生效" };
  let completed = false;
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    const poll = await safeFetchJson("${DOUDIAN_API_ENDPOINTS.productCheckReqComplete}?req_token=" + encodeURIComponent(pollTok) + "&appid=1&_bid=ffa_goods", { credentials: "include" });
    if (poll.captchaDetected || poll.authRedirected) return { error: fmtRiskErr(poll, "轮询库存任务时登录失效", "轮询库存任务时触发安全验证") };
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
        captchaDetect: "error_text",
        params: {
          cloneUrl: rewriteDoudianUrl(cloneUrl),
          spec,
          locators: rewriteLocatorsUrls(locators),
          shotPath: screenshotPath ?? "",
          verifyOnly: verifySelectorOnly ?? null,
        },
        riskFlags: (r) => ({ captchaDetected: Boolean(r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error)), authRedirected: Boolean(r.error && DOUDIAN_AUTH_ERR_RE.test(r.error)) }),
        buildBody: () => `
const { spec: SPEC, locators: LOC, shotPath: SHOT_PATH, verifyOnly: VERIFY_ONLY, cloneUrl: CLONE_URL } = __P;
await page.goto(CLONE_URL, { timeout: 45000 });
const preRisk = await ${evalCheckPageRiskDom(DOM_HELPERS_JS)}.catch((e) => { console.warn("[ego] clone preRisk evaluate failed:", e?.message || e); return { authRedirected: false, captchaDetected: false }; });
if (preRisk.authRedirected || preRisk.captchaDetected) {
  return { ok: false, mode: "ReadyForHumanPublish", readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] }, checkPassed: false, checkMessages: [], error: preRisk.authRedirected ? "AUTH_EXPIRED: 建品页跳转登录，抖店登录已失效" : "CAPTCHA_REQUIRED: 建品页触发抖店安全验证" };
}
await page.waitForSelector(LOC.titleInput, { state: "visible", timeout: 25000 });
if (VERIFY_ONLY?.candidateSelector) {
  const matched = await ${evalVerifyInputSelector("VERIFY_ONLY.candidateSelector")};
  return { ok: Boolean(matched), mode: "ReadyForHumanPublish", readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] }, checkPassed: Boolean(matched), checkMessages: [] };
}
const warnings = [], errText = (e) => (e?.message ? String(e.message).slice(0, 120) : String(e || "unknown"));
await page.fill(LOC.titleInput, SPEC.title);
if (SPEC.shipMode?.kind === "presale" || SPEC.shipMode?.kind === "spot") {
  const shipSelArg = { kind: SPEC.shipMode.kind, presaleText: LOC.shipPresaleText || "全款预售", spotText: LOC.shipSpotText || "现货" };
  let selRes = { ok: false, disabled: false, matchedLabel: "" };
  try {
    selRes = await ${evalSelectShipMode(DOM_HELPERS_JS, "shipSelArg")};
  } catch (e) {
    warnings.push("切换发货模式失败：" + errText(e));
  }
  if (selRes.disabled) {
    warnings.push("当前店铺或类目禁用了「" + (selRes.matchedLabel || (SPEC.shipMode.kind === "presale" ? "预售" : "现货")) + "」发货模式（radio disabled）");
  } else if (!selRes.ok) {
    const fbLabel = SPEC.shipMode.kind === "presale" ? (LOC.shipPresaleText || "全款预售") : (LOC.shipSpotText || "现货");
    try { await page.click("text=" + fbLabel, { timeout: 3000 }); } catch (e) { warnings.push("切换" + fbLabel + "发货模式失败：" + errText(e)); }
  }
  if (SPEC.shipMode.kind === "presale" && !selRes.disabled) {
    try {
      const okDays = await ${evalFillPresaleDays(DOM_HELPERS_JS, "SPEC.shipMode.days")};
      if (!okDays) warnings.push("未找到预售发货天数输入框，未能写入预售天数（" + String(SPEC.shipMode.days ?? "") + "天）");
    } catch (e) { warnings.push("填写预售发货天数失败：" + errText(e)); }
  }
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
const cloneReadbackArg = {
  titleSel: LOC.titleInput, stockSel: LOC.stockInput, erpSel: LOC.erpCodeInput, priceSel: LOC.priceInput, skus: SPEC.skus,
  presaleText: LOC.shipPresaleText || "全款预售", spotText: LOC.shipSpotText || "现货",
};
const readback = await ${evalFillAndReadbackCloneSkus(DOM_HELPERS_JS, "cloneReadbackArg")};

const takeShot = async () => { if (!SHOT_PATH) return ""; try { await page.screenshot({ path: SHOT_PATH }); return fs.existsSync(SHOT_PATH) ? SHOT_PATH : ""; } catch (e) { console.warn("[ego] screenshot failed:", e?.message || e); return ""; } };
const shipModeOk = SPEC.shipMode?.kind === "presale"
  ? (readback.shipModeKind === "presale" && Number.isSafeInteger(readback.presaleDays) && readback.presaleDays === SPEC.shipMode.days && readback.presaleDays >= 2 && readback.presaleDays <= 14)
  : (SPEC.shipMode?.kind === "spot" ? readback.shipModeKind === "spot" : true);
const preOk = readback.title.trim() === String(SPEC.title || "").trim() && Array.isArray(SPEC.skus) && SPEC.skus.length > 0 && readback.skuCodes.length === SPEC.skus.length
  && SPEC.skus.every((s, i) => readback.skuCodes[i] === String(s.skuCode || "").trim() && readback.pricesFen[i] === s.priceFen && readback.stocks[i] === s.initialSafeStock)
  && shipModeOk;
if (!preOk) {
  let aria = ""; try { aria = String(await page.snapshot()).slice(0, 4000); } catch (e) { console.warn("[ego] snapshot failed:", e?.message || e); }
  const savedShot = await takeShot();
  const reason = !shipModeOk
    ? "发布前预售/发货模式读回校验未通过（期望 " + (SPEC.shipMode?.kind === "presale" ? "全款预售 " + String(SPEC.shipMode.days) + " 天" : "现货") + "，实际 " + String(readback.shipModeKind || "未识别") + (readback.presaleDays != null ? " " + String(readback.presaleDays) + " 天" : "") + "），已中止提交防误发为 48h 现货"
    : "发布前读回校验未通过（标题或多规格 SKU/价格/库存不匹配），已中止提交";
  return {
    ok: false, mode: "ReadyForHumanPublish", readback, checkPassed: false,
    checkMessages: [reason, ...warnings], ...(warnings.length ? { warnings } : {}),
    error: reason,
    ...(aria ? { ariaSnapshot: aria } : {}), ...(savedShot ? { screenshotPath: savedShot } : {}),
  };
}
const clickTrusted = async (label, timeoutMs) => {
  const clean = String(label || "").trim();
  if (!clean) return false;
  for (const sel of ["button:has-text(" + JSON.stringify(clean) + ")", "text=" + clean]) { try { await page.click(sel, { timeout: timeoutMs }); return true; } catch (e) { console.warn("[ego] clickTrusted selector failed:", sel, e?.message || e); } }
  const coords = await ${evalFindButtonCoords(DOM_HELPERS_JS, "clean")}.catch((e) => { console.warn("[ego] clickTrusted coords lookup failed:", e?.message || e); return null; });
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
const savedShot = await takeShot(), pidMatch = /[?&]id=(\\d+)/.exec(await ${evalLocationHref()});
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
        timeoutMs: 75_000, ratePath: DOUDIAN_API_ENDPOINTS.stockManageEdit, forensicsSource: "executeStockDrawerUpdate",
        captchaDetect: "error_text",
        params: {
          skuCode,
          productId: productId ?? "",
          targetStock: Math.max(0, Math.floor(targetStock)),
          locators: rewriteLocatorsUrls(locators),
        },
        riskFlags: (r) => ({
          captchaDetected: Boolean(r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error)),
          authRedirected: Boolean(r.error && DOUDIAN_AUTH_ERR_RE.test(r.error)),
        }),
        buildBody: () => `
const { skuCode: SKU, productId: PROD_ID, targetStock: TARGET, locators: LOC } = __P;
const checkDrawerRisk = async (stage) => {
  const risk = await ${evalCheckPageRiskDom(DOM_HELPERS_JS)}.catch((e) => { console.warn("[ego] checkDrawerRisk evaluate failed:", e?.message || e); return { finalUrl: "", authRedirected: false, captchaDetected: false }; });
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
  const searchArg = { sel: LOC.searchInput, q: PROD_ID || SKU };
  await ${evalSearchGoodsList(DOM_HELPERS_JS, "searchArg")};
  await sleep(1400);
}
const opened = await ${evalOpenStockDrawer(DOM_HELPERS_JS, "{ sku: SKU, prodId: PROD_ID, triggers: LOC.openTriggerTexts }")};
if (!opened.clicked) {
  const riskNotFound = await checkDrawerRisk("查找目标商品");
  if (riskNotFound) return riskNotFound;
  return { ok: false, skuCode: SKU, ...(PROD_ID ? { productId: PROD_ID } : {}), error: opened.found ? "未找到补充库存/编辑库存入口" : "商品列表未命中目标商品", ariaSnapshot: String(await page.snapshot()).slice(0, 4000) };
}
await page.waitForSelector(LOC.drawerContainer, { state: "visible", timeout: 10000 });
await sleep(900); await page.events();
const riskBeforeSave = await checkDrawerRisk("保存前");
if (riskBeforeSave) return riskBeforeSave;
const res = await ${evalEditAndSaveStockDrawer(DOM_HELPERS_JS, "{ drawerSel: LOC.drawerContainer, inputSel: LOC.stockNumberInput, saveRegexStr: LOC.saveButtonRegex, target: TARGET, sku: SKU }")};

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
  const domRead = await ${evalReadStockAfterSave(DOM_HELPERS_JS, "{ sku: SKU, prodId: PROD_ID, drawerSel: LOC.drawerContainer }")};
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
        captchaDetect: "error_text",
        finishMode: input.dryRunCloseModal ? "evict_and_close" : "evict_and_keep",
        params: { input, locators: rewriteLocatorsUrls(locators) },
        riskFlags: (r) => ({ captchaDetected: Boolean(r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error)), authRedirected: Boolean(r.error && DOUDIAN_AUTH_ERR_RE.test(r.error)) }),
        buildBody: () => `
const { input: INPUT, locators: LOC } = __P;
await page.goto(LOC.pageUrl, { timeout: 35000 }); await sleep(2200);
const preRisk = await ${evalCheckPageRiskDom(DOM_HELPERS_JS)}.catch((e) => { console.warn("[ego] address preRisk evaluate failed:", e?.message || e); return { authRedirected: false, captchaDetected: false }; });
if (preRisk.authRedirected || preRisk.captchaDetected) {
  return { ok: false, readyForSmsInput: false, error: preRisk.authRedirected ? "AUTH_EXPIRED: 地址管理页跳转登录，抖店登录已失效" : "CAPTCHA_REQUIRED: 地址管理页触发抖店安全验证" };
}
await ${evalClickNewAddressButton(DOM_HELPERS_JS, "{ btnText: LOC.newAddressButtonText }")};
await sleep(1400);
const res = await ${evalPrefillAddressModal(DOM_HELPERS_JS, "{ inp: INPUT, loc: LOC }")};
return { ok: res.ok, readyForSmsInput: res.ok && !INPUT.dryRunCloseModal, readback: res.readback, ...(!res.ok ? { error: res.error || "新建地址弹窗字段预填或读回校验未通过（须核实别名、手机、详址、省市区且售后备注为空）" } : {}) };`,
      });
    },
  };
}
