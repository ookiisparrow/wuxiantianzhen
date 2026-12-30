import { CANCELLED_DOUDIAN_TRACK_STATUSES, findFirstNonZeroDoudianBizCode, isOutcome, normalizeCarrierCode, stripSyntheticChildSuffix } from "@wxtz/shared";
import { errMsg, isRecord } from "../fsUtils.ts";
import { failedOutcome, okOutcome, unknownOutcome, type Outcome } from "../outcome.ts";
import {
  DOUDIAN_AUTH_ERR_RE,
  DOUDIAN_CAPTCHA_ERR_RE,
  DOUDIAN_PICKED_UP_ROW_RE,
  DOUDIAN_WAYBILL_CANCELLED_ROW_RE,
} from "../rules/doudianRiskRules.ts";

const MOBILE_NUMBER_RE = /^1[3-9]\d{9}$/;
const EPOCH_MS_RE = /^1[6-9]\d{11}$/;
const TRACKING_VALUE_RE = /^(?:SF|JT|YT|ZT|YD|JD[A-Z]{0,2}|STO|EMS|DPK)?\d{10,18}$/i;

const PRE_FETCH_ABORT_REASON_RE =
  /Phase 3 前页面跳转至登录页|auth_login_page|captcha_dom_active_before_fetch|\bvc_is_render_[a-z0-9_]+\b/i;

export interface RawFetchResult {
  ok?: boolean;
  status?: number;
  body?: unknown;
  reason?: string;
  authRedirected?: boolean;
  captchaDetected?: boolean;
  preflightAborted?: boolean;
}

export interface CapturedWaybillItem {
  externalOrderId: string;
  trackingNo: string;
  carrierCode?: string;
}

export interface DispatchBookingOutcomeValue {
  submitted: boolean;
  capturedTrackingNos: string[];
  capturedWaybills: CapturedWaybillItem[];
}

export interface StockWriteOutcomeValue {
  skuCode: string;
  productId?: string;
  previousStock?: number;
  readbackStock: number;
}

export interface CancelPickupOutcomeValue {
  status: "cancelled" | "already_picked_up";
  trackingNo?: string;
  detail: string;
}

export interface AutoReshipOutcomeValue {
  attempted: number;
  reshipped: number;
  alreadyPickedUp: number;
}

export interface AutoReshipItemOutcomeValue {
  outcome: "reshipped" | "already_picked_up";
  newTrackingNo?: string;
  newCarrierCode?: string;
}

export interface RpcBookingResult {
  ok: boolean;
  submitted: boolean;
  ambiguous?: boolean;
  authRedirected?: boolean;
  captchaDetected?: boolean;
  capturedTrackingNos: string[];
  capturedWaybills: CapturedWaybillItem[];
  failedOrderIds?: string[];
  steps: string[];
  error?: string;
  outcome: Outcome<DispatchBookingOutcomeValue>;
}

export function isPreFetchRpcAbort(bookRes: RawFetchResult): boolean {
  if (bookRes.preflightAborted === true) return true;
  const reason = String(bookRes.reason ?? "").trim();
  return Boolean(reason && PRE_FETCH_ABORT_REASON_RE.test(reason));
}

export function evaluatePackageCombineConfig(body: unknown): { ok: true } | { ok: false; alert: string } {
  const b = isRecord(body) ? body : undefined;
  const topPkgCfg = b && isRecord(b.package_config) ? b.package_config : undefined;
  const dataPkgCfg = b && isRecord(b.data) && isRecord(b.data.package_config) ? b.data.package_config : undefined;
  const rawCfgVal = topPkgCfg?.config_value ?? dataPkgCfg?.config_value;
  let parsed: unknown;
  if (isRecord(rawCfgVal)) {
    parsed = rawCfgVal;
  } else if (typeof rawCfgVal === "string") {
    const trimmed = rawCfgVal.trim();
    if (!trimmed) return { ok: false, alert: "合并寄件配置 getPackageConfig config_value 为空，按 Fail-Closed 严禁自动发件" };
    try {
      parsed = JSON.parse(trimmed);
    } catch (parseErr) {
      return { ok: false, alert: `合并寄件配置 getPackageConfig config_value 非合法 JSON（${errMsg(parseErr)}），按 Fail-Closed 严禁自动发件` };
    }
  } else {
    return { ok: false, alert: "合并寄件配置 getPackageConfig 缺少 config_value，按 Fail-Closed 严禁自动发件" };
  }
  if (!isRecord(parsed) || typeof parsed.auto_combine !== "boolean") {
    return { ok: false, alert: "合并寄件配置 getPackageConfig 缺少布尔字段 auto_combine，按 Fail-Closed 严禁自动发件" };
  }
  if (parsed.auto_combine === true) {
    return { ok: false, alert: "合并寄件设置 auto_combine=true，严禁自动发件" };
  }
  return { ok: true };
}

