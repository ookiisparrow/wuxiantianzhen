import { CANCELLED_DOUDIAN_TRACK_STATUSES, DOUDIAN_API_ENDPOINTS, DOUDIAN_PAGE_URLS } from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import { errMsg, isRecord } from "../fsUtils.ts";
import { outcomeFromPostSubmitError } from "../outcome.ts";
import { DOUDIAN_AUTH_ERR_RE, DOUDIAN_CAPTCHA_ERR_RE, DOUDIAN_LOGIN_URL_RE } from "../rules/doudianRiskRules.ts";
import {
  EVALUATE_PACKAGE_COMBINE_CONFIG_JS,
  finalizeTrackBDomBooking,
  processRpcBookingResult,
  toDispatchExecutionOutcome,
  type RawFetchResult,
} from "./bookingOutcome.ts";
import type { EgoScriptRuntime } from "./egoScriptRunner.ts";
import {
  AbortedBeforeSubmitError,
  extractDomWaybillsFromCdpAndRows,
  harvestTrackingNumbersFromJson,
  verifyOnlinePostSnapshotsBeforeSubmit,
  type DispatchGroupExecutionInput,
  type DispatchGroupExecutionResult,
  type DispatchPageSnapshot,
} from "./egoTypes.ts";
import { DOM_HELPERS_JS, ONLINE_POST_ORDER_PARSER_JS } from "./inPageSnippets.ts";

export interface OnlinePostDomPhase1Result {
  firstSnapshot: DispatchPageSnapshot;
  secondSnapshot: DispatchPageSnapshot;
  steps: string[];
  captchaDetected?: boolean;
  authRedirected?: boolean;
}