export const EVALUATE_PACKAGE_COMBINE_CONFIG_JS = `
const evaluatePackageCombineConfigAlert = (body) => {
  const rawCfgVal = body?.package_config?.config_value ?? body?.data?.package_config?.config_value;
  let parsed;
  if (rawCfgVal && typeof rawCfgVal === "object" && !Array.isArray(rawCfgVal)) {
    parsed = rawCfgVal;
  } else if (typeof rawCfgVal === "string") {
    const trimmed = rawCfgVal.trim();
    if (!trimmed) return "合并寄件配置 getPackageConfig config_value 为空，按 Fail-Closed 严禁自动发件";
    try {
      parsed = JSON.parse(trimmed);
    } catch (parseErr) {
      return "合并寄件配置 getPackageConfig config_value 非合法 JSON（" + String(parseErr?.message || "parse_error") + "），按 Fail-Closed 严禁自动发件";
    }
  } else {
    return "合并寄件配置 getPackageConfig 缺少 config_value，按 Fail-Closed 严禁自动发件";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.auto_combine !== "boolean") {
    return "合并寄件配置 getPackageConfig 缺少布尔字段 auto_combine，按 Fail-Closed 严禁自动发件";
  }
  if (parsed.auto_combine === true) return "合并寄件设置 auto_combine=true，严禁自动发件";
  return null;
};`;