export async function runOnlinePostRpcGroup(
  runtime: EgoScriptRuntime,
  params: {
    input: DispatchGroupExecutionInput;
    locators: DoudianLocatorsConfig["writers"]["onlinePost"];
    onlinePostRatePath: string;
    beforeSubmitClick?: () => Promise<void>;
    checkAborted: () => boolean;
  },
): Promise<DispatchGroupExecutionResult | null> {
  const { runEgoPage, ensureOriginSnippet, buildNodePacedFetchSnippet, finishNonPersistentSpace } = runtime;
  const { input, locators, onlinePostRatePath, beforeSubmitClick, checkAborted } = params;

  const rpcPhase1 = await runEgoPage<{
    rpcReady: boolean; authRedirected?: boolean; captchaDetected?: boolean; error?: string;
    firstSnapshot: DispatchPageSnapshot; secondSnapshot: DispatchPageSnapshot;
    bookingPayload?: { address: Record<string, unknown>; logistics_company_code: string; shop_order_list: unknown[]; matchedShopOrderIds: string[]; shopOrderToTargetIds?: Record<string, string[]> };
    steps: string[];
  }>({
    timeoutMs: 95_000, ratePath: onlinePostRatePath, forensicsSource: "executeOnlinePostGroup:rpcPhase1",
    captchaExpr: "Boolean(_out?.captchaDetected)", skipFinish: true,
    riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
    buildBody: () => `
const INPUT = ${JSON.stringify(input)}, LOC = ${JSON.stringify(locators)}, inp = INPUT;
let curHref = await page.evaluate(() => location.href).catch((e) => { console.warn("[ego] read location.href failed:", e?.message || e); return ""; });
if (!curHref || !curHref.includes("/logistics/online-post") || ${DOUDIAN_LOGIN_URL_RE.toString()}.test(curHref)) {
  await page.goto(LOC.pageUrl || ${JSON.stringify(DOUDIAN_PAGE_URLS.onlinePost)}, { timeout: 35000 }); await sleep(600);
}
${buildNodePacedFetchSnippet()}
${DOM_HELPERS_JS}
${ONLINE_POST_ORDER_PARSER_JS}
const steps = [], blockingAlerts = [];
const targetIds = (inp.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean);
const parentMap = inp.parentOrderIdByTarget && typeof inp.parentOrderIdByTarget === "object" ? inp.parentOrderIdByTarget : {};
const targetSet = new Set(targetIds), searchIds = [...new Set(targetIds.map((id) => String(parentMap[id] || "").trim() || id.replace(/_\\d+$/, "")))];
const knownRefundSet = new Set((inp.knownRefundedOrderIds || []).map((s) => String(s).trim()));
const SHORT_CODE_RE = /(?<![A-Z0-9])([A-Z]{2}\\d{5}|WV-[A-Z0-9]{2,4}-\\d{3,4})(?![A-Z0-9])/i;
const matchesAddrOption = (optText, weaverNo) => {
  const clean = String(weaverNo || "").trim().toUpperCase(), raw = String(optText || "").trim().toUpperCase();
  if (!clean || !raw) return false;
  if (SHORT_CODE_RE.exec(clean)?.[1] === clean) return SHORT_CODE_RE.exec(raw)?.[1] === clean;
  return clean.length >= 2 && new RegExp("(?:^|[\\\\s,，|｜\\\\-·：:（）()])" + clean.replace(/[.*+?^$\{}()|[\\]\\\\]/g, "\\\\$&") + "(?:$|[\\\\s,，|｜\\\\-·：:（(）)\\\\d])", "i").test(raw);
};
const formatAddr = (a) => [a?.user_name || a?.reciever_name || a?.recieve_name, a?.mobile, a?.province_name || a?.province, a?.city_name || a?.city, a?.town_name || a?.town, a?.street_name || a?.street, a?.detail, a?.remark].filter((x) => typeof x === "string" && x.trim()).join(" ");
const extractAddrRecs = (body) => {
  const d = body?.data && typeof body.data === "object" ? body.data : {};
  return Array.isArray(d.address_list) && d.address_list.length ? d.address_list
    : Array.isArray(d.address_aggregate_list) && d.address_aggregate_list.length ? d.address_aggregate_list.map((x) => x?.address_detail || x).filter(Boolean) : [];
};
const buildRiskAbort = (authHit, alertMsg, stepMsg) => {
  blockingAlerts.push(alertMsg);
  const emptySnap = { selectedOrderIds: [], matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0, selectedAddressText: "", selectedCarrierText: "", estimatedFreightFen: null, blockingAlerts: [...new Set(blockingAlerts)], rowRefundedOrderIds: [] };
  return { rpcReady: false, authRedirected: Boolean(authHit), captchaDetected: !authHit, error: (authHit ? "AUTH_EXPIRED: " : "CAPTCHA_REQUIRED: ") + alertMsg, firstSnapshot: emptySnap, secondSnapshot: emptySnap, steps: [...steps, stepMsg] };
};
const parsePerPkg = (arr) => (Array.isArray(arr) ? arr : []).map((pi) => Math.round(Number(pi?.logistics_cost ?? 0) + Number(pi?.insured_cost ?? 0))).map((n) => (Number.isSafeInteger(n) && n > 0 ? n : 0));
const getBizErr = (res, label) => {
  if (!res?.ok || !res.body || typeof res.body !== "object") {
    return label + "接口请求失败（" + (res?.reason || "HTTP " + (res?.status ?? "error")) + "），按 Fail-Closed 中止自动发件";
  }
  const cs = firstNonZeroDoudianBizCode(res.body);
  if (cs) {
    return label + "接口返回异常码 " + cs + "（" + String(res.body.msg || res.body.message || "未知错误") + "），按 Fail-Closed 中止自动发件";
  }
  return null;
};
const fetchAllAddresses = async (keyword) => {
  const maxPages = 25, reqPageSize = 500, acc = [], seenIds = new Set();
  let total = 0, accCount = 0, effectivePageSize = reqPageSize, truncated = false;
  for (let p = 1; p <= maxPages; p++) {
    if (p > 1) await sleep(80);
    const url = "${DOUDIAN_API_ENDPOINTS.addressAfterSaleList}?page=" + p + (keyword ? "&keyword=" + encodeURIComponent(keyword) : "") + "&pageSize=" + reqPageSize + "&sort=2&source=send_deliver&_bid=ffa_order&aid=4272";
    const r = await safeFetchJson(url, { credentials: "include" });
    if (r.captchaDetected || r.authRedirected) return { ok: false, authRedirected: Boolean(r.authRedirected), captchaDetected: Boolean(r.captchaDetected), rows: acc, truncated: true };
    const bizErr = getBizErr(r, "发件地址库 getAfterSaleList");
    if (bizErr) {
      if (p === 1) return { ok: false, reason: bizErr, rows: acc, truncated: true };
      truncated = true; break;
    }
    const rows = extractAddrRecs(r.body);
    const d = r.body?.data && typeof r.body.data === "object" ? r.body.data : {};
    const addrSum = !keyword && d.normal_address_count !== undefined
      ? Number(d.normal_address_count)
      : undefined;
    const pageTotal = Number(r.body?.total ?? d.total ?? d.count ?? r.body?.count ?? addrSum ?? 0);
    if (Number.isFinite(pageTotal) && pageTotal > total) total = pageTotal;
    for (const rec of rows) {
      const rid = String(rec?.address_id ?? rec?.id ?? "").trim();
      if (rid && seenIds.has(rid)) continue;
      if (rid) seenIds.add(rid);
      acc.push(rec);
    }
    accCount += rows.length;
    if (p === 1 && total > rows.length && rows.length > 0 && rows.length < effectivePageSize) effectivePageSize = rows.length;
    if (rows.length === 0) { if (total > 0 && accCount < total) truncated = true; break; }
    if (total > 0 && accCount >= total) break;
    if (total === 0 && rows.length < effectivePageSize) break;
    if (p === maxPages && ((total > 0 && accCount < total) || (total === 0 && rows.length >= effectivePageSize))) truncated = true;
  }
  return { ok: true, rows: acc, total, truncated };
};
const fetchAllOnlinePostOrders = async (ids, targets = ids) => {
  const maxPages = 20, reqPageSize = 100, allRows = [];
  let total = 0, effectivePageSize = reqPageSize, truncated = false;
  for (let p = 0; p < maxPages; p++) {
    if (p > 0) await sleep(80);
    const r = await safeFetchJson(buildOnlinePostSearchUrl(ids, p), { credentials: "include" });
    if (r.captchaDetected || r.authRedirected) return { ok: false, authRedirected: Boolean(r.authRedirected), captchaDetected: Boolean(r.captchaDetected), body: { data: allRows, total }, truncated: true };
    const bizErr = getBizErr(r, "待寄件列表 searchlist");
    if (bizErr) {
      if (p === 0) return { ...r, ok: false, reason: bizErr, body: r.body, truncated: true };
      truncated = true; break;
    }
    const rows = Array.isArray(r.body?.data) ? r.body.data : [];
    const pageTotal = Number(r.body?.total ?? r.body?.count ?? 0);
    if (Number.isFinite(pageTotal) && pageTotal > total) total = pageTotal;
    allRows.push(...rows);
    if (p === 0 && rows.length > 0 && rows.length < effectivePageSize && (total > rows.length || (total === 0 && (ids.length > rows.length || targets.length > rows.length || hasUnseenOnlinePostTargets(allRows, targets, ids))))) effectivePageSize = rows.length;
    if (rows.length === 0) { if (total > 0 && allRows.length < total) truncated = true; break; }
    if (total > 0 && allRows.length >= total) break;
    if (total === 0 && rows.length < effectivePageSize) break;
    if (p === maxPages - 1 && ((total > 0 && allRows.length < total) || (total === 0 && rows.length >= effectivePageSize))) truncated = true;
  }
  return { ok: true, body: { data: allRows, total }, truncated };
};
const cleanNo = String(inp.weaverNo || "").trim();
const [cfgRes, listRes1, addrRes] = await Promise.all([
  safeFetchJson("${DOUDIAN_API_ENDPOINTS.orderPackageConfig}?config_key=package_combine_config&with_default=true&_bid=ffa_order&aid=4272", { credentials: "include" }),
  fetchAllOnlinePostOrders(searchIds, targetIds),
  fetchAllAddresses(cleanNo),
]);
if ([cfgRes, listRes1, addrRes].some((r) => r?.captchaDetected || r?.authRedirected)) {
  const authHit = [cfgRes, listRes1, addrRes].some((r) => r?.authRedirected);
  return buildRiskAbort(authHit, authHit ? "抖店登录已失效，已中止直连发件" : "触发抖店安全验证，已中止直连发件", "⛔ 直连预检触发风控/登录门禁");
}
const cfgErr = getBizErr(cfgRes, "合并寄件配置 getPackageConfig");
${EVALUATE_PACKAGE_COMBINE_CONFIG_JS}
if (cfgErr) blockingAlerts.push(cfgErr);
else {
  const combineAlert = evaluatePackageCombineConfigAlert(cfgRes.body);
  if (combineAlert) blockingAlerts.push(combineAlert);
}
if (!listRes1.ok && listRes1.reason) blockingAlerts.push(listRes1.reason);
if (!addrRes.ok && addrRes.reason) blockingAlerts.push(addrRes.reason);
if (listRes1.truncated) blockingAlerts.push("待寄件列表 searchlist 分页不完整，已中止直连发件");
if (addrRes.truncated) blockingAlerts.push("发件地址分页拉取不完整（可能遗漏第 2 页及之后地址或重复地址），已中止自动发件");
let matchedAddrRecs = (addrRes.rows || []).filter((a) => matchesAddrOption(formatAddr(a), cleanNo));
if (matchedAddrRecs.length === 0 && !addrRes.truncated && cleanNo) {
  const fb = await fetchAllAddresses("");
  if (fb.captchaDetected || fb.authRedirected) return buildRiskAbort(Boolean(fb.authRedirected), fb.authRedirected ? "地址查询期间抖店登录已失效" : "地址查询触发抖店安全验证", "⛔ 地址兜底查询触发风控/登录门禁");
  if (fb.truncated) blockingAlerts.push("全量地址兜底分页拉取不完整（可能遗漏第 2 页及之后地址或重复地址），已中止自动发件");
  if (fb.ok) matchedAddrRecs = (fb.rows || []).filter((a) => matchesAddrOption(formatAddr(a), cleanNo));
}
const matchedAddressOptions = matchedAddrRecs.map(formatAddr), verifiedUniqueAddressCount = matchedAddressOptions.length, duplicateAddressDetected = verifiedUniqueAddressCount > 1;
const matchedAddrRecord = verifiedUniqueAddressCount === 1 ? matchedAddrRecs[0] : null, selectedAddressText = verifiedUniqueAddressCount === 1 ? matchedAddressOptions[0] : "";
const snap1 = parseOnlinePostOrders(listRes1.body, targetSet, knownRefundSet, true);
blockingAlerts.push(...snap1.riskAlerts);
steps.push("直连 RPC 预检命中 " + snap1.selectedOrderIds.length + " 笔待寄单、唯一地址数 " + verifiedUniqueAddressCount);

let selectedCarrierText = "", selectedCarrierCode = "", estimatedFreightFen = null, perPackageFreightFen = [], unavailableCarriers = [];
const shopOrderList = [], matchedShopOrderIds = [];
const fetchQuote = () => safeFetchJson("${DOUDIAN_API_ENDPOINTS.onlineSendExpressInfo}?_bid=ffa_order&aid=4272", {
  method: "POST", credentials: "include", headers: { "content-type": "application/json" },
  body: JSON.stringify({ appid: 1, source: "online_send", deliver_type: 5, address: matchedAddrRecord, fetch_type: 0, shop_order_list: shopOrderList }),
});
if (matchedAddrRecord && snap1.matchedOrders.length > 0 && snap1.rowRefundedOrderIds.length === 0 && blockingAlerts.length === 0) {
  const seen = new Set(), sendList = [];
  for (const ord of snap1.matchedOrders) {
    const sid = String(ord.shop_order_id || "").trim();
    if (!sid || seen.has(sid)) continue;
    seen.add(sid);
    const items = (Array.isArray(ord.product_item) ? ord.product_item : []).filter((p) => !isClosedChildSkuItem(p));
    const rawSkuIds = items.map((p) => String(p?.item_order_id || p?.sku_order_id || p?.sub_order_id || "").trim());
    const validSkuIds = items.length > 0
      && rawSkuIds.every((cid) => Boolean(cid))
      && (items.length === 1 || (rawSkuIds.every((cid) => cid !== sid) && new Set(rawSkuIds).size === rawSkuIds.length));
    if (!validSkuIds) {
      blockingAlerts.push("父单 " + sid + " 缺少真实子订单号（item_order_id / sku_order_id），已拦截发货预检（Fail-Closed）");
      continue;
    }
    matchedShopOrderIds.push(sid);
    sendList.push({ orderId: sid, productItem: rawSkuIds.map((skuOrderId) => ({ skuOrderId })), companyCode: "", logisticsCode: "" });
    shopOrderList.push({ package_weight: 1000, insure_amount: 0, combine_id: "", order_base: [{ shop_order_id: sid, is_cancel_combine: false }] });
  }
  if (blockingAlerts.length === 0 && sendList.length > 0) {
    const [scRes, qRes] = await Promise.all([
      safeFetchJson("${DOUDIAN_API_ENDPOINTS.onlineSendCheck}?_bid=ffa_order&aid=4272", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ checkType: 17, scene: "online_express", delivery_source_page: "online_post", orderIds: matchedShopOrderIds, sendList }) }),
      fetchQuote(),
    ]);
    if (scRes.captchaDetected || scRes.authRedirected || qRes.captchaDetected || qRes.authRedirected) {
      const authHit = Boolean(scRes.authRedirected || qRes.authRedirected);
      return buildRiskAbort(authHit, authHit ? "运费试算或发货校验期间抖店登录已失效" : "运费试算或发货校验触发抖店安全验证", "⛔ 运费试算/发货校验触发风控/登录门禁");
    }
    const scErr = getBizErr(scRes, "发货预检 sendcheck");
    if (scErr) blockingAlerts.push(scErr);
    else {
      const sc = scRes.body?.data || {}, dc = Array.isArray(sc.doubleCheckDetail) ? sc.doubleCheckDetail : [];
      if (dc.length || sc.dis_continue_btn) blockingAlerts.push(dc.map((x) => [x?.title, x?.subTitle].filter(Boolean).join("：")).filter(Boolean).join("；") || "sendcheck 返回发货拦截提示");
      if (Array.isArray(sc.needSerialNoShopOrders) && sc.needSerialNoShopOrders.length) blockingAlerts.push("存在需录入序列号的订单：" + sc.needSerialNoShopOrders.join(","));
    }
    const qErr = getBizErr(qRes, "运费试算 get_online_send_express_info");
    if (qErr) blockingAlerts.push(qErr);
    const qData = !qErr && qRes.body?.data ? qRes.body.data : {};
    if (qData.send_address_uncovered) blockingAlerts.push(String(qData.send_address_uncovered?.hint || "发件地址不在在线寄件揽收覆盖范围"));
    if (Array.isArray(qData.fail_order_ids) && qData.fail_order_ids.length) blockingAlerts.push("以下订单运费计价失败：" + qData.fail_order_ids.join(","));
    const expressList = Array.isArray(qData.express_info) ? qData.express_info : [];
    unavailableCarriers = [...new Set(expressList.filter((c) => c && (c.cant_send || !(Number(c.total_cost ?? c.total_logistics_cost ?? 0) > 0))).map((c) => normCarrier(c.logistics_company_code || c.logistics_company_name, true)).filter(Boolean))];
    const eligible = expressList.filter((c) => c && !c.cant_send).map((c) => ({
      code: normCarrier(c.logistics_company_code || c.logistics_company_name, true), rawCode: String(c.logistics_company_code || "").trim(),
      name: String(c.logistics_company_name || c.logistics_company_code || "").trim(), priceFen: Number(c.total_cost ?? c.total_logistics_cost ?? 0), priceInfos: c.price_infos,
    })).filter((c) => Number.isFinite(c.priceFen) && c.priceFen > 0);
    const chosen = pickBestCarrier(eligible, inp, true);
    if (chosen) {
      selectedCarrierCode = chosen.rawCode || chosen.code; selectedCarrierText = chosen.name || selectedCarrierCode;
      estimatedFreightFen = Math.round(chosen.priceFen); perPackageFreightFen = parsePerPkg(chosen.priceInfos);
      steps.push("直连报价命中合规物流商「" + selectedCarrierText + "」，总报价 ¥" + (estimatedFreightFen / 100).toFixed(2));
      const matchRes = await safeFetchJson("${DOUDIAN_API_ENDPOINTS.onlineSendTrackingMatch}?shop_order_ids=" + encodeURIComponent(matchedShopOrderIds.join(",")) + "&logistics_company=" + encodeURIComponent(selectedCarrierCode) + "&appid=1&_bid=ffa_order&aid=4272", { credentials: "include" });
      if (matchRes.captchaDetected || matchRes.authRedirected) {
        const authHit = Boolean(matchRes.authRedirected);
        return buildRiskAbort(authHit, authHit ? "快递承诺匹配校验期间抖店登录已失效" : "快递承诺匹配校验触发抖店安全验证", "⛔ 快递承诺匹配校验触发风控/登录门禁");
      }
      const matchErr = getBizErr(matchRes, "快递承诺匹配 is_tracking_no_and_logistics_company_match");
      if (matchErr) blockingAlerts.push(matchErr);
      else {
        const notices = Array.isArray(matchRes.body?.data?.notice_message_list) ? matchRes.body.data.notice_message_list : [];
        if (notices.length) blockingAlerts.push("快递服务承诺不匹配：" + notices.join("；"));
      }
    } else {
      const remarks = expressList.filter((c) => c?.express_remark).map((c) => (c.logistics_company_name || c.logistics_company_code) + ":" + c.express_remark).slice(0, 3);
      blockingAlerts.push(remarks.length ? "无可用合规快递（" + remarks.join("；") + "）" : "未获取到可用合规快递报价");
    }
  }
}
const firstSnapshot = {
  selectedOrderIds: snap1.selectedOrderIds, matchedAddressOptions, duplicateAddressDetected, verifiedUniqueAddressCount,
  selectedAddressText, selectedCarrierText, ...(unavailableCarriers.length ? { unavailableCarriers } : {}),
  estimatedFreightFen, ...(perPackageFreightFen.length ? { perPackageFreightFen } : {}),
  blockingAlerts: [...new Set(blockingAlerts)], rowRefundedOrderIds: snap1.rowRefundedOrderIds,
};

await sleep(500);
const shouldRequote2 = Boolean(matchedAddrRecord && shopOrderList.length > 0 && selectedCarrierCode);
const [listRes2, quoteRes2] = await Promise.all([fetchAllOnlinePostOrders(searchIds, targetIds), shouldRequote2 ? fetchQuote() : Promise.resolve(null)]);
const blockingAlerts2 = [...blockingAlerts];
let selectedOrderIds2 = snap1.selectedOrderIds, rowRefundedOrderIds2 = snap1.rowRefundedOrderIds;
if (listRes2.captchaDetected || listRes2.authRedirected) { blockingAlerts2.push(listRes2.authRedirected ? "二次快照期间登录失效" : "二次快照期间触发抖店安全验证"); selectedOrderIds2 = []; }
else if (!listRes2.ok) { blockingAlerts2.push("二次快照拉取 searchlist 失败：" + (listRes2.reason || "unknown")); selectedOrderIds2 = []; }
else if (listRes2.truncated) { blockingAlerts2.push("二次快照待寄件列表 searchlist 分页不完整，已中止直连发件"); selectedOrderIds2 = []; }
else {
  const snap2 = parseOnlinePostOrders(listRes2.body, targetSet, knownRefundSet, true);
  selectedOrderIds2 = snap2.selectedOrderIds; rowRefundedOrderIds2 = snap2.rowRefundedOrderIds; blockingAlerts2.push(...snap2.riskAlerts);
  const changed = [...new Set([...Object.keys(snap1.addressFingerprints), ...Object.keys(snap2.addressFingerprints)])].filter((oid) => snap1.addressFingerprints[oid] !== snap2.addressFingerprints[oid]);
  if (changed.length) blockingAlerts2.push("订单 " + changed.slice(0, 5).join(",") + " 在 500ms 双快照期间收货地址或订单标签发生变更，已中止下单");
}
let selectedCarrierText2 = selectedCarrierText, estimatedFreightFen2 = shouldRequote2 ? null : estimatedFreightFen, perPackageFreightFen2 = shouldRequote2 ? [] : perPackageFreightFen, unavailableCarriers2 = [...unavailableCarriers];
if (shouldRequote2 && quoteRes2) {
  const q2Err = quoteRes2.captchaDetected || quoteRes2.authRedirected ? null : getBizErr(quoteRes2, "二次快照运费试算 get_online_send_express_info");
  if (quoteRes2.captchaDetected || quoteRes2.authRedirected) blockingAlerts2.push(quoteRes2.authRedirected ? "二次快照运费试算期间登录失效" : "二次快照运费试算触发抖店安全验证");
  else if (q2Err) blockingAlerts2.push(q2Err);
  else {
    const q2 = quoteRes2.body?.data || {};
    if (q2.send_address_uncovered) blockingAlerts2.push(String(q2.send_address_uncovered?.hint || "二次快照发件地址不在在线寄件揽收覆盖范围"));
    if (Array.isArray(q2.fail_order_ids) && q2.fail_order_ids.length) blockingAlerts2.push("二次快照以下订单运费计价失败：" + q2.fail_order_ids.join(","));
    const exp2 = Array.isArray(q2.express_info) ? q2.express_info : [];
    unavailableCarriers2 = [...new Set(exp2.filter((c) => c && (c.cant_send || !(Number(c.total_cost ?? c.total_logistics_cost ?? 0) > 0))).map((c) => normCarrier(c.logistics_company_code || c.logistics_company_name, true)).filter(Boolean))];
    const wanted2 = normCarrier(selectedCarrierCode || selectedCarrierText, true);
    const hit2 = exp2.find((c) => c && !c.cant_send && normCarrier(c.logistics_company_code || c.logistics_company_name, true) === wanted2);
    if (hit2) {
      const tc2 = Number(hit2.total_cost ?? hit2.total_logistics_cost ?? 0);
      if (Number.isFinite(tc2) && tc2 > 0) {
        estimatedFreightFen2 = Math.round(tc2); selectedCarrierText2 = String(hit2.logistics_company_name || hit2.logistics_company_code || selectedCarrierText).trim();
        perPackageFreightFen2 = parsePerPkg(hit2.price_infos);
      } else blockingAlerts2.push("二次快照物流商「" + selectedCarrierText + "」返回无效报价");
    } else blockingAlerts2.push("二次快照所选物流商「" + selectedCarrierText + "」已不可发或报价消失");
  }
}
const secondSnapshot = {
  selectedOrderIds: selectedOrderIds2, matchedAddressOptions, duplicateAddressDetected, verifiedUniqueAddressCount,
  selectedAddressText, selectedCarrierText: selectedCarrierText2, ...(unavailableCarriers2.length ? { unavailableCarriers: unavailableCarriers2 } : {}),
  estimatedFreightFen: estimatedFreightFen2,
  ...(perPackageFreightFen2.length ? { perPackageFreightFen: perPackageFreightFen2 } : {}),
  blockingAlerts: [...new Set(blockingAlerts2)], rowRefundedOrderIds: rowRefundedOrderIds2,
};
steps.push("已完成 500ms 真实后端双快照比对（直连 RPC + 地址指纹 + 二次实时运费试算）");
const p2Auth = Boolean(listRes2?.authRedirected || quoteRes2?.authRedirected), p2Cap = Boolean(listRes2?.captchaDetected || quoteRes2?.captchaDetected);
const rpcReady = Boolean(!p2Auth && !p2Cap && matchedAddrRecord && selectedCarrierCode && shopOrderList.length > 0 && secondSnapshot.blockingAlerts.length === 0 && secondSnapshot.estimatedFreightFen !== null);
return {
  rpcReady, ...(p2Auth ? { authRedirected: true, error: "AUTH_EXPIRED: 二次快照期间抖店登录已失效" } : p2Cap ? { captchaDetected: true, error: "CAPTCHA_REQUIRED: 二次快照期间触发抖店安全验证" } : {}),
  firstSnapshot, secondSnapshot, steps,
  ...(rpcReady ? { bookingPayload: { address: matchedAddrRecord, logistics_company_code: selectedCarrierCode, shop_order_list: shopOrderList, matchedShopOrderIds, shopOrderToTargetIds: snap1.shopOrderToTargetIds } } : {}),
};`,
  });

  const wrapDispatchRes = (r: Omit<DispatchGroupExecutionResult, "outcome">): DispatchGroupExecutionResult => ({
    ...r,
    outcome: toDispatchExecutionOutcome(r),
  });
  const rpcSteps = [...(rpcPhase1.steps ?? [])];
  const gateVerdict = verifyOnlinePostSnapshotsBeforeSubmit(input, rpcPhase1.firstSnapshot, rpcPhase1.secondSnapshot);
  const rpcTransportFallback = !rpcPhase1.authRedirected && !rpcPhase1.captchaDetected && !rpcPhase1.rpcReady && !input.dryRunReset
    && rpcPhase1.firstSnapshot.selectedOrderIds.length === 0 && rpcPhase1.firstSnapshot.rowRefundedOrderIds.length === 0 && !rpcPhase1.firstSnapshot.duplicateAddressDetected
    && (rpcPhase1.firstSnapshot.blockingAlerts ?? []).some((a) => /接口|RPC|HTTP|超时|未返回|响应/i.test(a));
  if (rpcTransportFallback) return null;

  if (rpcPhase1.authRedirected || rpcPhase1.captchaDetected || !gateVerdict.passed || !rpcPhase1.rpcReady || !rpcPhase1.bookingPayload) {
    rpcSteps.push(`⛔ Node 5 锁校验未通过（直连 RPC 未提交）：${rpcPhase1.error ?? gateVerdict.reason ?? "直连预检拦截"}`);
    await finishNonPersistentSpace();
    const riskBlocked = Boolean(rpcPhase1.authRedirected || rpcPhase1.captchaDetected);
    return wrapDispatchRes({
      ok: !riskBlocked, firstSnapshot: rpcPhase1.firstSnapshot, secondSnapshot: rpcPhase1.secondSnapshot,
      submitted: false, ...(input.dryRunReset && !riskBlocked ? { resetDone: true } : {}),
      ...(rpcPhase1.authRedirected ? { authRedirected: true } : {}),
      ...(rpcPhase1.captchaDetected ? { captchaDetected: true } : {}),
      capturedTrackingNos: [], steps: rpcSteps,
      ...(riskBlocked ? { error: rpcPhase1.error ?? (rpcPhase1.authRedirected ? "AUTH_EXPIRED: 抖店登录已失效" : "CAPTCHA_REQUIRED: 触发抖店安全验证") } : {}),
    });
  }
  if (input.dryRunReset) {
    rpcSteps.push("🧪 dryRunReset 直连 RPC Phase 1 演练已通过全部 5 道安全锁，跳过 Phase 3 下单并复位（未提交）");
    await finishNonPersistentSpace();
    return wrapDispatchRes({
      ok: true, firstSnapshot: rpcPhase1.firstSnapshot, secondSnapshot: rpcPhase1.secondSnapshot,
      submitted: false, resetDone: true, capturedTrackingNos: [], steps: rpcSteps,
    });
  }
  if (input.mode === "confirm_once") {
    rpcSteps.push("⏸ confirm_once 直连预检已通过全部 5 道安全锁，等待人工点「确认发出」后再提交");
    await finishNonPersistentSpace();
    return wrapDispatchRes({
      ok: true, firstSnapshot: rpcPhase1.firstSnapshot, secondSnapshot: rpcPhase1.secondSnapshot,
      submitted: false, awaitingHumanConfirm: true, capturedTrackingNos: [], steps: rpcSteps,
    });
  }
  const abortRpcPhase3 = async (): Promise<DispatchGroupExecutionResult> => {
    rpcSteps.push("⛔ 收到停止/熔断指令，直连 RPC Phase 3 下单前已中止（未提交）");
    await finishNonPersistentSpace();
    return wrapDispatchRes({ ok: true, firstSnapshot: rpcPhase1.firstSnapshot, secondSnapshot: rpcPhase1.secondSnapshot, submitted: false, ambiguous: false, capturedTrackingNos: [], steps: rpcSteps });
  };
  if (checkAborted()) return abortRpcPhase3();
  try { if (beforeSubmitClick) await beforeSubmitClick(); } catch (err) {
    if (err instanceof AbortedBeforeSubmitError || checkAborted()) return abortRpcPhase3();
    throw err;
  }
  if (checkAborted()) return abortRpcPhase3();

  let rpcPhase3Raw: { bookRes: RawFetchResult; verifyRes?: RawFetchResult };
  try {
    rpcPhase3Raw = await runEgoPage<{ bookRes: RawFetchResult; verifyRes?: RawFetchResult }>({
      timeoutMs: 95_000, ratePath: onlinePostRatePath, forensicsSource: "executeOnlinePostGroup:rpcPhase3",
      captchaExpr: "Boolean(_out?.bookRes?.captchaDetected || _out?.verifyRes?.captchaDetected)",
      riskFlags: (r) => ({
        captchaDetected: Boolean(r.bookRes?.captchaDetected || r.verifyRes?.captchaDetected || (r.bookRes?.reason && DOUDIAN_CAPTCHA_ERR_RE.test(r.bookRes.reason))),
        authRedirected: Boolean(r.bookRes?.authRedirected || r.verifyRes?.authRedirected || (r.bookRes?.reason && DOUDIAN_AUTH_ERR_RE.test(r.bookRes.reason))),
      }),
      buildBody: () => `
const booking = ${JSON.stringify(rpcPhase1.bookingPayload)};
${ensureOriginSnippet(locators.pageUrl || DOUDIAN_PAGE_URLS.onlinePost, 600)}
const _p3Url = typeof page.url === "function" ? String(await page.url()) : String(await page.evaluate(() => location.href).catch((e) => { console.warn("[ego] read location.href failed:", e?.message || e); return ""; }));
if (${DOUDIAN_LOGIN_URL_RE.toString()}.test(_p3Url)) {
  return { bookRes: { ok: false, authRedirected: true, preflightAborted: true, reason: "AUTH_EXPIRED: Phase 3 前页面跳转至登录页" } };
}
${buildNodePacedFetchSnippet()}
const bookRes = await safeFetchJson("${DOUDIAN_API_ENDPOINTS.onlineSendCreateAndDeliver}?_bid=ffa_order&aid=4272", {
  method: "POST", credentials: "include", headers: { "content-type": "application/json" },
  body: JSON.stringify({ appid: 1, source: "online_send", deliver_type: 5, address: booking.address, fetch_type: 0, logistics_company_code: booking.logistics_company_code, shop_order_list: booking.shop_order_list }),
}, 11000);
if (bookRes.captchaDetected || bookRes.authRedirected || !bookRes.ok || !bookRes.body || typeof bookRes.body !== "object") return { bookRes };
const rawCode = firstNonZeroDoudianBizCode(bookRes.body), d = bookRes.body.data || {};
const hasSucc = (Array.isArray(d.success_deliver_list) && d.success_deliver_list.length > 0) || (Array.isArray(d.success_fetch_tracking_no_list) && d.success_fetch_tracking_no_list.length > 0);
if (rawCode && !hasSucc) return { bookRes };
const verifyRows = [];
let verifyRes = null, vTotal = 0, vEffPageSize = 50;
for (let vp = 0; vp < 20; vp++) {
  if (vp > 0) await sleep(80);
  const vr = await safeFetchJson("${DOUDIAN_API_ENDPOINTS.onlineSendSearchPackageList}?appid=1&source=online_send&deliver_type=5&deliver_goods_status=deliver_goods_finish&package_type=0&page=" + vp + "&pageSize=50&order=desc&order_by=fetch_tracking_no_time&receiver_address=%5B%5D&order_id_or_track_no=" + encodeURIComponent((booking.matchedShopOrderIds || []).join(",")) + "&_bid=ffa_order&aid=4272", { credentials: "include" }, 11000);
  if (!verifyRes) verifyRes = vr;
  if (vr.captchaDetected || vr.authRedirected) { verifyRes = vr; break; }
  if (!vr.ok || !vr.body || typeof vr.body !== "object") break;
  const rows = Array.isArray(vr.body.data) ? vr.body.data : [];
  const pt = Number(vr.body.total ?? vr.body.count ?? 0);
  if (Number.isFinite(pt) && pt > vTotal) vTotal = pt;
  verifyRows.push(...rows);
  if (vp === 0 && vTotal > rows.length && rows.length > 0 && rows.length < vEffPageSize) vEffPageSize = rows.length;
  if (rows.length === 0) break;
  if (vTotal > 0 && verifyRows.length >= vTotal) break;
  if (vTotal === 0 && rows.length < vEffPageSize) break;
}
if (verifyRes?.ok && verifyRes.body && typeof verifyRes.body === "object") {
  verifyRes = { ...verifyRes, body: { ...verifyRes.body, data: verifyRows, ...(vTotal > 0 ? { total: vTotal } : {}) } };
}
return { bookRes, verifyRes };`,
    });
  } catch (err) {
    const msg = errMsg(err);
    if (
      DOUDIAN_AUTH_ERR_RE.test(msg)
      || DOUDIAN_CAPTCHA_ERR_RE.test(msg)
      || /LIVE_DOUDIAN_WRITE_BLOCKED/.test(msg)
    ) {
      throw err;
    }
    const outcome = outcomeFromPostSubmitError(err);
    await finishNonPersistentSpace();
    return {
      ok: false,
      firstSnapshot: rpcPhase1.firstSnapshot,
      secondSnapshot: rpcPhase1.secondSnapshot,
      submitted: false,
      ambiguous: true,
      capturedTrackingNos: [],
      steps: [...rpcSteps, `⚠️ Phase 3 下单结果未确认（${outcome.reason}），已按不确定态 Fail-Closed 暂停防重发`],
      error: `Phase 3 下单结果未确认（${outcome.reason}）`,
      outcome,
    };
  }
  const parsed = processRpcBookingResult(
    input.targetOrderIds,
    rpcPhase1.bookingPayload.shopOrderToTargetIds,
    rpcPhase3Raw.bookRes,
    rpcPhase3Raw.verifyRes,
    rpcPhase1.bookingPayload.logistics_company_code,
  );
  const activeSuccessDeliver = isRecord(rpcPhase3Raw.bookRes?.body) && isRecord(rpcPhase3Raw.bookRes.body.data) && Array.isArray(rpcPhase3Raw.bookRes.body.data.success_deliver_list)
    ? rpcPhase3Raw.bookRes.body.data.success_deliver_list
    : [];
  const activeVerifyRows = rpcPhase3Raw.verifyRes?.ok && isRecord(rpcPhase3Raw.verifyRes.body) && Array.isArray(rpcPhase3Raw.verifyRes.body.data)
    ? rpcPhase3Raw.verifyRes.body.data.filter((pkg) => {
        if (!isRecord(pkg)) return false;
        const st = String(pkg.online_send_track_status || "").trim().toLowerCase();
        return !CANCELLED_DOUDIAN_TRACK_STATUSES.has(st);
      })
    : [];
  const harvested = parsed.submitted && !(parsed.failedOrderIds?.length)
    ? new Set<string>([
        ...parsed.capturedTrackingNos,
        ...harvestTrackingNumbersFromJson({ success_deliver_list: activeSuccessDeliver, verify_rows: activeVerifyRows }, input.targetOrderIds),
      ])
    : new Set<string>(parsed.capturedTrackingNos);
  return {
    ok: parsed.ok, firstSnapshot: rpcPhase1.firstSnapshot, secondSnapshot: rpcPhase1.secondSnapshot,
    submitted: parsed.submitted, ...(parsed.ambiguous !== undefined ? { ambiguous: parsed.ambiguous } : {}),
    ...(parsed.authRedirected ? { authRedirected: true } : {}),
    ...(parsed.captchaDetected ? { captchaDetected: true } : {}),
    capturedTrackingNos: [...harvested],
    ...(parsed.capturedWaybills.length ? { capturedWaybills: parsed.capturedWaybills } : {}),
    ...(parsed.failedOrderIds?.length ? { failedOrderIds: parsed.failedOrderIds } : {}),
    steps: [...rpcSteps, ...parsed.steps], ...(parsed.error ? { error: parsed.error } : {}),
    outcome: parsed.outcome,
  };
}