export function processRpcBookingResult(
  targetOrderIds: readonly string[],
  shopOrderToTargetIds: Record<string, string[]> | undefined,
  bookRes: RawFetchResult,
  verifyRes?: RawFetchResult,
  fallbackCarrierCode?: string,
): RpcBookingResult {
  const bookAuth = Boolean(bookRes.authRedirected);
  const bookCaptcha = Boolean(bookRes.captchaDetected);
  const verifyAuth = Boolean(verifyRes?.authRedirected);
  const verifyCaptcha = Boolean(verifyRes?.captchaDetected);
  if (bookAuth || bookCaptcha || !bookRes.ok || !isRecord(bookRes.body)) {
    const authHit = bookAuth || verifyAuth;
    const capHit = bookCaptcha || verifyCaptcha;
    const reason = bookRes.reason || verifyRes?.reason || "unknown";
    const prefix = authHit ? "AUTH_EXPIRED: " : capHit ? "CAPTCHA_REQUIRED: " : "";
    const preFetchAbort = isPreFetchRpcAbort(bookRes);
    const error = prefix
      ? (reason.startsWith(prefix) ? reason : `${prefix}直连下单触发${authHit ? "登录失效" : "安全验证"}（${reason}）`)
      : preFetchAbort
        ? `直连下单发前中止（未发送请求）：${reason}`
        : `直连下单响应异常（结果未确认，请人工核验防重发）：${reason}`;
    const faultCode = authHit ? "DOUDIAN_AUTH_EXPIRED" : capHit ? "DOUDIAN_RISK_CHALLENGE" : undefined;
    return {
      ok: false,
      submitted: false,
      ambiguous: !preFetchAbort,
      ...(authHit ? { authRedirected: true } : {}),
      ...(capHit ? { captchaDetected: true } : {}),
      capturedTrackingNos: [] as string[],
      capturedWaybills: [] as CapturedWaybillItem[],
      steps: [
        preFetchAbort
          ? "⛔ 直连下单请求发出前被前置风控/登录门禁拦截（未发送，可安全回滚 WAL）"
          : "⚠️ 直连下单请求未收到明确响应，结果待核验防重发",
      ],
      error,
      outcome: preFetchAbort
        ? failedOutcome(error, { retryable: false, ...(faultCode ? { faultCode } : {}) })
        : unknownOutcome(error),
    };
  }
  const defaultCarrierCode = normalizeCarrierCode(fallbackCarrierCode);
  const extractCarrierCode = (obj: unknown, fallback?: string): string | undefined => {
    if (isRecord(obj)) {
      const raw = String(
        obj.logistics_company_code ?? obj.company_code ?? obj.express_code ?? obj.express ?? obj.logistics_company_name ?? obj.express_name ?? "",
      ).trim();
      const norm = normalizeCarrierCode(raw);
      if (norm) return norm;
    }
    return fallback ? normalizeCarrierCode(fallback) : undefined;
  };
  const localSteps: string[] = [];
  const trackNos = new Set<string>();
  const waybillByOrderId = new Map<string, { trackingNo: string; carrierCode?: string }>();
  const failedIdSet = new Set<string>();
  const failedRawIdSet = new Set<string>();
  const cleanTargets = targetOrderIds.map((s) => String(s).trim()).filter(Boolean);
  const targetSet = new Set(cleanTargets);
  const targetsByParent = new Map<string, string[]>();
  const targetsByShopOrder = new Map<string, string[]>();
  for (const tid of cleanTargets) {
    const p = stripSyntheticChildSuffix(tid);
    targetsByParent.set(p, [...(targetsByParent.get(p) ?? []), tid]);
  }
  for (const [sid, ids] of Object.entries(shopOrderToTargetIds ?? {})) {
    const cleanSid = sid.trim();
    const valid = cleanSid && Array.isArray(ids) ? [...new Set(ids.map((x) => String(x || "").trim()).filter((x) => targetSet.has(x)))] : [];
    if (valid.length > 0) targetsByShopOrder.set(cleanSid, valid);
  }
  const extractEntryOrderIds = (entry: Record<string, unknown>) => {
    const childIds: string[] = [];
    const parentIds: string[] = [];
    const push = (arr: string[], v: unknown) => { const s = String(v ?? "").trim(); if (s) arr.push(s); };
    for (const k of ["sku_order_id", "item_order_id"]) push(childIds, entry[k]);
    for (const k of ["sku_order_ids", "item_order_ids"]) if (Array.isArray(entry[k])) (entry[k] as unknown[]).forEach((v) => push(childIds, v));
    if (Array.isArray(entry.product_item)) {
      for (const p of entry.product_item) if (isRecord(p)) { push(childIds, p.item_order_id); push(childIds, p.sku_order_id); push(childIds, p.order_id); }
    }
    for (const k of ["shop_order_id", "order_id"]) push(parentIds, entry[k]);
    for (const k of ["shop_order_ids", "order_ids"]) if (Array.isArray(entry[k])) (entry[k] as unknown[]).forEach((v) => push(parentIds, v));
    return { uChild: [...new Set(childIds)], uParent: [...new Set(parentIds)] };
  };
  const resolveEntryTargets = (entry: unknown, out: Set<string>, rawOut?: Set<string>): void => {
    if (!isRecord(entry)) return;
    const { uChild, uParent } = extractEntryOrderIds(entry);
    if (rawOut) for (const id of [...uChild, ...uParent]) rawOut.add(id);
    const hitChildren = uChild.filter((id) => targetSet.has(id));
    if (hitChildren.length > 0) {
      for (const cid of hitChildren) out.add(cid);
      for (const pid of uParent) if (targetSet.has(pid)) out.add(pid);
    } else {
      for (const id of [...uChild, ...uParent]) {
        if (targetSet.has(id)) { out.add(id); continue; }
        const byShop = targetsByShopOrder.get(id);
        if (byShop?.length) { for (const tid of byShop) out.add(tid); continue; }
        const parent = stripSyntheticChildSuffix(id);
        const byShopParent = targetsByShopOrder.get(parent);
        if (byShopParent?.length) { for (const tid of byShopParent) out.add(tid); continue; }
        const byParent = targetsByParent.get(parent);
        if (byParent?.length) for (const tid of byParent) out.add(tid);
      }
    }
    for (const nk of ["shop_order_list", "order_list"]) {
      if (Array.isArray(entry[nk])) for (const sub of entry[nk] as unknown[]) resolveEntryTargets(sub, out, rawOut);
    }
  };
  const resolveOrderIdToTargets = (oid: string, allowParentMap: boolean): string[] => {
    const out = new Set<string>();
    let matched = false;
    if (targetSet.has(oid)) { out.add(oid); matched = true; }
    if (!allowParentMap) return [...out];
    const byShop = targetsByShopOrder.get(oid);
    if (byShop?.length) { for (const tid of byShop) out.add(tid); matched = true; }
    if (!matched) {
      const parent = stripSyntheticChildSuffix(oid);
      const byShopParent = targetsByShopOrder.get(parent);
      if (byShopParent?.length) { for (const tid of byShopParent) out.add(tid); }
      else { const m = targetsByParent.get(parent); if (m?.length) for (const tid of m) out.add(tid); }
    }
    return [...out];
  };
  const addTrack = (raw: unknown, rawOrderId?: unknown, allowParentMap = true, carrierCode?: string, overwriteExisting = true): boolean => {
    const clean = String(raw || "").trim();
    if (!clean || !TRACKING_VALUE_RE.test(clean) || MOBILE_NUMBER_RE.test(clean) || EPOCH_MS_RE.test(clean) || targetSet.has(clean)) return false;
    const oid = String(rawOrderId || "").trim();
    if (!oid) { trackNos.add(clean); return true; }
    const candidates = resolveOrderIdToTargets(oid, allowParentMap);
    if (candidates.length > 0) {
      const nonFailed = candidates.filter((tid) => !failedIdSet.has(tid));
      if (nonFailed.length === 0) return false;
      let recordedAny = false;
      for (const tid of nonFailed) {
        const prev = waybillByOrderId.get(tid);
        if (prev && !overwriteExisting) {
          if (!prev.carrierCode && carrierCode) {
            waybillByOrderId.set(tid, { trackingNo: prev.trackingNo, carrierCode });
          }
          continue;
        }
        const effCarrier = carrierCode ?? prev?.carrierCode;
        waybillByOrderId.set(tid, { trackingNo: clean, ...(effCarrier ? { carrierCode: effCarrier } : {}) });
        recordedAny = true;
      }
      if (recordedAny) trackNos.add(clean);
      return recordedAny;
    }
    if (failedRawIdSet.has(oid)) return false;
    if (overwriteExisting) trackNos.add(clean);
    return overwriteExisting;
  };
  const recordEntry = (trackNo: unknown, entry: unknown, carrierCode?: string, overwriteExisting = true): boolean => {
    if (!isRecord(entry)) return false;
    const effCarrier = extractCarrierCode(entry, carrierCode);
    const { uChild, uParent } = extractEntryOrderIds(entry);
    const hitChildren = uChild.filter((id) => targetSet.has(id));
    if (hitChildren.length > 0) {
      for (const cid of hitChildren) addTrack(trackNo, cid, false, effCarrier, overwriteExisting);
      for (const pid of uParent) if (targetSet.has(pid)) addTrack(trackNo, pid, false, effCarrier, overwriteExisting);
      return true;
    }
    for (const cid of uChild) addTrack(trackNo, cid, true, effCarrier, overwriteExisting);
    for (const pid of uParent) addTrack(trackNo, pid, true, effCarrier, overwriteExisting);
    return uChild.length > 0 || uParent.length > 0;
  };
  const recordBox = (item: Record<string, unknown>, nestedKeys: readonly string[], overwriteExisting = true) => {
    const itemTrack = item.tracking_no ?? item.track_no ?? item.logistics_code;
    const itemCarrier = extractCarrierCode(item, defaultCarrierCode);
    let rec = false;
    for (const nk of nestedKeys) {
      if (!Array.isArray(item[nk])) continue;
      for (const sub of item[nk] as unknown[]) {
        const subTrack = isRecord(sub) ? (sub.tracking_no ?? sub.track_no ?? sub.logistics_code ?? itemTrack) : itemTrack;
        const subCarrier = extractCarrierCode(sub, itemCarrier);
        if (recordEntry(subTrack, sub, subCarrier, overwriteExisting)) rec = true;
      }
    }
    if (recordEntry(itemTrack, item, itemCarrier, overwriteExisting)) rec = true;
    if (!rec && itemTrack && overwriteExisting) addTrack(itemTrack, undefined, true, itemCarrier, overwriteExisting);
  };
  const hasNonFailedBox = (item: unknown): boolean => {
    if (!isRecord(item)) return false;
    const targets = new Set<string>();
    const rawIds = new Set<string>();
    resolveEntryTargets(item, targets, rawIds);
    if (targets.size > 0) return [...targets].some((tid) => !failedIdSet.has(tid));
    if (rawIds.size > 0) return [...rawIds].some((rid) => !failedRawIdSet.has(rid));
    return true;
  };

  const body = bookRes.body;
  const rawCode = findFirstNonZeroDoudianBizCode(body);
  const data = isRecord(body.data) ? body.data : {};
  const successFetch = Array.isArray(data.success_fetch_tracking_no_list) ? data.success_fetch_tracking_no_list : [];
  const successDeliver = Array.isArray(data.success_deliver_list) ? data.success_deliver_list : [];
  const failFetch = [
    ...(Array.isArray(data.fail_fetch_list) ? data.fail_fetch_list : []),
    ...(Array.isArray(data.fail_fetch_tracking_no_list) ? data.fail_fetch_tracking_no_list : []),
  ];
  const failDeliver = Array.isArray(data.fail_deliver_list) ? data.fail_deliver_list : [];
  for (const f of [...failFetch, ...failDeliver]) resolveEntryTargets(f, failedIdSet, failedRawIdSet);
  let effectiveSuccessCount = 0;
  for (const item of [...successFetch, ...successDeliver]) {
    if (!isRecord(item)) continue;
    recordBox(item, ["shop_order_list", "order_list"]);
    if (hasNonFailedBox(item)) effectiveSuccessCount++;
  }
  const hasSuccess = effectiveSuccessCount > 0 || trackNos.size > 0;
  const hasFail = failFetch.length > 0 || failDeliver.length > 0;
  if (rawCode && !hasSuccess) {
    const errPrefix = verifyAuth ? "AUTH_EXPIRED: " : verifyCaptcha ? "CAPTCHA_REQUIRED: " : "";
    const baseMsg = String(body.msg || body.message || body.sub_msg || `直连下单失败，错误码 ${rawCode}`);
    const error = errPrefix && !baseMsg.startsWith(errPrefix) ? `${errPrefix}${baseMsg}` : baseMsg;
    return {
      ok: false, submitted: false, ambiguous: false,
      ...(verifyAuth ? { authRedirected: true } : {}),
      ...(verifyCaptcha ? { captchaDetected: true } : {}),
      capturedTrackingNos: [], capturedWaybills: [],
      steps: [`⛔ 直连下单返回错误码 ${String(rawCode)}`],
      error,
      outcome: failedOutcome(error, { retryable: false, faultCode: `biz_code_${String(rawCode)}` }),
    };
  }
  if (verifyRes?.ok && isRecord(verifyRes.body) && Array.isArray(verifyRes.body.data)) {
    for (const pkg of verifyRes.body.data) {
      if (!isRecord(pkg)) continue;
      const st = String(pkg.online_send_track_status || "").trim().toLowerCase();
      if (!CANCELLED_DOUDIAN_TRACK_STATUSES.has(st)) recordBox(pkg, ["order_list", "shop_order_list"], false);
    }
    localSteps.push(`已完成 searchPackageList 主表事务回读核验（捕获运单 ${trackNos.size} 条）`);
  }
  const failedOrderIds = [...failedIdSet];
  const capturedWaybills: CapturedWaybillItem[] = [...waybillByOrderId.entries()].map(([externalOrderId, v]) => ({
    externalOrderId,
    trackingNo: v.trackingNo,
    ...(v.carrierCode ? { carrierCode: v.carrierCode } : {}),
  }));
  const anySuccess = hasSuccess || trackNos.size > 0;
  const allExplicitlyFailed = !anySuccess && cleanTargets.length > 0 && cleanTargets.every((id) => failedIdSet.has(id));
  const hasUnaccountedTargets = cleanTargets.some((id) => !waybillByOrderId.has(id) && !failedIdSet.has(id));

  if (verifyAuth || verifyCaptcha) {
    const prefix = verifyAuth ? "AUTH_EXPIRED: " : "CAPTCHA_REQUIRED: ";
    const vReason = verifyRes?.reason || (verifyAuth ? "直连下单回读核验期间抖店登录已失效" : "直连下单回读核验期间触发抖店安全验证");
    const verifyAmbiguous = (!anySuccess && !allExplicitlyFailed) || (anySuccess && hasUnaccountedTargets) || (!anySuccess && !hasFail);
    const error = vReason.startsWith(prefix) ? vReason : `${prefix}${vReason}`;
    return {
      ok: false, submitted: anySuccess,
      ...(verifyAmbiguous ? { ambiguous: true } : {}),
      ...(verifyAuth ? { authRedirected: true } : {}),
      ...(verifyCaptcha ? { captchaDetected: true } : {}),
      capturedTrackingNos: [...trackNos], capturedWaybills,
      ...(failedOrderIds.length > 0 ? { failedOrderIds } : {}),
      steps: [...localSteps, `⛔ searchPackageList 回读核验触发${verifyAuth ? "登录失效" : "安全验证"}`],
      error,
      outcome: verifyAmbiguous
        ? unknownOutcome(error)
        : failedOutcome(error, { retryable: false, faultCode: verifyAuth ? "DOUDIAN_AUTH_EXPIRED" : "DOUDIAN_RISK_CHALLENGE" }),
    };
  }
  if (hasFail) {
    const failMsgs = [...failFetch, ...failDeliver].map((f) => (isRecord(f) ? String(f.fail_msg || f.rich_fail_msg || "").trim() : "")).filter(Boolean).slice(0, 3).join("；");
    const isAmbiguous = (!anySuccess && !allExplicitlyFailed) || (anySuccess && hasUnaccountedTargets);
    const error = `${anySuccess ? "本批次部分下单失败（已保留成功单运单，请人工核查失败单）：" : "直连下单失败："}${failMsgs || "存在失败单"}`;
    return {
      ok: false, submitted: anySuccess, ambiguous: isAmbiguous,
      capturedTrackingNos: [...trackNos], capturedWaybills,
      ...(failedOrderIds.length > 0 ? { failedOrderIds } : {}),
      steps: [...localSteps, `⚠️ 本批次部分下单失败：${failMsgs || "存在失败单"}`],
      error,
      outcome: isAmbiguous ? unknownOutcome(error) : failedOutcome(error, { retryable: false }),
    };
  }
  if (!anySuccess) {
    const error = "直连下单响应未返回成功或失败订单列表（结果未确认，请人工核验防重发）";
    return {
      ok: false, submitted: false, ambiguous: true,
      capturedTrackingNos: [], capturedWaybills: [],
      steps: [...localSteps, "⚠️ 直连下单返回无错误码但既无成功单也无失败单，结果未确认（Fail-Closed）"],
      error,
      outcome: unknownOutcome(error),
    };
  }
  localSteps.unshift("Node 双快照 5 锁全绿，已通过直连 RPC 完成原子批量下单并回读运单");
  const capturedTrackingNos = [...trackNos];
  return {
    ok: true, submitted: true, capturedTrackingNos, capturedWaybills, steps: localSteps,
    outcome: okOutcome({ submitted: true, capturedTrackingNos, capturedWaybills }),
  };
}