export async function runOnlinePostDomPhase3(
  runtime: EgoScriptRuntime,
  params: {
    input: DispatchGroupExecutionInput;
    locators: DoudianLocatorsConfig["writers"]["onlinePost"];
    onlinePostRatePath: string;
    phase1: OnlinePostDomPhase1Result;
    steps: string[];
  },
): Promise<DispatchGroupExecutionResult> {
  const { runEgoPage, finishNonPersistentSpace } = runtime;
  const { input, locators, onlinePostRatePath, phase1, steps } = params;

  let phase3: {
    ok: boolean; submitted: boolean; ambiguous?: boolean; awaitingHumanConfirm?: boolean; resetDone?: boolean;
    authRedirected?: boolean; captchaDetected?: boolean;
    cdpJsonBodies?: unknown[]; scrapedTrackingNos?: string[];
    scrapedWaybillRows?: Array<{ orderIds: string[]; trackingNos: string[]; carrierCode?: string }>;
    steps: string[]; error?: string;
  };
  try {
    phase3 = await runEgoPage<{
      ok: boolean; submitted: boolean; ambiguous?: boolean; awaitingHumanConfirm?: boolean; resetDone?: boolean;
      authRedirected?: boolean; captchaDetected?: boolean;
      cdpJsonBodies?: unknown[]; scrapedTrackingNos?: string[];
      scrapedWaybillRows?: Array<{ orderIds: string[]; trackingNos: string[]; carrierCode?: string }>;
      steps: string[]; error?: string;
    }>({
      timeoutMs: 75_000, ratePath: onlinePostRatePath, forensicsSource: "executeOnlinePostGroup:domPhase3",
      captchaExpr: `Boolean(_out?.captchaDetected || (_out?.error && ${DOUDIAN_CAPTCHA_ERR_RE.toString()}.test(String(_out.error))))`,
      riskFlags: (r) => ({
        captchaDetected: Boolean(r.captchaDetected || (r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error))),
        authRedirected: Boolean(r.authRedirected || (r.error && DOUDIAN_AUTH_ERR_RE.test(r.error))),
      }),
      buildBody: () => `
const INPUT = ${JSON.stringify(input)}, LOC = ${JSON.stringify(locators)}, localSteps = [], cdpJsonBodies = [], scrapedTrackingNos = [], scrapedWaybillRows = [];
const TARGET_IDS = (INPUT.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean);
const PARENT_MAP = INPUT.parentOrderIdByTarget && typeof INPUT.parentOrderIdByTarget === "object" ? INPUT.parentOrderIdByTarget : {};
const CANCELLED_ROW_RE = /商家取消|已取消|已取消寄件|取消寄件成功|运单已作废|已作废|已关闭|退款成功/;
let submitted = false, ambiguous = false, awaitingHumanConfirm = false, resetDone = false, authRedirected = false, captchaDetected = false, submitError = undefined;

if (INPUT.dryRunReset) {
  resetDone = true;
  await page.evaluate(async ({ loc }) => {
    ${DOM_HELPERS_JS}
    const drawer = findDrawer(loc.drawerContainer);
    if (drawer) {
      const closeBtn = drawer.querySelector("button[aria-label='Close'], [class*='drawer-close'], [class*='modal-close']") || [...drawer.querySelectorAll("button")].find((b) => isVis(b) && /^(?:取\\s*消|关\\s*闭)$/.test(norm(b)));
      if (closeBtn) closeBtn.click();
    }
    await sleepIn(300);
    const searchEl = findOrderInput(loc);
    if (searchEl && "value" in searchEl) setNative(searchEl, "");
    for (const cb of document.querySelectorAll("tbody input[type='checkbox']:checked")) if (isVis(cb)) cb.click();
  }, { loc: LOC });
  localSteps.push("自检真单演练：已完成双快照回读，未点击提交，并已关闭抽屉清空搜索态");
} else if (INPUT.mode === "confirm_once") {
  awaitingHumanConfirm = true;
  await page.evaluate(({ loc }) => {
    ${DOM_HELPERS_JS}
    const re = new RegExp(loc.submitButtonRegex || "^(?:寄件并发货|确认寄件并发货|立即下单)(?:[（(]\\\\d+[）)])?$");
    const btn = [...document.querySelectorAll("button")].find((b) => isVis(b) && re.test(norm(b, true)));
    if (btn) { btn.scrollIntoView({ block: "center" }); btn.style.outline = "3px solid #d96b43"; btn.style.boxShadow = "0 0 0 6px rgba(217, 107, 67, 0.28)"; }
  }, { loc: LOC });
  localSteps.push("5 锁全绿，已高亮「寄件并发货」按钮并保留页面，等待运营点 1 下确认"); _keepPage = true;
} else if (INPUT.mode === "full_auto") {
  await page.events();
  const clickRes = await page.evaluate(({ loc }) => {
    ${DOM_HELPERS_JS}
    const drawer = findDrawer(loc.drawerContainer) || document;
    const re = new RegExp(loc.submitButtonRegex || "^(?:寄件并发货|确认寄件并发货|立即下单)(?:[（(]\\\\d+[）)])?$");
    const btn = [...drawer.querySelectorAll("button, [role='button']")].find((b) => isVis(b) && !isDisabled(b) && re.test(norm(b, true)));
    if (!btn) return { clicked: false };
    btn.click(); return { clicked: true, label: norm(btn) };
  }, { loc: LOC });
  if (!clickRes.clicked) { submitError = "未找到可点击的抽屉下单按钮「寄件并发货」"; _keepPage = true; }
  else {
    localSteps.push("Node 双快照 5 锁全绿，已点击「" + clickRes.label + "」提交下单");
    let settled = null;
    const pendingBodyReqIds = new Map();
    const fetchedBodyReqIds = new Set();
    const tryReadBody = async (rid) => {
      if (!rid || fetchedBodyReqIds.has(rid)) return;
      try {
        const rb = await page.cdp("Network.getResponseBody", { requestId: rid }, { timeout: 4000 });
        const raw = rb?.base64Encoded ? Buffer.from(rb.body, "base64").toString("utf8") : rb?.body;
        fetchedBodyReqIds.add(rid);
        pendingBodyReqIds.delete(rid);
        if (raw && raw.trim().startsWith("{")) cdpJsonBodies.push(JSON.parse(raw));
      } catch (e) { console.warn("[ego] read CDP response body failed:", rid, e?.message || e); }
    };
    for (let i = 0; i < 45; i++) {
      await sleep(120);
      for (const ev of await page.events()) {
        const rid = ev.params?.requestId, u = String(ev.params?.response?.url || ""), mime = String(ev.params?.response?.mimeType || "");
        if (ev.method === "Network.responseReceived" && rid && /json/i.test(mime) && /waybill|deliver|logistics|package|online|post|order/i.test(u)) {
          pendingBodyReqIds.set(rid, u);
        } else if (ev.method === "Network.loadingFinished" && rid && pendingBodyReqIds.has(rid)) {
          await tryReadBody(rid);
        }
      }
      for (const rid of [...pendingBodyReqIds.keys()]) await tryReadBody(rid);
      const probe = await page.evaluate(({ loc, targetIds, parentMap }) => {
        ${DOM_HELPERS_JS}
        if (${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(location.href || ""))) {
          return { state: "auth", reason: "AUTH_EXPIRED: 下单等待期间页面跳转至登录页" };
        }
        if (isVcDomActive()) {
          return { state: "captcha", reason: "CAPTCHA_REQUIRED: 下单等待期间抖店弹出安全验证" };
        }
        const drawer = findDrawer(loc.drawerContainer);
        for (const m of document.querySelectorAll("[role='alert'], [role='status'], [class*='-message'], [class*='-notification'], [class*='-modal-content']")) {
          if (!isVis(m) || (drawer && (m === drawer || m.contains(drawer)))) continue;
          const t = norm(m);
          if (${DOUDIAN_AUTH_ERR_RE.toString()}.test(t)) return { state: "auth", reason: "AUTH_EXPIRED: " + t.slice(0, 100) };
          if (${DOUDIAN_CAPTCHA_ERR_RE.toString()}.test(t)) return { state: "captcha", reason: "CAPTCHA_REQUIRED: " + t.slice(0, 100) };
          if (/(?:失败\\s*[1-9]\\d*\\s*单|部分失败|下单失败|寄件失败)/.test(t)) return { state: /成功\\s*[1-9]\\d*\\s*单/.test(t) ? "partial" : "ambiguous", reason: t.slice(0, 120) };
          if (/余额不足|欠费|超区|无法下单/.test(t)) return { state: "ambiguous", reason: t.slice(0, 100) };
        }
        const toast = [...document.querySelectorAll("[class*='-message-success'], [class*='-notification'], [role='status']")].find((el) => isVis(el) && /寄件成功|下单成功|发货成功|预约成功/.test(norm(el)));
        if (toast) return { state: "ok", text: norm(toast) };
        if (!drawer && targetIds.length > 0) {
          const isLoading = [...document.querySelectorAll("[class*='spin-spinning'], [class*='loading'], [class*='skeleton'], [aria-busy='true']")].some(isVis);
          const visRows = [...document.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && norm(tr).length > 0 && !/暂无数据|无数据/.test(norm(tr)));
          const hasExplicitEmptyState = [...document.querySelectorAll("[class*='-empty'], [class*='empty-description'], tbody td")].some((el) => isVis(el) && /暂无数据|没有找到|无数据|空列表/.test(norm(el)));
          if (!isLoading && (hasExplicitEmptyState || visRows.length > 0)) {
            const seenBodyIds = new Set(extractIds(document.body?.innerText || ""));
            if (targetIds.every((id) => !seenBodyIds.has(id) && !seenBodyIds.has(id.replace(/_\\d+$/, "")) && !(parentMap?.[id] && seenBodyIds.has(String(parentMap[id]).trim())))) {
              return { state: "ok", text: "抽屉已关闭且目标单已移出待寄件" };
            }
          }
        }
        return null;
      }, { loc: LOC, targetIds: TARGET_IDS, parentMap: PARENT_MAP });
      if (probe) {
        settled = probe;
        if (probe.state === "ok") submitted = true;
        else if (probe.state === "partial") { submitted = true; submitError = "本批次部分下单失败（已保留成功单运单，请人工核查失败单）：" + probe.reason; }
        else if (probe.state === "auth") { ambiguous = true; authRedirected = true; submitError = probe.reason; }
        else if (probe.state === "captcha") { ambiguous = true; captchaDetected = true; submitError = probe.reason; }
        else { ambiguous = true; submitError = "点击下单后抖店返回异常提示（结果未确认，请人工核验防重发）：" + probe.reason; }
        break;
      }
    }
    if (!settled) { ambiguous = true; submitError = "点击下单后 5.5 秒内未观察到成功确认，结果待人工核验防重发"; }
    const countCdpCoveredTargets = () => {
      const covered = new Set();
      const targetLookup = (rawId) => {
        const clean = String(rawId || "").trim();
        if (!clean) return;
        for (const tid of TARGET_IDS) {
          const p = String(PARENT_MAP[tid] || "").trim();
          if (clean === tid || clean === tid.replace(/_\\d+$/, "") || (p && clean === p)) covered.add(tid);
        }
      };
      const scanNode = (node, hasTrack) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) { for (const x of node) scanNode(x, hasTrack); return; }
        const ownTrack = Boolean(node.tracking_no || node.track_no || node.logistics_code);
        const effTrack = hasTrack || ownTrack;
        if (effTrack) {
          for (const k of ["sku_order_id", "item_order_id", "shop_order_id", "order_id"]) targetLookup(node[k]);
          for (const k of ["sku_order_ids", "item_order_ids", "shop_order_ids", "order_ids"]) {
            if (Array.isArray(node[k])) for (const x of node[k]) targetLookup(x);
          }
        }
        for (const k of ["success_deliver_list", "success_fetch_tracking_no_list", "shop_order_list", "order_list", "product_item", "data"]) {
          if (node[k] && typeof node[k] === "object") scanNode(node[k], effTrack);
        }
      };
      for (const b of cdpJsonBodies) scanNode(b, false);
      return covered.size;
    };
    if (submitted && (TARGET_IDS.length === 0 || countCdpCoveredTargets() < TARGET_IDS.length)) {
      const scraped = await page.evaluate(async ({ loc, targetIds, parentMap, cancelledReSrc }) => {
        ${DOM_HELPERS_JS}
        const cancelledRe = new RegExp(cancelledReSrc), tab = findTab(new RegExp("^" + (loc.shippedTabText || "已寄件")));
        if (tab) { tab.click(); await sleepIn(700); }
        const foundTracks = [], rows = [];
        const matchTokens = [...new Set(targetIds.flatMap((id) => [id, id.replace(/_\\d+$/, ""), String(parentMap?.[id] || "").trim()].filter(Boolean)))];
        const targetTokenSet = new Set(matchTokens);
        for (const tr of document.querySelectorAll("tbody tr")) {
          const t = isVis(tr) ? (tr.textContent || "") : "";
          const rk = (tr.getAttribute("data-row-key") || "").trim();
          if (!t || cancelledRe.test(t) || !matchTokens.some((tok) => t.includes(tok) || rk === tok)) continue;
          const rowIds = [...new Set([...(/^\\d{18,22}$/.test(rk) ? [rk] : []), ...extractIds(t)])];
          const rowTracks = [];
          for (const m of t.matchAll(/\\b((?:SF|JT|YT|ZT|YD|JD[A-Z]{0,2}|STO|EMS|DPK)?\\d{10,18})\\b/gi)) {
            if (!/^1[3-9]\\d{9}$/.test(m[1]) && !/^1[6-9]\\d{11}$/.test(m[1]) && !targetTokenSet.has(m[1])) {
              foundTracks.push(m[1]);
              rowTracks.push(m[1]);
            }
          }
          if (rowTracks.length > 0) {
            const carrierCode = normCarrier(t) || undefined;
            rows.push({ orderIds: rowIds, trackingNos: [...new Set(rowTracks)], ...(carrierCode ? { carrierCode } : {}) });
          }
        }
        ensurePendingTab();
        return { tracks: [...new Set(foundTracks)], rows };
      }, { loc: LOC, targetIds: TARGET_IDS, parentMap: PARENT_MAP, cancelledReSrc: CANCELLED_ROW_RE.source });
      scrapedTrackingNos.push(...(scraped?.tracks || []));
      scrapedWaybillRows.push(...(scraped?.rows || []));
    }
  }
} else if (INPUT.mode === "assist_fill") {
  localSteps.push("assist_fill 模式：已保留填单页面供人工检查，未点击提交"); _keepPage = true;
}
return {
  ok: !submitError, submitted, ...(resetDone ? { resetDone: true } : {}), ...(ambiguous ? { ambiguous: true } : {}),
  ...(authRedirected ? { authRedirected: true } : {}), ...(captchaDetected ? { captchaDetected: true } : {}),
  ...(awaitingHumanConfirm ? { awaitingHumanConfirm: true } : {}), cdpJsonBodies, scrapedTrackingNos, scrapedWaybillRows, steps: localSteps,
  ...(submitError ? { error: submitError } : {}),
};`,
    });
  } catch (err) {
    const msg = errMsg(err);
    if (
      input.mode !== "full_auto"
      || Boolean(input.dryRunReset)
      || DOUDIAN_AUTH_ERR_RE.test(msg)
      || DOUDIAN_CAPTCHA_ERR_RE.test(msg)
      || /LIVE_DOUDIAN_WRITE_BLOCKED/.test(msg)
    ) {
      throw err;
    }
    const outcome = outcomeFromPostSubmitError(err);
    await finishNonPersistentSpace();
    return {
      ok: false,
      firstSnapshot: phase1.firstSnapshot,
      secondSnapshot: phase1.secondSnapshot,
      submitted: false,
      ambiguous: true,
      capturedTrackingNos: [],
      steps: [...steps, `⚠️ Phase 3 下单结果未确认（${outcome.reason}），已按不确定态 Fail-Closed 暂停防重发`],
      error: `Phase 3 下单结果未确认（${outcome.reason}）`,
      outcome,
    };
  }
  const domWaybills = extractDomWaybillsFromCdpAndRows({
    targetOrderIds: input.targetOrderIds,
    ...(input.parentOrderIdByTarget ? { parentOrderIdByTarget: input.parentOrderIdByTarget } : {}),
    cdpJsonBodies: phase3.cdpJsonBodies,
    scrapedRows: phase3.scrapedWaybillRows,
    scrapedTrackingNos: phase3.scrapedTrackingNos,
    fallbackCarrierCode: phase1.secondSnapshot?.selectedCarrierText || phase1.firstSnapshot.selectedCarrierText,
  });
  const finalizedTrackB = finalizeTrackBDomBooking({
    ok: phase3.ok,
    submitted: phase3.submitted,
    ambiguous: phase3.ambiguous,
    authRedirected: phase3.authRedirected,
    captchaDetected: phase3.captchaDetected,
    domWaybills,
    error: phase3.error,
  });
  return {
    ok: phase3.ok, firstSnapshot: phase1.firstSnapshot, secondSnapshot: phase1.secondSnapshot,
    submitted: phase3.submitted, ...(phase3.resetDone ? { resetDone: true } : {}),
    ...(phase3.ambiguous ? { ambiguous: true } : {}), ...(phase3.awaitingHumanConfirm ? { awaitingHumanConfirm: true } : {}),
    ...(phase3.authRedirected ? { authRedirected: true } : {}), ...(phase3.captchaDetected ? { captchaDetected: true } : {}),
    capturedTrackingNos: domWaybills.capturedTrackingNos,
    ...(domWaybills.capturedWaybills.length ? { capturedWaybills: domWaybills.capturedWaybills } : {}),
    ...(finalizedTrackB.failedOrderIds?.length ? { failedOrderIds: finalizedTrackB.failedOrderIds } : {}),
    steps: [...steps, ...(phase3.steps ?? [])], ...(phase3.error ? { error: phase3.error } : {}),
    outcome: finalizedTrackB.outcome,
  };
}