export function finalizeTrackBDomBooking(params: {
  ok: boolean;
  submitted: boolean;
  ambiguous?: boolean;
  authRedirected?: boolean;
  captchaDetected?: boolean;
  domWaybills: {
    capturedTrackingNos: string[];
    capturedWaybills: CapturedWaybillItem[];
    failedOrderIds?: string[];
  };
  error?: string;
}): {
  failedOrderIds?: string[];
  outcome: Outcome<DispatchBookingOutcomeValue>;
} {
  // L4-04: Only explicitly confirmed failed IDs (from Douyin API/CDP error payloads) go to failedOrderIds;
  // uncaptured target orders stay in WAL (pending_waybill_upload) for parcelCenter backfill.
  const explicitFailedIds = [...new Set((params.domWaybills.failedOrderIds ?? []).map((s) => String(s ?? "").trim()).filter(Boolean))];
  const outcome = toDispatchExecutionOutcome({
    ok: params.ok,
    submitted: params.submitted,
    ambiguous: params.ambiguous,
    authRedirected: params.authRedirected,
    captchaDetected: params.captchaDetected,
    capturedTrackingNos: params.domWaybills.capturedTrackingNos,
    capturedWaybills: params.domWaybills.capturedWaybills,
    error: params.error,
  });
  return {
    ...(explicitFailedIds.length > 0 ? { failedOrderIds: explicitFailedIds } : {}),
    outcome,
  };
}

const isDispatchBookingOutcomeValue = (v: unknown): v is DispatchBookingOutcomeValue =>
  isRecord(v) && typeof v.submitted === "boolean" &&
  Array.isArray(v.capturedTrackingNos) && v.capturedTrackingNos.every((s) => typeof s === "string") &&
  Array.isArray(v.capturedWaybills) && v.capturedWaybills.every((w) =>
    isRecord(w) && typeof w.externalOrderId === "string" && typeof w.trackingNo === "string" &&
    (w.carrierCode === undefined || typeof w.carrierCode === "string"));

const isStockWriteOutcomeValue = (v: unknown): v is StockWriteOutcomeValue =>
  isRecord(v) && typeof v.skuCode === "string" &&
  (v.productId === undefined || typeof v.productId === "string") &&
  (v.previousStock === undefined || (typeof v.previousStock === "number" && Number.isFinite(v.previousStock))) &&
  typeof v.readbackStock === "number" && Number.isFinite(v.readbackStock);

const isCancelPickupOutcomeValue = (v: unknown): v is CancelPickupOutcomeValue =>
  isRecord(v) && (v.status === "cancelled" || v.status === "already_picked_up") &&
  (v.trackingNo === undefined || typeof v.trackingNo === "string") &&
  typeof v.detail === "string";

export function toDispatchExecutionOutcome(res: {
  ok: boolean;
  submitted: boolean;
  ambiguous?: boolean;
  authRedirected?: boolean;
  captchaDetected?: boolean;
  capturedTrackingNos: string[];
  capturedWaybills?: CapturedWaybillItem[];
  error?: string;
  outcome?: Outcome<DispatchBookingOutcomeValue>;
}): Outcome<DispatchBookingOutcomeValue> {
  if (isOutcome(res.outcome, isDispatchBookingOutcomeValue)) return res.outcome;
  if (res.ambiguous) return unknownOutcome(res.error || "下单结果未确认，请人工核验防重发");
  if (res.ok) {
    return okOutcome({
      submitted: res.submitted,
      capturedTrackingNos: [...res.capturedTrackingNos],
      capturedWaybills: [...(res.capturedWaybills ?? [])],
    });
  }
  const faultCode = res.authRedirected ? "DOUDIAN_AUTH_EXPIRED" : res.captchaDetected ? "DOUDIAN_RISK_CHALLENGE" : undefined;
  return failedOutcome(res.error || "发件执行未通过", { retryable: false, ...(faultCode ? { faultCode } : {}) });
}

const STOCK_UNKNOWN_ERR_RE = /超时|timeout|未观察到|读回|不一致|checkReqComplete|previewOnline|network|socket|disconnect/i;

export function toStockWriteOutcome(
  res: {
    ok: boolean;
    skuCode: string;
    productId?: string;
    previousStock?: number;
    readbackStock?: number;
    error?: string;
    outcome?: Outcome<StockWriteOutcomeValue>;
  },
  targetStock?: number,
): Outcome<StockWriteOutcomeValue> {
  if (isOutcome(res.outcome, isStockWriteOutcomeValue)) return res.outcome;
  if (res.ok && typeof res.readbackStock === "number" && (targetStock === undefined || res.readbackStock === targetStock)) {
    return okOutcome({
      skuCode: res.skuCode,
      ...(res.productId ? { productId: res.productId } : {}),
      ...(res.previousStock !== undefined ? { previousStock: res.previousStock } : {}),
      readbackStock: res.readbackStock,
    });
  }
  const msg = res.error || `读回库存 ${res.readbackStock ?? "未知"} !== 目标 ${targetStock ?? "未知"}`;
  if (DOUDIAN_AUTH_ERR_RE.test(msg)) return failedOutcome(msg, { retryable: false, faultCode: "DOUDIAN_AUTH_EXPIRED" });
  if (DOUDIAN_CAPTCHA_ERR_RE.test(msg)) return failedOutcome(msg, { retryable: false, faultCode: "DOUDIAN_RISK_CHALLENGE" });
  if (STOCK_UNKNOWN_ERR_RE.test(msg) || (!res.error && res.readbackStock !== targetStock)) {
    return unknownOutcome(msg);
  }
  return failedOutcome(msg, { retryable: false });
}

const CANCEL_UNKNOWN_DETAIL_RE = /仍在加载|无法确认|未确认|超时|timeout|回读未确认|状态仍为|状态未变为|network|disconnect/i;

export function toCancelPickupOutcome(res: {
  outcome: "cancelled" | "already_picked_up" | "cancel_failed";
  trackingNo?: string;
  detail: string;
  writeOutcome?: Outcome<CancelPickupOutcomeValue>;
}): Outcome<CancelPickupOutcomeValue> {
  if (isOutcome(res.writeOutcome, isCancelPickupOutcomeValue)) return res.writeOutcome;
  if (res.outcome === "cancelled" || res.outcome === "already_picked_up") {
    return okOutcome({
      status: res.outcome,
      ...(res.trackingNo ? { trackingNo: res.trackingNo } : {}),
      detail: res.detail,
    });
  }
  const detail = res.detail || "取消寄件失败";
  if (DOUDIAN_AUTH_ERR_RE.test(detail)) return failedOutcome(detail, { retryable: false, faultCode: "DOUDIAN_AUTH_EXPIRED" });
  if (DOUDIAN_CAPTCHA_ERR_RE.test(detail)) return failedOutcome(detail, { retryable: false, faultCode: "DOUDIAN_RISK_CHALLENGE" });
  if (CANCEL_UNKNOWN_DETAIL_RE.test(detail)) return unknownOutcome(detail);
  return failedOutcome(detail, { retryable: false });
}

export function evaluateCancelPickupAfterState(obs: {
  afterRowText?: string;
  pageCancelledText?: boolean;
  isLoading: boolean;
  hasExplicitEmptyState: boolean;
  renderedRowCount: number;
}): {
  outcome: "cancelled" | "already_picked_up" | "cancel_failed";
  detail: string;
  writeOutcome: Outcome<CancelPickupOutcomeValue>;
} {
  const rowTxt = String(obs.afterRowText ?? "").trim();
  if (rowTxt && DOUDIAN_PICKED_UP_ROW_RE.test(rowTxt)) {
    const detail = "取消时发现快递已被揽收，自动升格在途拦截";
    return { outcome: "already_picked_up", detail, writeOutcome: okOutcome({ status: "already_picked_up", detail }) };
  }
  if (obs.pageCancelledText || (rowTxt && DOUDIAN_WAYBILL_CANCELLED_ROW_RE.test(rowTxt))) {
    const detail = "已在抖店「已寄件」确认取消预约快递单";
    return { outcome: "cancelled", detail, writeOutcome: okOutcome({ status: "cancelled", detail }) };
  }
  if (!rowTxt) {
    if (obs.isLoading) {
      const detail = "取消后列表仍在加载骨架/转圈，无法确认取消结果，请人工核对";
      return { outcome: "cancel_failed", detail, writeOutcome: unknownOutcome(detail) };
    }
    if (obs.hasExplicitEmptyState || obs.renderedRowCount > 0) {
      const detail = "抖店「已寄件」列表已加载完成且目标单已移出，确认取消成功";
      return { outcome: "cancelled", detail, writeOutcome: okOutcome({ status: "cancelled", detail }) };
    }
    const detail = "取消后列表既无明确空态也无已渲染行，无法确认取消结果，请人工核对";
    return { outcome: "cancel_failed", detail, writeOutcome: unknownOutcome(detail) };
  }
  const detail = "点击取消寄件后状态未变为已取消，请人工核对";
  return { outcome: "cancel_failed", detail, writeOutcome: unknownOutcome(detail) };
}

export function toAutoReshipOutcome(params: {
  attempted: number;
  reshipped: number;
  alreadyPickedUp: number;
  failed: number;
  hasPendingWal: boolean;
  failureSummary?: string;
}): Outcome<AutoReshipOutcomeValue> {
  if (params.hasPendingWal) {
    return unknownOutcome(params.failureSummary || "自动换发存在未落库 WAL 检查点，需对账确认");
  }
  if (params.failed > 0) {
    return failedOutcome(params.failureSummary || `自动换发失败 ${params.failed} 笔`, { retryable: false });
  }
  return okOutcome({
    attempted: params.attempted,
    reshipped: params.reshipped,
    alreadyPickedUp: params.alreadyPickedUp,
  });
}
